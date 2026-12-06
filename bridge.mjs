// Reversible, atomic multi-root bridge syncing Magpie's control JSON into
// every active Tianshu (rivet harness) 4.1.54+ installation (Desktop & CLI).
//
// Responsibilities:
// - Discover all Tianshu 4.1.54+ roots via targets.mjs (portable TianshuData,
//   launcher.json, RIVET_HOME / RIVET_CONFIG_PATH, platform defaults).
// - Translate Magpie's connection.json into per-software `<software>-magpie`
//   channels strictly matching 4.1.54 schemas (`provider.name === key`,
//   `endpointNetworkPolicy` for local/private gateways, `userSaved: true`,
//   reasoning capabilities, per-million pricing).
// - Keep sibling `provider-keys.json` in lockstep so Tianshu 4.1.54 never
//   shadows model updates with stale snapshots, while converging cleanly with
//   Tianshu's own `apiKey -> keyRef` secrets migration (zero rewrite loops).
// - Preserve all user providers, `null` preset tombstones, MCP/UI/agent config,
//   and restore original values cleanly on disconnect.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processExists } from "./proc.mjs";
import {
  buildTianshuDesired,
  canonicalJSON,
  isManagedChannelKey,
  modelsEquivalent,
  providerEquivalent,
  resolveChannelPolicy,
} from "./schema.mjs";
import { canonicalTargetKey, discoverTargets } from "./targets.mjs";
import { CONTROL_FILE } from "./tianshu.agent.js";

const STATE_VERSION = 1;
const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRANSIENT_BRIDGE_ERRORS = new Set(["LOCKED", "CONCURRENT_EDIT"]);
const activeBridges = new Map();

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clone = (v) => structuredClone(v);
const absent = () => ({ exists: false });
const present = (value) => ({ exists: true, value: clone(value) });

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

/** Resolves all control and state paths for the bridge. */
export function pathsFor({ home = os.homedir(), stateDir } = {}) {
  const control = stateDir
    ? path.join(path.resolve(stateDir), "connection.json")
    : path.resolve(CONTROL_FILE.replace(/^~(?=\/|$)/, home));
  const dir = path.dirname(control);
  return {
    dir,
    control,
    state: path.join(dir, "state.json"),
    pending: path.join(dir, "state.json.pending"),
    lock: path.join(dir, "bridge.lock"),
    status: path.join(dir, "status.json"),
  };
}

