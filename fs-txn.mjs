// Atomic file I/O, symlink/junction guards, PID-lock reclamation, and
// crash-recovery journal primitives shared by the companion bridge.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { processExists } from "./proc.mjs";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const STALE_CORRUPT_LOCK_MS = 10_000;
const LOCK_RETRY_DELAYS = [25, 35, 50, 65, 80, 100, 120, 150];

/** Returns true only for non-null non-array plain objects. */
export const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback wait if SharedArrayBuffer is unavailable
    }
  }
}

/** Refuses symlinks and NTFS junctions at leaf targets while allowing missing paths. */
export function assertNotSymlink(file, isDir = false) {
  const absolute = path.resolve(file);
  try {
    const parent = path.dirname(absolute);
    // Resolve only the parent so a live symlink or NTFS junction at the leaf
    // (file OR directory) is still seen as a symlink by lstatSync.
    let target = absolute;
    if (parent !== absolute) {
      const resolvedParent = fs.existsSync(parent) ? fs.realpathSync(parent) : parent;
      target = path.join(resolvedParent, path.basename(absolute));
    }
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) throw Object.assign(new Error(`Refusing symlink: ${file}`), { code: "SYMLINK_REFUSED" });
    if (isDir ? !st.isDirectory() : !st.isFile()) {
      throw Object.assign(new Error(`Unexpected file type: ${file}`), { code: "NOT_REGULAR_FILE" });
    }
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

/** Reads UTF-8 text from a regular non-symlink file, returning `null` if absent. */
export function readTextSafe(file) {
  if (!assertNotSymlink(file, false)) return null;
  return fs.readFileSync(file, "utf8");
}

/** Reads and parses a JSON object file safely, returning `{ text, data }` or `null`. */
export function readJsonSafe(file) {
  const raw = readTextSafe(file);
  if (raw === null) return null;
  const cleaned = raw.replace(/^\uFEFF/, "");
  const trimmed = cleaned.trim();
  if (!trimmed) return { text: raw, data: {} };
  let data;
  try {
    data = JSON.parse(cleaned);
  } catch {
    throw Object.assign(new Error(`Invalid JSON in ${path.basename(file)}`), { code: "INVALID_JSON" });
  }
  if (!isPlainObject(data)) {
    throw Object.assign(new Error(`Expected JSON object in ${path.basename(file)}`), { code: "JSON_OBJECT_REQUIRED" });
  }
  return { text: raw, data };
}

function retryWindowsFsOp(op) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return op();
    } catch (err) {
      if (process.platform === "win32" && RETRY_CODES.has(err?.code) && attempt < 5) {
        sleepSync(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

function unlinkWithRetry(file) {
  retryWindowsFsOp(() => {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  });
}

function renameAtomic(temp, dest) {
  retryWindowsFsOp(() => fs.renameSync(temp, dest));
}

/** Atomically writes text (or unlinks when `text === null`) with temp+rename and symlink guards. */
export function writeTextAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir, true);
  if (text === null) {
    if (assertNotSymlink(file, false)) unlinkWithRetry(file);
    return;
  }
  assertNotSymlink(file, false);
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    assertNotSymlink(file, false);
    renameAtomic(temp, file);
  } finally {
    try {
      if (fs.existsSync(temp)) unlinkWithRetry(temp);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/** Formats an object as pretty 2-space JSON with a trailing newline. */
export function formatJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function inspectLockFile(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return { state: "absent", samePid: false };
    throw err;
  }
  if (st.isSymbolicLink()) throw Object.assign(new Error(`Refusing symlink: ${file}`), { code: "SYMLINK_REFUSED" });
  try {
    const held = readJsonSafe(file)?.data;
    if (held && Number.isSafeInteger(held.pid) && held.pid > 0 && typeof held.token === "string") {
      if (!processExists(held.pid)) return { state: "stale", samePid: false };
      return { state: "held", samePid: held.pid === process.pid };
    }
  } catch {
    // Truncated / half-written lock file from an interrupted crash: reclaim once stale.
  }
  return Date.now() - st.mtimeMs >= STALE_CORRUPT_LOCK_MS
    ? { state: "stale", samePid: false }
    : { state: "held", samePid: false };
}

function tryAcquireLockOnce(lockFile) {
  const dir = path.dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir, true);

  const token = crypto.randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token });
  const create = () => fs.writeFileSync(lockFile, payload, { flag: "wx", mode: 0o600 });
  const release = () => {
    try {
      const held = readJsonSafe(lockFile);
      if (held?.data?.token === token) unlinkWithRetry(lockFile);
    } catch {
      // ignore release failure
    }
  };

  assertNotSymlink(lockFile, false);
  try {
    create();
    return release;
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
  }

  // Peek before touching .reclaim so normal cross-process contention avoids guard churn.
  const peek = inspectLockFile(lockFile);
  if (peek.state === "held") {
    throw Object.assign(new Error("Another bridge sync is running"), { code: "LOCKED", samePid: peek.samePid });
  }
  if (peek.state === "absent") {
    try {
      create();
      return release;
    } catch (err) {
      if (err?.code === "EEXIST") {
        throw Object.assign(new Error("Another bridge sync took the lock"), { code: "LOCKED", samePid: false });
      }
      throw err;
    }
  }

  // Reclaim stale lock safely behind a short-lived exclusive guard.
  // If a prior reclaimer crashed leaving a stale guard behind, clean it up once.
  const guard = `${lockFile}.reclaim`;
  assertNotSymlink(guard, false);
  try {
    fs.writeFileSync(guard, payload, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    const guardInfo = inspectLockFile(guard);
    if (guardInfo.state === "held") {
      throw Object.assign(new Error("Bridge lock reclaim in progress"), {
        code: "LOCKED",
        samePid: guardInfo.samePid,
      });
    }
    try {
      if (guardInfo.state === "stale") unlinkWithRetry(guard);
      fs.writeFileSync(guard, payload, { flag: "wx", mode: 0o600 });
    } catch {
      throw Object.assign(new Error("Bridge lock reclaim in progress"), { code: "LOCKED", samePid: false });
    }
  }
  try {
    const info = inspectLockFile(lockFile);
    if (info.state === "held") {
      throw Object.assign(new Error("Another bridge sync is running"), { code: "LOCKED", samePid: info.samePid });
    }
    if (info.state === "stale" && assertNotSymlink(lockFile, false)) {
      unlinkWithRetry(lockFile);
    }
    try {
      create();
    } catch (err) {
      if (err?.code === "EEXIST") {
        throw Object.assign(new Error("Another bridge sync took the lock"), { code: "LOCKED", samePid: false });
      }
      throw err;
    }
    return release;
  } finally {
    try {
      const g = readJsonSafe(guard);
      if (g?.data?.token === token) unlinkWithRetry(guard);
    } catch {
      // ignore guard cleanup error
    }
  }
}

