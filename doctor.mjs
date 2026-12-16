// Read-only diagnostics (`magpie-tianshu doctor`) for magpie-agent-tianshu-harness.
// Never mutates user files and never prints gateway keys or secrets.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { diagnoseTarget, extractControlSettings, pathsFor, resolveDiscoverOpts } from "./bridge.mjs";
import {
  buildTianshuDesired,
  describeChannelPolicy,
  endpointNetworkPolicyFor,
  parseGatewayUrl,
} from "./schema.mjs";
import { discoverTargets } from "./targets.mjs";

const TIANSHU_PLUGIN_RE = /(?:^|[^a-z0-9])tianshu|(?:^|[^a-z0-9])rivet(?:[^a-z0-9]|harness|$)|天枢/i;

function readJsonQuiet(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, data: null, error: null, symlink: false };
    return { exists: true, data: null, error: err?.message ?? String(err), symlink: false };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, data: null, error: `Refusing symlink: ${file}`, symlink: true };
  }
  if (!st.isFile()) {
    return { exists: true, data: null, error: `Unexpected file type: ${file}`, symlink: false };
  }
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const trimmed = raw.trim();
    if (!trimmed) return { exists: true, data: {}, error: null, symlink: false };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        exists: true,
        data: null,
        error: `Expected JSON object in ${path.basename(file)}`,
        symlink: false,
      };
    }
    return { exists: true, data: parsed, error: null, symlink: false };
  } catch (err) {
    return { exists: true, data: null, error: err?.message ?? String(err), symlink: false };
  }
}

/** Lightweight TCP reachability probe (no HTTP request, no API spend, no secrets). */
function probeTcpEndpoint(baseUrl, { timeoutMs = 2000 } = {}) {
  let url;
  try {
    url = parseGatewayUrl(baseUrl);
  } catch (err) {
    return Promise.resolve({ reachable: false, error: err?.message ?? String(err) });
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(res);
    };
    const started = Date.now();
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ reachable: true, host, port, latencyMs: Date.now() - started }));
    socket.once("timeout", () => finish({ reachable: false, host, port, error: `timeout after ${timeoutMs}ms` }));
    socket.once("error", (err) =>
      finish({ reachable: false, host, port, error: err?.code || err?.message || "connect_error" }),
    );
  });
}

/** Detects multiple enabled Tianshu/Rivet agent plugins in Magpie's plugins.json. */
export function detectConflictingPlugins({ home = os.homedir(), magpiePluginsFile } = {}) {
  const file = magpiePluginsFile ?? path.join(home, ".config", "magpie", "plugins.json");
  const read = readJsonQuiet(file);
  if (!read.exists) return { file, exists: false, enabledMatches: [], error: null };
  if (read.error) return { file, exists: true, enabledMatches: [], error: read.error };
  const list = Array.isArray(read.data?.plugins) ? read.data.plugins : [];
  const enabledMatches = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || item.off === true) continue;
    const spec = typeof item.spec === "string" ? item.spec.trim() : "";
    if (!spec) continue;
    if (TIANSHU_PLUGIN_RE.test(spec)) {
      enabledMatches.push(spec);
    }
  }
  return { file, exists: true, enabledMatches, error: null };
}