function assertNotSymlink(file, isDir = false) {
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

function readTextSafe(file) {
  if (!assertNotSymlink(file, false)) return null;
  return fs.readFileSync(file, "utf8");
}

function readJsonSafe(file) {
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

function writeTextAtomic(file, text) {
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

function formatJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

const STALE_CORRUPT_LOCK_MS = 10_000;
const LOCK_RETRY_DELAYS = [25, 35, 50, 65, 80, 100, 120, 150];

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

function acquireLock(lockFile) {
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
function recoverPending(p) {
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

function commitChanges(p, changes, nextState) {
  for (const change of changes) {
    if (readTextSafe(change.file) !== change.before) {
      throw Object.assign(
        new Error(`Target ${path.basename(change.file)} changed during bridge commit`),
        { code: "CONCURRENT_EDIT" },
      );
    }
  }
  writeTextAtomic(p.pending, formatJson({ version: STATE_VERSION, changes, nextState }));
  recoverPending(p);
}

function emptyState() {
  return { version: STATE_VERSION, targets: {} };
}

function readBridgeState(p) {
  const parsed = readJsonSafe(p.state)?.data;
  if (!parsed) return emptyState();
  if (parsed.version !== STATE_VERSION || !isPlainObject(parsed.targets)) {
    return emptyState();
  }
  return parsed;
}

/** Extracts the effective union of models for a provider inside `provider-keys.json`. */
function poolModelsFromKeysDoc(pkDoc, providerKey) {
  const entries = pkDoc?.providers?.[providerKey];
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const keyEntry of entries) {
    if (!isPlainObject(keyEntry) || !Array.isArray(keyEntry.models)) continue;
    for (const m of keyEntry.models) {
      if (!isPlainObject(m) || typeof m.id !== "string" || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
  }
  return out;
}

function isManagedModelRef(ref) {
  if (typeof ref !== "string") return false;
  const colon = ref.indexOf(":");
  return colon > 0 && isManagedChannelKey(ref.slice(0, colon));
}

function collectOrphanedManagedKeys(cfg, pkDoc) {
  const keys = new Set();
  if (isPlainObject(cfg?.provider?.providers)) {
    for (const k of Object.keys(cfg.provider.providers)) {
      if (isManagedChannelKey(k)) keys.add(k);
    }
  }
  if (isPlainObject(pkDoc?.providers)) {
    for (const k of Object.keys(pkDoc.providers)) {
      if (isManagedChannelKey(k)) keys.add(k);
    }
  }
  return [...keys];
}

/** Shared default-reference health predicate used by both convergence and apply paths. */
function analyzeDefaultRefs(cfg, prevManaged, wantKeys, want) {
  const curDefaultProvider = isPlainObject(cfg?.provider) ? cfg.provider.default : undefined;
  const defaultProviderBroken =
    typeof curDefaultProvider !== "string" ||
    !curDefaultProvider.trim() ||
    ((prevManaged.has(curDefaultProvider) || isManagedChannelKey(curDefaultProvider)) &&
      !wantKeys.has(curDefaultProvider));

  const curDefaultModel = isPlainObject(cfg?.agent) ? cfg.agent.defaultModel : undefined;
  let defaultModelBroken = false;
  if (curDefaultModel !== undefined) {
    if (typeof curDefaultModel !== "string" || !curDefaultModel.trim()) {
      defaultModelBroken = true;
    } else {
      const colon = curDefaultModel.indexOf(":");
      if (colon > 0) {
        const provKey = curDefaultModel.slice(0, colon);
        const modelId = curDefaultModel.slice(colon + 1);
        if (prevManaged.has(provKey) || wantKeys.has(provKey) || isManagedChannelKey(provKey)) {
          const listed = want.providersByKey[provKey]?.models ?? [];
          defaultModelBroken = !listed.some((m) => m.id === modelId);
        }
      }
    }
  }

  return { defaultProviderBroken, curDefaultModel, defaultModelBroken };
}

/** Inspects one managed channel's `provider-keys.json` entry; returns drift codes (empty = healthy). */
function inspectProviderKeysChannel(pkDoc, key, wantP) {
  if (!pkDoc || !isPlainObject(pkDoc.providers) || !hasOwn(pkDoc.providers, key)) return [];
  const pkEntries = pkDoc.providers[key];
  if (!Array.isArray(pkEntries) || pkEntries.length === 0) return [`empty_provider_keys:${key}`];
  const issues = [];
  if (pkEntries.some((e) => isPlainObject(e) && e.enabled === false)) {
    issues.push(`disabled_provider_key:${key}`);
  }
  const credsOk = pkEntries.every((entry) => {
    if (!isPlainObject(entry)) return false;
    const okKeyRef = entry.keyRef === key && !entry.apiKey && !entry.apiKeyEnv;
    const okInline = entry.apiKey === wantP.apiKey && !entry.keyRef && !entry.apiKeyEnv;
    return okKeyRef || okInline;
  });
  if (!credsOk) issues.push(`invalid_provider_key_creds:${key}`);
  const poolModels = poolModelsFromKeysDoc(pkDoc, key);
  if (poolModels !== null && !modelsEquivalent(poolModels, wantP.models)) {
    issues.push(`stale_provider_keys_models:${key}`);
  }
  return issues;
}

/**
 * Checks whether a target root already satisfies `want`, accounting for
 * Tianshu 4.1.54's legitimate post-load migrations (`apiKey -> keyRef`,
 * Zod model defaults, and generated `provider-keys.json`).
 */
function isTargetConverged(cfg, pkDoc, targetState, want) {
  if (!targetState || targetState.lastControlHash !== want.hash) return false;
  if (!isPlainObject(cfg?.provider) || !isPlainObject(cfg.provider.providers)) return false;

  const liveProviders = cfg.provider.providers;
  const wantKeys = new Set(want.channelKeys);
  const prevManaged = new Set(targetState.managedProviders ?? []);

  // Every previously managed or orphaned managed provider no longer in `want` must already be gone.
  for (const oldKey of prevManaged) {
    if (wantKeys.has(oldKey)) continue;
    if (hasOwn(liveProviders, oldKey)) return false;
    if (pkDoc?.providers && hasOwn(pkDoc.providers, oldKey)) return false;
  }
  for (const k of Object.keys(liveProviders)) {
    if (isManagedChannelKey(k) && !wantKeys.has(k)) return false;
  }
  if (isPlainObject(pkDoc?.providers)) {
    for (const k of Object.keys(pkDoc.providers)) {
      if (isManagedChannelKey(k) && !wantKeys.has(k)) return false;
    }
  }

  // Every desired channel must match in config.json AND not be shadowed/broken in provider-keys.json.
  for (const key of want.channelKeys) {
    const wantP = want.providersByKey[key];
    const liveP = liveProviders[key];
    if (!providerEquivalent(key, liveP, wantP, { allowKeyRef: true })) return false;
    if (inspectProviderKeysChannel(pkDoc, key, wantP).length > 0) return false;
  }

  // Default provider / defaultModel must not be cleared or pointing to a removed managed target.
  const { defaultProviderBroken, curDefaultModel, defaultModelBroken } = analyzeDefaultRefs(
    cfg,
    prevManaged,
    wantKeys,
    want,
  );
  if (defaultProviderBroken) return false;
  if (want.defaultModel) {
    if (defaultModelBroken || curDefaultModel === undefined) return false;
  } else if (defaultModelBroken) {
    return false;
  }

  return true;
}

function applyConnectToTarget(target, targetState, want) {
  assertNotSymlink(path.dirname(target.configPath), true);
  const cfgRead = readJsonSafe(target.configPath);
  const beforeCfgText = cfgRead ? cfgRead.text : null;
  const cfg = cfgRead ? clone(cfgRead.data) : {};

  const pkRead = readJsonSafe(target.providerKeysPath);
  const beforePkText = pkRead ? pkRead.text : null;
  const pkDoc = pkRead ? clone(pkRead.data) : null;

  if (isTargetConverged(cfg, pkDoc, targetState, want)) {
    return {
      changed: false,
      changes: [],
      nextTargetState: targetState,
    };
  }

  // Ensure structure while preserving every unrelated key and null tombstone.
  if (!isPlainObject(cfg.provider)) cfg.provider = {};
  if (!isPlainObject(cfg.provider.providers)) cfg.provider.providers = {};

  const orphanedManaged = collectOrphanedManagedKeys(cfg, pkDoc);
  const prevState = targetState
    ? clone(targetState)
    : {
        configPath: target.configPath,
        providerKeysPath: target.providerKeysPath,
        lastControlHash: null,
        managedProviders: orphanedManaged,
        beforeDefault:
          hasOwn(cfg.provider, "default") && !isManagedChannelKey(cfg.provider.default)
            ? present(cfg.provider.default)
            : absent(),
        beforeDefaultModel:
          isPlainObject(cfg.agent) &&
          hasOwn(cfg.agent, "defaultModel") &&
          !isManagedModelRef(cfg.agent.defaultModel)
            ? present(cfg.agent.defaultModel)
            : absent(),
        createdAgentSection: !hasOwn(cfg, "agent"),
        beforeProviders: {},
        beforeProviderKeys: {},
        appliedDefault: null,
        appliedDefaultModel: null,
      };

  const wantKeys = new Set(want.channelKeys);
  const prevManaged = new Set([...(prevState.managedProviders ?? []), ...orphanedManaged]);
  let pkModified = false;

  // 1. Remove channels that disappeared from Magpie's catalog.
  for (const oldKey of prevManaged) {
    if (wantKeys.has(oldKey)) continue;
    const savedBefore = prevState.beforeProviders?.[oldKey];
    if (savedBefore?.exists) {
      cfg.provider.providers[oldKey] = clone(savedBefore.value);
    } else {
      delete cfg.provider.providers[oldKey];
    }
    delete prevState.beforeProviders[oldKey];

    if (pkDoc && isPlainObject(pkDoc.providers)) {
      const savedPk = prevState.beforeProviderKeys?.[oldKey];
      if (savedPk?.exists) {
        pkDoc.providers[oldKey] = clone(savedPk.value);
        pkModified = true;
      } else if (hasOwn(pkDoc.providers, oldKey)) {
        delete pkDoc.providers[oldKey];
        pkModified = true;
      }
    }
    delete prevState.beforeProviderKeys[oldKey];
  }

  // 2. Write each active channel cleanly (inline apiKey, no stale keyRef,
  //    name === key, endpointNetworkPolicy, userSaved: true, fresh models).
  for (const key of want.channelKeys) {
    if (!hasOwn(prevState.beforeProviders, key)) {
      prevState.beforeProviders[key] =
        !isManagedChannelKey(key) && hasOwn(cfg.provider.providers, key)
          ? present(cfg.provider.providers[key])
          : absent();
    }
    if (!hasOwn(prevState.beforeProviderKeys, key)) {
      const hasPkEntry = pkDoc && isPlainObject(pkDoc.providers) && hasOwn(pkDoc.providers, key);
      prevState.beforeProviderKeys[key] =
        !isManagedChannelKey(key) && hasPkEntry ? present(pkDoc.providers[key]) : absent();
    }

    cfg.provider.providers[key] = clone(want.providersByKey[key]);

    // Clear managed channel entry from provider-keys.json so Tianshu 4.1.54's
    // next loadConfig() migrates the fresh apiKey into secrets.json and rebuilds
    // provider-keys.json from our fresh models without shadowing.
    if (pkDoc && isPlainObject(pkDoc.providers) && hasOwn(pkDoc.providers, key)) {
      delete pkDoc.providers[key];
      pkModified = true;
    }
  }

  // 3. Point provider.default & agent.defaultModel at the chosen Magpie model.
  //    On initial connect or whenever the user picks a new model in Magpie,
  //    update both keys. On background catalog-only refreshes (same selection),
  //    preserve any manual model switch the user made inside Tianshu unless it
  //    now points at a removed Magpie channel/model.
  const isInitialConnect = !targetState;
  const selectionChanged =
    isInitialConnect ||
    prevState.appliedDefault !== want.defaultProvider ||
    (prevState.appliedDefaultModel ?? null) !== (want.defaultModel ?? null);

  const { defaultProviderBroken, curDefaultModel, defaultModelBroken } = analyzeDefaultRefs(
    cfg,
    prevManaged,
    wantKeys,
    want,
  );

  if (selectionChanged || defaultProviderBroken || (defaultModelBroken && want.defaultModel)) {
    cfg.provider.default = want.defaultProvider;
  }

  if (want.defaultModel) {
    if (selectionChanged || defaultModelBroken || curDefaultModel === undefined) {
      if (!isPlainObject(cfg.agent)) cfg.agent = {};
      cfg.agent.defaultModel = want.defaultModel;
    }
  } else if (
    isPlainObject(cfg.agent) &&
    hasOwn(cfg.agent, "defaultModel") &&
    (defaultModelBroken || (prevState.appliedDefaultModel && cfg.agent.defaultModel === prevState.appliedDefaultModel))
  ) {
    const validBeforeDefaultModel =
      prevState.beforeDefaultModel?.exists &&
      typeof prevState.beforeDefaultModel.value === "string" &&
      prevState.beforeDefaultModel.value.trim().length > 0;
    if (validBeforeDefaultModel) cfg.agent.defaultModel = clone(prevState.beforeDefaultModel.value);
    else delete cfg.agent.defaultModel;
  }

  const nextTargetState = {
    ...prevState,
    configPath: target.configPath,
    providerKeysPath: target.providerKeysPath,
    lastControlHash: want.hash,
    managedProviders: [...want.channelKeys],
    appliedDefault: want.defaultProvider,
    appliedDefaultModel: want.defaultModel ?? null,
  };

  const afterCfgText = formatJson(cfg);
  const changes = [];
  if (afterCfgText !== beforeCfgText) {
    changes.push({ file: target.configPath, before: beforeCfgText, after: afterCfgText });
  }
  if (pkDoc && pkModified) {
    const afterPkText = formatJson(pkDoc);
    if (afterPkText !== beforePkText) {
      changes.push({ file: target.providerKeysPath, before: beforePkText, after: afterPkText });
    }
  }

  return {
    changed: changes.length > 0 || canonicalJSON(targetState) !== canonicalJSON(nextTargetState),
    changes,
    nextTargetState,
  };
}

function applyDisconnectToTarget(targetState) {
  assertNotSymlink(path.dirname(targetState.configPath), true);
  const cfgRead = readJsonSafe(targetState.configPath);
  const pkRead = readJsonSafe(targetState.providerKeysPath);
  const changes = [];

  const managed = [...new Set([...(targetState.managedProviders ?? []), ...collectOrphanedManagedKeys(cfgRead?.data, pkRead?.data)])];
  const managedSet = new Set(managed);

  if (cfgRead) {
    const cfg = clone(cfgRead.data);
    let cfgModified = false;

    if (isPlainObject(cfg.provider) && isPlainObject(cfg.provider.providers)) {
      for (const key of managed) {
        const savedBefore = targetState.beforeProviders?.[key];
        if (savedBefore?.exists) {
          cfg.provider.providers[key] = clone(savedBefore.value);
          cfgModified = true;
        } else if (hasOwn(cfg.provider.providers, key)) {
          delete cfg.provider.providers[key];
          cfgModified = true;
        }
      }
    }

    // Restore provider.default only if it still points to a Magpie-managed channel.
    if (isPlainObject(cfg.provider) && hasOwn(cfg.provider, "default")) {
      const curDefault = cfg.provider.default;
      if (curDefault === targetState.appliedDefault || managedSet.has(curDefault)) {
        if (targetState.beforeDefault?.exists) {
          cfg.provider.default = clone(targetState.beforeDefault.value);
        } else {
          delete cfg.provider.default;
        }
        cfgModified = true;
      }
    }

    // Restore agent.defaultModel only if it still points to a Magpie-managed model.
    if (isPlainObject(cfg.agent) && hasOwn(cfg.agent, "defaultModel")) {
      const curModel = cfg.agent.defaultModel;
      const pointsManaged =
        curModel === targetState.appliedDefaultModel ||
        (typeof curModel === "string" && managed.some((k) => curModel.startsWith(`${k}:`)));
      if (pointsManaged) {
        if (targetState.beforeDefaultModel?.exists) {
          cfg.agent.defaultModel = clone(targetState.beforeDefaultModel.value);
        } else {
          delete cfg.agent.defaultModel;
        }
        cfgModified = true;
      }
      if (targetState.createdAgentSection && Object.keys(cfg.agent).length === 0) {
        delete cfg.agent;
        cfgModified = true;
      }
    }

    if (cfgModified) {
      const afterCfgText = formatJson(cfg);
      if (afterCfgText !== cfgRead.text) {
        changes.push({ file: targetState.configPath, before: cfgRead.text, after: afterCfgText });
      }
    }
  }

  if (pkRead && isPlainObject(pkRead.data?.providers)) {
    const pkDoc = clone(pkRead.data);
    let pkModified = false;
    for (const key of managed) {
      const savedPk = targetState.beforeProviderKeys?.[key];
      if (savedPk?.exists) {
        pkDoc.providers[key] = clone(savedPk.value);
        pkModified = true;
      } else if (hasOwn(pkDoc.providers, key)) {
        delete pkDoc.providers[key];
        pkModified = true;
      }
    }
    if (pkModified) {
      const afterPkText = formatJson(pkDoc);
      if (afterPkText !== pkRead.text) {
        changes.push({ file: targetState.providerKeysPath, before: pkRead.text, after: afterPkText });
      }
    }
  }

  return { changes };
}

function writeStatusIfChanged(p, statusObj) {
  const nextText = formatJson(statusObj);
  let prevText = null;
  try {
    prevText = readTextSafe(p.status);
  } catch {
    prevText = null;
  }
  if (prevText !== nextText) {
    writeTextAtomic(p.status, nextText);
  }
}

/** Extracts the nested `settings` plain object from a parsed control payload, if present. */
export function extractControlSettings(control) {
  return isPlainObject(control) && isPlainObject(control.settings) ? control.settings : null;
}

/** Merges `controlSettings.customHomes` into `discoverOpts` unless already explicitly specified. */
export function resolveDiscoverOpts(discoverOpts = {}, controlSettings = null) {
  if (discoverOpts.customHomes !== undefined) return discoverOpts;
  const customHomes = typeof controlSettings?.customHomes === "string" ? controlSettings.customHomes.trim() : "";
  return customHomes ? { ...discoverOpts, customHomes } : discoverOpts;
}

function readControlSettingsQuiet(p) {
  try {
    const raw = readJsonSafe(p.control)?.data ?? null;
    return extractControlSettings(raw);
  } catch {
    return null;
  }
}

function effectiveDiscoverOptsFor(p, discoverOpts = {}, controlSettings = undefined) {
  if (discoverOpts.customHomes !== undefined) return discoverOpts;
  const settings = controlSettings === undefined ? readControlSettingsQuiet(p) : controlSettings;
  return resolveDiscoverOpts(discoverOpts, settings);
}

/**
 * Computes the disconnected form of `connection.json` matching Magpie's
 * `settingsKept` semantics: preserves a valid non-empty `settings` object
 * while removing connection keys; resets corrupt or non-object JSON to `{}`.
 */
function buildDisconnectedControl(beforeText) {
  if (beforeText === null) return { needsClear: false, after: null };
  let parsed;
  try {
    parsed = JSON.parse(beforeText.replace(/^\uFEFF/, ""));
  } catch {
    return { needsClear: true, after: "{}\n" };
  }
  if (!isPlainObject(parsed)) {
    return { needsClear: true, after: "{}\n" };
  }
  const hasSettings = isPlainObject(parsed.settings) && Object.keys(parsed.settings).length > 0;
  const hasOtherKeys = Object.keys(parsed).some((k) => k !== "settings");
  if (hasSettings) {
    if (!hasOtherKeys) return { needsClear: false, after: beforeText };
    return { needsClear: true, after: formatJson({ settings: parsed.settings }) };
  }
  if (beforeText.trim() === "{}") {
    return { needsClear: false, after: beforeText };
  }
  return { needsClear: true, after: "{}\n" };
}

/**
 * Runs one full reconciliation pass between Magpie's control file and every
 * discovered Tianshu 4.1.54+ target root. Never writes secrets into status.json.
 */
export function syncBridge(p = pathsFor(), discoverOpts = {}) {
  const initialDiscoverOpts = effectiveDiscoverOptsFor(p, discoverOpts);
  let { targets, detected } = discoverTargets(initialDiscoverOpts);
  const controlExists = fs.existsSync(p.control);
  const stateExists = fs.existsSync(p.state);
  const pendingExists = fs.existsSync(p.pending);

  // If Tianshu is not installed and Magpie has never wired this plugin, leave
  // the filesystem untouched so Magpie does not falsely detect Tianshu.
  if (!detected && !controlExists && !stateExists && !pendingExists) {
    return {
      version: STATE_VERSION,
      state: "not_installed",
      detected: false,
      targets: [],
    };
  }

  const release = acquireLock(p.lock);
  try {
    recoverPending(p);

    const state = readBridgeState(p);
    const controlRaw = readJsonSafe(p.control)?.data ?? null;
    const lockedDiscoverOpts = effectiveDiscoverOptsFor(p, discoverOpts, extractControlSettings(controlRaw));
    if (lockedDiscoverOpts.customHomes !== initialDiscoverOpts.customHomes) {
      ({ targets, detected } = discoverTargets(lockedDiscoverOpts));
    }
    const want = buildTianshuDesired(controlRaw, { env: lockedDiscoverOpts.env });

    const targetSummaries = [];
    const nextTargetsState = {};
    const allChanges = [];

    if (want) {
      const activeKeys = new Set();

      for (const target of targets) {
        activeKeys.add(target.key);
        const existingState = state.targets[target.key] ?? null;
        try {
          const res = applyConnectToTarget(target, existingState, want);
          allChanges.push(...res.changes);
          nextTargetsState[target.key] = res.nextTargetState;
          targetSummaries.push({
            source: target.source,
            rivetHome: target.rivetHome,
            configPath: target.configPath,
            status: res.changed ? "synced" : "up_to_date",
            channels: [...want.channelKeys],
            defaultProvider: want.defaultProvider,
            ...(want.defaultModel ? { defaultModel: want.defaultModel } : {}),
          });
        } catch (err) {
          if (existingState) nextTargetsState[target.key] = existingState;
          targetSummaries.push({
            source: target.source,
            rivetHome: target.rivetHome,
            configPath: target.configPath,
            status: "error",
            error: err?.message ?? String(err),
          });
        }
      }

      // Restore any previously synced target that is no longer discovered.
      for (const [oldKey, oldState] of Object.entries(state.targets)) {
        if (activeKeys.has(oldKey)) continue;
        try {
          const { changes } = applyDisconnectToTarget(oldState);
          allChanges.push(...changes);
        } catch (err) {
          nextTargetsState[oldKey] = oldState;
          targetSummaries.push({
            source: "previous",
            rivetHome: path.dirname(oldState.configPath),
            configPath: oldState.configPath,
            status: "error",
            error: err?.message ?? String(err),
          });
        }
      }

      const nextStateObj =
        Object.keys(nextTargetsState).length > 0
          ? { version: STATE_VERSION, targets: nextTargetsState }
          : null;

      if (allChanges.length > 0 || canonicalJSON(state) !== canonicalJSON(nextStateObj ?? emptyState())) {
        commitChanges(p, allChanges, nextStateObj);
      }

      const hasError = targetSummaries.some((t) => t.status === "error");
      const statusObj = {
        version: STATE_VERSION,
        state: hasError ? "partial_error" : "connected",
        detected,
        channels: [...want.channelKeys],
        defaultProvider: want.defaultProvider,
        ...(want.defaultModel ? { defaultModel: want.defaultModel } : {}),
        targets: targetSummaries,
      };
      writeStatusIfChanged(p, statusObj);
      return statusObj;
    }

    // Disconnected: restore every target we previously touched.
    for (const [oldKey, oldState] of Object.entries(state.targets)) {
      try {
        const { changes } = applyDisconnectToTarget(oldState);
        allChanges.push(...changes);
        targetSummaries.push({
          source: "restored",
          rivetHome: path.dirname(oldState.configPath),
          configPath: oldState.configPath,
          status: "restored",
        });
      } catch (err) {
        nextTargetsState[oldKey] = oldState;
        targetSummaries.push({
          source: "restored",
          rivetHome: path.dirname(oldState.configPath),
          configPath: oldState.configPath,
          status: "error",
          error: err?.message ?? String(err),
        });
      }
    }

    const nextStateObj =
      Object.keys(nextTargetsState).length > 0
        ? { version: STATE_VERSION, targets: nextTargetsState }
        : null;

    if (allChanges.length > 0 || (stateExists && canonicalJSON(state) !== canonicalJSON(nextStateObj ?? emptyState())) || (stateExists && nextStateObj === null)) {
      commitChanges(p, allChanges, nextStateObj);
    }

    // Include discovered idle targets in status.json (also signals presence for Desktop-only installs).
    const listedKeys = new Set(targetSummaries.map((t) => canonicalTargetKey(t.configPath, discoverOpts.platform)));
    for (const target of targets) {
      if (listedKeys.has(target.key)) continue;
      targetSummaries.push({
        source: target.source,
        rivetHome: target.rivetHome,
        configPath: target.configPath,
        status: "idle",
      });
    }

    const hasError = targetSummaries.some((t) => t.status === "error");
    const statusObj = {
      version: STATE_VERSION,
      state: hasError ? "partial_error" : "disconnected",
      detected,
      targets: targetSummaries,
    };
    if (detected || stateExists || controlExists) {
      writeStatusIfChanged(p, statusObj);
    }
    return statusObj;
  } finally {
    release();
  }
}

function isControlActive(p, env) {
  try {
    const raw = readJsonSafe(p.control)?.data ?? null;
    return Boolean(buildTianshuDesired(raw, { env }));
  } catch {
    return false;
  }
}

function controlNeedsClear(p) {
  try {
    const raw = readTextSafe(p.control);
    return buildDisconnectedControl(raw).needsClear;
  } catch {
    return fs.existsSync(p.control);
  }
}

function hasDanglingManagedRefs(cfg) {
  if (!isPlainObject(cfg)) return false;
  if (isPlainObject(cfg.provider) && hasOwn(cfg.provider, "default") && isManagedChannelKey(cfg.provider.default)) {
    return true;
  }
  if (isPlainObject(cfg.agent) && hasOwn(cfg.agent, "defaultModel") && isManagedModelRef(cfg.agent.defaultModel)) {
    return true;
  }
  return false;
}

function reapOrphanedManagedInTarget(target) {
  assertNotSymlink(path.dirname(target.configPath), true);
  const cfgRead = readJsonSafe(target.configPath);
  const pkRead = readJsonSafe(target.providerKeysPath);
  const orphaned = collectOrphanedManagedKeys(cfgRead?.data, pkRead?.data);
  const danglingRefs = hasDanglingManagedRefs(cfgRead?.data);
  if (orphaned.length === 0 && !danglingRefs) return { changes: [], reaped: [] };

  const changes = [];
  if (cfgRead) {
    const cfg = clone(cfgRead.data);
    let cfgModified = false;
    if (isPlainObject(cfg.provider) && isPlainObject(cfg.provider.providers)) {
      for (const key of orphaned) {
        if (hasOwn(cfg.provider.providers, key)) {
          delete cfg.provider.providers[key];
          cfgModified = true;
        }
      }
    }
    if (isPlainObject(cfg.provider) && hasOwn(cfg.provider, "default") && isManagedChannelKey(cfg.provider.default)) {
      delete cfg.provider.default;
      cfgModified = true;
    }
    if (isPlainObject(cfg.agent) && hasOwn(cfg.agent, "defaultModel") && isManagedModelRef(cfg.agent.defaultModel)) {
      delete cfg.agent.defaultModel;
      cfgModified = true;
    }
    if (cfgModified) {
      const afterCfgText = formatJson(cfg);
      if (afterCfgText !== cfgRead.text) {
        changes.push({ file: target.configPath, before: cfgRead.text, after: afterCfgText });
      }
    }
  }
  if (pkRead && isPlainObject(pkRead.data?.providers)) {
    const pkDoc = clone(pkRead.data);
    let pkModified = false;
    for (const key of orphaned) {
      if (hasOwn(pkDoc.providers, key)) {
        delete pkDoc.providers[key];
        pkModified = true;
      }
    }
    if (pkModified) {
      const afterPkText = formatJson(pkDoc);
      if (afterPkText !== pkRead.text) {
        changes.push({ file: target.providerKeysPath, before: pkRead.text, after: afterPkText });
      }
    }
  }
  return { changes, reaped: orphaned };
}

/**
 * Forces restoration of all tracked targets regardless of connection.json,
 * and reaps any orphaned `*-magpie` channels (or dangling managed defaults)
 * in discovered targets even if `state.json` is absent. Pass `{ disconnect: true }`
 * as the 3rd argument to also clear an active or malformed `connection.json`.
 */
export function restoreBridge(p = pathsFor(), discoverOpts = {}, { disconnect = false } = {}) {
  const stateExists = fs.existsSync(p.state);
  const pendingExists = fs.existsSync(p.pending);
  const controlActiveBefore = isControlActive(p, discoverOpts.env);
  const needsControlClear = disconnect && controlNeedsClear(p);
  const resolvedDiscoverOpts = effectiveDiscoverOptsFor(p, discoverOpts);
  let { targets, detected } = discoverTargets(resolvedDiscoverOpts);
  const hasOrphanedInDiscovered = targets.some((t) => {
    try {
      const cfg = readJsonSafe(t.configPath)?.data ?? null;
      const pk = readJsonSafe(t.providerKeysPath)?.data ?? null;
      return collectOrphanedManagedKeys(cfg, pk).length > 0 || hasDanglingManagedRefs(cfg);
    } catch {
      return false;
    }
  });
  if (!stateExists && !pendingExists && !needsControlClear && !hasOrphanedInDiscovered) {
    return {
      version: STATE_VERSION,
      state: "disconnected",
      restored: [],
      controlStillConnected: controlActiveBefore,
    };
  }
  const release = acquireLock(p.lock);
  try {
    recoverPending(p);
    const lockedDiscoverOpts = effectiveDiscoverOptsFor(p, discoverOpts);
    if (lockedDiscoverOpts.customHomes !== resolvedDiscoverOpts.customHomes) {
      ({ targets, detected } = discoverTargets(lockedDiscoverOpts));
    }
    const state = readBridgeState(p);
    const allChanges = [];
    const restored = [];
    const remaining = {};
    const handledKeys = new Set();
    let reapHadError = false;

    let controlDisconnected = false;
    if (disconnect) {
      const beforeControl = readTextSafe(p.control);
      const nextControl = buildDisconnectedControl(beforeControl);
      if (nextControl.needsClear) {
        allChanges.push({ file: p.control, before: beforeControl, after: nextControl.after });
        controlDisconnected = true;
      }
    }

    for (const [key, oldState] of Object.entries(state.targets)) {
      handledKeys.add(key);
      try {
        const { changes } = applyDisconnectToTarget(oldState);
        allChanges.push(...changes);
        restored.push({ configPath: oldState.configPath, status: "restored" });
      } catch (err) {
        remaining[key] = oldState;
        restored.push({ configPath: oldState.configPath, status: "error", error: err?.message ?? String(err) });
      }
    }
    for (const target of targets) {
      if (handledKeys.has(target.key)) continue;
      try {
        const { changes, reaped } = reapOrphanedManagedInTarget(target);
        if (changes.length > 0) {
          allChanges.push(...changes);
          restored.push({ configPath: target.configPath, status: "restored", reaped });
        }
      } catch (err) {
        reapHadError = true;
        restored.push({ configPath: target.configPath, status: "error", error: err?.message ?? String(err) });
      }
    }
    const nextState = Object.keys(remaining).length > 0 ? { version: STATE_VERSION, targets: remaining } : null;
    if (allChanges.length > 0 || stateExists || pendingExists) {
      commitChanges(p, allChanges, nextState);
    }
    const hasError = Object.keys(remaining).length > 0 || reapHadError;
    if (detected) {
      writeStatusIfChanged(p, {
        version: STATE_VERSION,
        state: hasError ? "partial_error" : "disconnected",
        detected,
        targets: targets.map((t) => ({
          source: t.source,
          rivetHome: t.rivetHome,
          configPath: t.configPath,
          status: "idle",
        })),
      });
    }
    return {
      version: STATE_VERSION,
      state: hasError ? "partial_error" : "disconnected",
      restored,
      ...(controlDisconnected ? { controlDisconnected: true } : {}),
      controlStillConnected: isControlActive(p, discoverOpts.env),
    };
  } finally {
    release();
  }
}

/** Read-only health inspection of a single target root for `doctor.mjs`. */
export function diagnoseTarget(target, targetState, want) {
  const drifts = [];
  let symlinkError = null;
  try {
    assertNotSymlink(path.dirname(target.configPath), true);
    assertNotSymlink(target.configPath, false);
    assertNotSymlink(target.providerKeysPath, false);
  } catch (err) {
    symlinkError = err?.message ?? String(err);
  }

  const configExists = fs.existsSync(target.configPath);
  const providerKeysExists = fs.existsSync(target.providerKeysPath);

  // Check directory writability (or nearest existing ancestor if target root not created yet).
  let writable = true;
  let probeDir = path.dirname(target.configPath);
  while (probeDir && !fs.existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }
  try {
    if (probeDir && fs.existsSync(probeDir)) {
      fs.accessSync(probeDir, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch {
    writable = false;
  }

  let parseError = null;
  let cfg = null;
  let pkDoc = null;
  if (!symlinkError) {
    try {
      cfg = readJsonSafe(target.configPath)?.data ?? null;
      pkDoc = readJsonSafe(target.providerKeysPath)?.data ?? null;
    } catch (err) {
      parseError = err?.message ?? String(err);
    }
  }

  let converged = null;
  if (!symlinkError && !parseError && want) {
    converged = isTargetConverged(cfg, pkDoc, targetState, want);
    if (!targetState) {
      drifts.push("untracked_target");
    } else if (targetState.lastControlHash !== want.hash) {
      drifts.push("control_hash_changed");
    }
    const liveProviders = isPlainObject(cfg?.provider?.providers) ? cfg.provider.providers : {};
    const wantKeys = new Set(want.channelKeys);
    const prevManaged = new Set(targetState?.managedProviders ?? []);

    for (const k of Object.keys(liveProviders)) {
      if (isManagedChannelKey(k) && !wantKeys.has(k)) drifts.push(`orphaned_channel:${k}`);
    }
    if (isPlainObject(pkDoc?.providers)) {
      for (const k of Object.keys(pkDoc.providers)) {
        if (isManagedChannelKey(k) && !wantKeys.has(k)) drifts.push(`orphaned_provider_keys:${k}`);
      }
    }
    for (const key of want.channelKeys) {
      const wantP = want.providersByKey[key];
      const liveP = liveProviders[key];
      if (!liveP) {
        drifts.push(`missing_channel:${key}`);
        continue;
      }
      if (wantP.endpointNetworkPolicy && canonicalJSON(liveP.endpointNetworkPolicy ?? null) !== canonicalJSON(wantP.endpointNetworkPolicy)) {
        drifts.push(`missing_endpoint_policy:${key}`);
      }
      if (wantP.userSaved === true && liveP.userSaved !== true) {
        drifts.push(`userSaved_drift:${key}`);
      }
      if (!providerEquivalent(key, liveP, wantP, { allowKeyRef: true })) {
        drifts.push(`provider_mismatch:${key}`);
      }
      drifts.push(...inspectProviderKeysChannel(pkDoc, key, wantP));
    }
    const { defaultProviderBroken, curDefaultModel, defaultModelBroken } = analyzeDefaultRefs(
      cfg ?? {},
      prevManaged,
      wantKeys,
      want,
    );
    if (defaultProviderBroken) drifts.push("broken_default_provider");
    if ((want.defaultModel && (defaultModelBroken || curDefaultModel === undefined)) || (!want.defaultModel && defaultModelBroken)) {
      drifts.push("broken_default_model");
    }
  } else if (!symlinkError && !parseError && !want) {
    for (const k of collectOrphanedManagedKeys(cfg, pkDoc)) {
      drifts.push(`orphaned_channel:${k}`);
    }
  }

  return {
    source: target.source,
    rivetHome: target.rivetHome,
    configPath: target.configPath,
    configExists,
    providerKeysExists,
    writable,
    symlinkError,
    parseError,
    converged,
    drifts: [...new Set(drifts)],
    managedProviders: targetState?.managedProviders ?? [],
  };
}

/** Read-only status snapshot without mutating any Tianshu files. */
export function inspectBridge(p = pathsFor(), discoverOpts = {}) {
  let controlConnected = false;
  let selectedModel = null;
  let modelCount = 0;
  let controlError = null;
  let controlSettings = null;
  try {
    const raw = readJsonSafe(p.control)?.data ?? null;
    controlSettings = extractControlSettings(raw);
    const want = buildTianshuDesired(raw, { env: discoverOpts.env });
    if (want) {
      controlConnected = true;
      selectedModel = want.defaultModel ?? null;
      modelCount = Object.values(want.providersByKey).reduce((sum, prov) => sum + (prov.models?.length ?? 0), 0);
    }
  } catch (err) {
    controlError = err?.message ?? String(err);
  }
  const resolvedDiscoverOpts = effectiveDiscoverOptsFor(p, discoverOpts, controlSettings);
  const { targets, detected } = discoverTargets(resolvedDiscoverOpts);

  let tracked = {};
  try {
    tracked = readBridgeState(p).targets;
  } catch {
    tracked = {};
  }

  return {
    controlFile: p.control,
    detected,
    controlConnected,
    selectedModel,
    modelCount,
    ...(controlError ? { controlError } : {}),
    targets: targets.map((t) => ({
      source: t.source,
      rivetHome: t.rivetHome,
      configPath: t.configPath,
      configExists: fs.existsSync(t.configPath),
      providerKeysExists: fs.existsSync(t.providerKeysPath),
      managedProviders: tracked[t.key]?.managedProviders ?? [],
    })),
  };
}

function fileStamp(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : "-";
}

/**
 * Starts the background bridge loop (stat-guarded 750ms polling + fs.watch
 * fast-path on the control directory). Returns a `stop()` function.
 */
export function startBridge(
  p = pathsFor(),
  {
    interval = 750,
    discoverOpts = {},
    onError = () =>
      console.error("Tianshu bridge sync paused; run `magpie-tianshu status` for details (configuration retained)."),
  } = {},
) {
  const effectiveDiscoverOpts = { nonBlockingRegistry: true, ...discoverOpts };
  const isWin = (effectiveDiscoverOpts.platform ?? process.platform) === "win32";
  const bridgeKey = canonicalTargetKey(p.state, effectiveDiscoverOpts.platform);
  if (activeBridges.has(bridgeKey)) return activeBridges.get(bridgeKey);

  let previousStamp = "";
  let previousError = "";
  let consecutiveTransientErrors = 0;
  let watcher = null;
  let debounceTimer = null;

  const ensureWatcher = () => {
    if (watcher || !fs.existsSync(p.dir)) return;
    const controlName = path.basename(p.control);
    try {
      watcher = fs.watch(p.dir, { persistent: false }, (_event, filename) => {
        if (filename) {
          const changedName = String(filename);
          const matches = isWin
            ? changedName.toLowerCase() === controlName.toLowerCase()
            : changedName === controlName;
          if (!matches) return;
        }
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          tick();
        }, 80);
        debounceTimer.unref?.();
      });
      watcher.on("error", () => {
        try {
          watcher?.close();
        } catch {
          // ignore
        }
        watcher = null;
      });
    } catch {
      watcher = null;
    }
  };

  let cachedControlStamp = null;
  let cachedControlSettings = null;
  const resetControlSettingsCache = () => {
    cachedControlStamp = null;
    cachedControlSettings = null;
  };
  const readCachedControlSettings = (controlStamp) => {
    if (controlStamp === cachedControlStamp) return cachedControlSettings;
    if (controlStamp === "-") {
      cachedControlStamp = controlStamp;
      cachedControlSettings = null;
      return null;
    }
    try {
      const raw = readJsonSafe(p.control)?.data ?? null;
      const settings = extractControlSettings(raw);
      cachedControlStamp = controlStamp;
      cachedControlSettings = settings;
      return settings;
    } catch {
      // Never poison the cache on transient read errors or half-written JSON.
      resetControlSettingsCache();
      return null;
    }
  };

  const computeStamp = () => {
    const controlStamp = fileStamp(p.control);
    const controlSettings = readCachedControlSettings(controlStamp);
    const resolvedOpts = effectiveDiscoverOptsFor(p, effectiveDiscoverOpts, controlSettings);
    const { targets, detected } = discoverTargets(resolvedOpts);
    const policy = resolveChannelPolicy(resolvedOpts.env, controlSettings);
    const otherFiles = [p.state, p.pending];
    for (const t of targets) {
      otherFiles.push(t.configPath, t.providerKeysPath);
    }
    return `${detected ? "1" : "0"}|${policy.mode}:${policy.excludePrefixes.join(",")}|${targets.map((t) => t.key).join(",")}|${controlStamp}|${otherFiles.map(fileStamp).join("|")}`;
  };

  const tick = () => {
    try {
      ensureWatcher();
      const stamp = computeStamp();
      if (stamp === previousStamp) return;
      syncBridge(p, effectiveDiscoverOpts);
      previousStamp = computeStamp();
      previousError = "";
      consecutiveTransientErrors = 0;
      ensureWatcher();
    } catch (err) {
      previousStamp = "";
      resetControlSettingsCache();
      if (TRANSIENT_BRIDGE_ERRORS.has(err?.code)) {
        consecutiveTransientErrors += 1;
        if (consecutiveTransientErrors < 3) return;
      } else {
        consecutiveTransientErrors = 0;
      }
      const msg = err?.message ?? String(err);
      if (msg !== previousError) onError(err);
      previousError = msg;
    }
  };

  tick();
  const timer = setInterval(tick, interval);
  timer.unref?.();

  const stop = () => {
    clearInterval(timer);
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
      watcher = null;
    }
    activeBridges.delete(bridgeKey);
  };

  activeBridges.set(bridgeKey, stop);
  return stop;
}