/** Acquires an exclusive PID-verified lock with backoff retries and dead-PID stale reclamation. */
export function acquireLock(lockFile) {
  for (let attempt = 0; ; attempt++) {
    try {
      return tryAcquireLockOnce(lockFile);
    } catch (err) {
      if (err?.code === "LOCKED" && !err.samePid && attempt < LOCK_RETRY_DELAYS.length) {
        sleepSync(LOCK_RETRY_DELAYS[attempt]);
        continue;
      }
      throw err;
    }
  }
}

/** Recovers any interrupted multi-file commit recorded in `state.json.pending`. */
export function recoverPending(p) {
  const journal = readJsonSafe(p.pending)?.data;
  if (!journal) return;
  if (!Array.isArray(journal.changes)) {
    throw Object.assign(new Error("Corrupt bridge pending journal"), { code: "INVALID_JOURNAL" });
  }
  for (const change of journal.changes) {
    if (!change || typeof change.file !== "string") {
      throw Object.assign(new Error("Invalid bridge journal entry"), { code: "INVALID_JOURNAL" });
    }
    const current = readTextSafe(change.file);
    if (current !== change.before && current !== change.after) {
      throw Object.assign(
        new Error(`Bridge recovery paused: ${path.basename(change.file)} changed concurrently`),
        { code: "RECOVERY_CONFLICT" },
      );
    }
  }
  for (const change of journal.changes) {
    if (readTextSafe(change.file) !== change.after) {
      writeTextAtomic(change.file, change.after);
    }
  }
  if (journal.nextState === null) {
    writeTextAtomic(p.state, null);
  } else {
    writeTextAtomic(p.state, formatJson(journal.nextState));
  }
  writeTextAtomic(p.pending, null);
}

/** Journals and atomically commits multi-file changes plus updated state. */
export function commitChanges(p, changes, nextState, stateVersion = 1) {
  for (const change of changes) {
    if (readTextSafe(change.file) !== change.before) {
      throw Object.assign(
        new Error(`Target ${path.basename(change.file)} changed during bridge commit`),
        { code: "CONCURRENT_EDIT" },
      );
    }
  }
  writeTextAtomic(p.pending, formatJson({ version: stateVersion, changes, nextState }));
  recoverPending(p);
}

/** Returns an lstat fingerprint (`ino:size:mtimeNs:ctimeNs`) or `"-"` if absent. */
export function fileStamp(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
}