/** Runs all read-only diagnostic checks and returns a secret-free structured report. */
export async function runDoctor(
  p = pathsFor(),
  {
    discoverOpts = {},
    network = true,
    timeoutMs = 2000,
    probeFn = probeTcpEndpoint,
    home = os.homedir(),
    magpiePluginsFile,
  } = {},
) {
  const checks = [];
  // 1. Control file & intent
  const controlRead = readJsonQuiet(p.control);
  const controlSettings = !controlRead.error ? extractControlSettings(controlRead.data) : null;

  const env = discoverOpts.env ?? process.env;
  const describedPolicy = describeChannelPolicy(env, controlSettings);
  const resolvedDiscoverOpts = resolveDiscoverOpts(discoverOpts, controlSettings);
  const { targets, detected } = discoverTargets(resolvedDiscoverOpts);

  const hasEnvTargets = targets.some(
    (t) => t.source === "MAGPIE_TIANSHU_CONFIG" || t.source === "MAGPIE_TIANSHU_HOMES",
  );
  const hasSettingsTargets = targets.some((t) => t.source === "settings.customHomes");
  const customHomesSource = hasEnvTargets ? "env" : hasSettingsTargets ? "settings" : "auto";
  const policy = {
    mode: describedPolicy.mode,
    excludePrefixes: describedPolicy.excludePrefixes,
    sources: {
      ...describedPolicy.sources,
      targets: customHomesSource,
    },
  };

  let want = null;
  if (!controlRead.exists) {
    checks.push({
      id: "control",
      status: "ok",
      summary: "Magpie is currently disconnected (no connection.json yet).",
      hint: "Select a model for Tianshu in Magpie's Agents page or run `magpie tianshu <model>`.",
    });
  } else if (controlRead.symlink) {
    checks.push({
      id: "control",
      status: "fail",
      summary: controlRead.error,
      hint: "Replace ~/.config/magpie-tianshu/connection.json with a regular file.",
    });
  } else if (controlRead.error) {
    checks.push({
      id: "control",
      status: "fail",
      summary: `Control file is invalid JSON: ${controlRead.error}`,
      hint: "Re-select a model in Magpie or run `magpie tianshu default` to rewrite connection.json.",
    });
  } else {
    try {
      want = buildTianshuDesired(controlRead.data, { env: discoverOpts.env });
      if (want) {
        const totalModels = Object.values(want.providersByKey).reduce((n, prov) => n + (prov.models?.length ?? 0), 0);
        checks.push({
          id: "control",
          status: "ok",
          summary: `Connected (${want.channelKeys.length} channel(s), ${totalModels} model(s), default: ${want.defaultModel ?? want.defaultProvider}).`,
        });
      } else {
        checks.push({
          id: "control",
          status: "ok",
          summary: "Magpie connection.json is present in disconnected state.",
        });
      }
    } catch (err) {
      checks.push({
        id: "control",
        status: "fail",
        summary: `Invalid Magpie connection payload: ${err?.message ?? String(err)}`,
        hint: "Run `magpie tianshu <model>` or `magpie tianshu default` to refresh connection.json.",
      });
    }
  }

  // 2. Pending recovery journal
  if (fs.existsSync(p.pending)) {
    checks.push({
      id: "pending_journal",
      status: "warn",
      summary: "Pending crash-recovery journal (state.json.pending) exists.",
      hint: "Run `magpie-tianshu sync` to finish recovery or inspect target files for concurrent edits.",
    });
  } else {
    checks.push({
      id: "pending_journal",
      status: "ok",
      summary: "No interrupted commit journal pending.",
    });
  }

  // 3. Discovered Tianshu targets & drift analysis
  const stateRead = readJsonQuiet(p.state);
  if (stateRead.error) {
    checks.push({
      id: "state_file",
      status: stateRead.symlink ? "fail" : "warn",
      summary: `Bridge state file issue: ${stateRead.error}`,
      hint: stateRead.symlink
        ? "Replace ~/.config/magpie-tianshu/state.json with a regular file."
        : "Back up and remove the corrupt ~/.config/magpie-tianshu/state.json, then run `magpie-tianshu sync` or `magpie-tianshu restore --disconnect`.",
    });
  }
  const trackedTargets = stateRead.data?.targets && typeof stateRead.data.targets === "object" ? stateRead.data.targets : {};
  const targetReports = [];

  if (!detected && targets.length === 0) {
    checks.push({
      id: "targets",
      status: "warn",
      summary: "No Tianshu·Lyra (or v4.1.54+) Desktop or CLI installation detected.",
      hint: "Install Tianshu·Lyra or set custom-homes / MAGPIE_TIANSHU_HOMES / RIVET_HOME for portable directories.",
    });
  } else {
    const sourceTotals = new Map();
    for (const t of targets) sourceTotals.set(t.source, (sourceTotals.get(t.source) ?? 0) + 1);
    const sourceSeen = new Map();

    for (const target of targets) {
      const idx = (sourceSeen.get(target.source) ?? 0) + 1;
      sourceSeen.set(target.source, idx);
      const checkId = (sourceTotals.get(target.source) ?? 0) > 1 ? `target:${target.source}#${idx}` : `target:${target.source}`;
      const diag = diagnoseTarget(target, trackedTargets[target.key] ?? null, want);
      targetReports.push(diag);

      if (diag.symlinkError) {
        checks.push({
          id: checkId,
          status: "fail",
          summary: `${target.configPath}: ${diag.symlinkError}`,
          hint: "Point Tianshu at a real non-symlinked directory.",
        });
      } else if (diag.parseError) {
        checks.push({
          id: checkId,
          status: "fail",
          summary: `${target.configPath}: ${diag.parseError}`,
          hint: "Fix or back up the malformed JSON file before syncing.",
        });
      } else if (!diag.writable) {
        checks.push({
          id: checkId,
          status: "fail",
          summary: `${target.rivetHome} is not writable.`,
          hint: "Check directory permissions or avoid Program Files portable directories.",
        });
      } else if (want && (diag.converged === false || diag.drifts.length > 0)) {
        checks.push({
          id: checkId,
          status: "warn",
          summary: `${target.configPath} has sync drift (${diag.drifts.join(", ") || "not converged"}).`,
          hint: "Run `magpie-tianshu sync` or keep Magpie running to reconcile.",
        });
      } else if (!want && diag.drifts.length > 0) {
        checks.push({
          id: checkId,
          status: "warn",
          summary: `${target.configPath} has orphaned managed channels while disconnected (${diag.drifts.join(", ")}).`,
          hint: "Run `magpie-tianshu restore --disconnect` to clean up orphaned channels.",
        });
      } else {
        checks.push({
          id: checkId,
          status: "ok",
          summary: `${target.configPath} (${want ? "converged" : "ready"}, writable).`,
        });
      }
    }
  }

  // 4. Gateway reachability & private-network policy
  if (want) {
    const needsPrivatePolicy = Boolean(endpointNetworkPolicyFor(want.baseUrl));
    if (!network) {
      checks.push({
        id: "gateway",
        status: "ok",
        summary: `Gateway ${want.baseUrl} (${needsPrivatePolicy ? "private-network policy enabled" : "public endpoint"}; TCP probe skipped).`,
      });
    } else {
      const probe = await probeFn(want.baseUrl, { timeoutMs });
      if (probe.reachable) {
        checks.push({
          id: "gateway",
          status: "ok",
          summary: `Gateway ${want.baseUrl} reachable in ${probe.latencyMs ?? 0}ms (${needsPrivatePolicy ? "private-network policy enabled" : "public"}).`,
        });
      } else {
        checks.push({
          id: "gateway",
          status: "warn",
          summary: `Gateway ${want.baseUrl} is unreachable (${probe.error}).`,
          hint: "Ensure Magpie is running so its local gateway is listening.",
        });
      }
    }
  }

  // 5. Conflicting Tianshu agent plugins in Magpie
  const conflict = detectConflictingPlugins({ home, magpiePluginsFile });
  if (conflict.error) {
    checks.push({
      id: "plugin_conflicts",
      status: "warn",
      summary: `Could not parse ${conflict.file}: ${conflict.error}`,
    });
  } else if (conflict.enabledMatches.length > 1) {
    checks.push({
      id: "plugin_conflicts",
      status: "fail",
      summary: `Multiple enabled Tianshu/Rivet plugins detected: ${conflict.enabledMatches.join(", ")}`,
      hint: "Keep only one Tianshu agent plugin enabled in Magpie (`magpie plugin remove <other>`).",
    });
  } else {
    checks.push({
      id: "plugin_conflicts",
      status: "ok",
      summary:
        conflict.enabledMatches.length === 1
          ? `Single Tianshu plugin active (${conflict.enabledMatches[0]}).`
          : "No conflicting Tianshu plugins detected.",
    });
  }

  const failCount = checks.filter((c) => c.status === "fail").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  return {
    ok: failCount === 0,
    summary: {
      pass: checks.length - failCount - warnCount,
      warn: warnCount,
      fail: failCount,
    },
    policy,
    checks,
    targets: targetReports,
  };
}

/** Renders a concise human-readable terminal report for `magpie-tianshu doctor`. */
export function formatDoctorReport(report) {
  const modeSrc = report.policy.sources?.mode && report.policy.sources.mode !== "default"
    ? ` (${report.policy.sources.mode})`
    : "";
  const excludeSrc =
    report.policy.excludePrefixes.length &&
    report.policy.sources?.excludePrefixes &&
    report.policy.sources.excludePrefixes !== "default"
      ? ` (${report.policy.sources.excludePrefixes})`
      : "";
  const targetSrc =
    report.policy.sources?.targets && report.policy.sources.targets !== "auto"
      ? `, targets=${report.policy.sources.targets}`
      : "";
  const lines = [
    `magpie-tianshu doctor — pass: ${report.summary.pass}, warn: ${report.summary.warn}, fail: ${report.summary.fail}`,
    `policy: mode=${report.policy.mode}${modeSrc}${report.policy.excludePrefixes.length ? `, exclude=${report.policy.excludePrefixes.join(",")}${excludeSrc}` : ""}${targetSrc}`,
  ];
  for (const check of report.checks) {
    const tag = check.status === "ok" ? "[OK]  " : check.status === "warn" ? "[WARN]" : "[FAIL]";
    lines.push(`${tag} ${check.id}: ${check.summary}`);
    if (check.hint && check.status !== "ok") {
      lines.push(`       -> ${check.hint}`);
    }
  }
  return lines.join("\n");
}
