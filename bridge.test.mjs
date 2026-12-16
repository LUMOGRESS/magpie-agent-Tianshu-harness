import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { inspectBridge, pathsFor, restoreBridge, startBridge, syncBridge } from "./bridge.mjs";
import { detectConflictingPlugins, formatDoctorReport, runDoctor } from "./doctor.mjs";
import TianshuBridgePlugin from "./index.mjs";
import * as indexModule from "./index.mjs";
import {
  decodeWindowsOutput,
  defaultRivetHome,
  discoverTargets,
  isProgramFilesPath,
  launcherConfigPath,
  parseWindowsUninstallOutput,
} from "./targets.mjs";
import { connect } from "./tianshu.agent.js";

const gateway = {
  v1: "http://127.0.0.1:4321/v1",
  key: "sk-magpie-secret-v1",
};

async function withTempDir(fn, prefix = "magpie-tianshu-test-") {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/**
 * Simulates Tianshu 4.1.54's `loadConfig()` side effects on disk:
 * 1. `migrateInlineApiKeys`: moves plaintext `apiKey` to encrypted secrets.json
 *    and replaces it with `keyRef: <providerKey>`.
 * 2. Zod defaults: adds `thinking`, `maxTokens`, `unsupported`, and model defaults.
 * 3. `injectProviderKeys`: writes provider's `keys[0]` snapshot into `provider-keys.json`
 *    if absent, or shadows `provider.keys` from existing `provider-keys.json`.
 */
function simulateTianshu4154LoadConfig(rivetHome) {
  const configPath = path.join(rivetHome, "config.json");
  const pkPath = path.join(rivetHome, "provider-keys.json");
  const cfg = readJson(configPath);
  const pk = fs.existsSync(pkPath) ? readJson(pkPath) : { version: 1, providers: {} };
  let cfgChanged = false;
  let pkChanged = false;

  for (const [key, prov] of Object.entries(cfg.provider?.providers ?? {})) {
    if (!prov || typeof prov !== "object") continue;
    if (typeof prov.apiKey === "string" && prov.apiKey && !prov.keyRef) {
      delete prov.apiKey;
      prov.keyRef = key;
      cfgChanged = true;
    }
    if (!prov.thinking) {
      prov.thinking = "enabled";
      cfgChanged = true;
    }
    if (!prov.maxTokens) {
      prov.maxTokens = 64000;
      cfgChanged = true;
    }
    if (!prov.unsupported) {
      prov.unsupported = [];
      cfgChanged = true;
    }

    const models = (prov.models ?? []).map((m) => ({
      ...m,
      contextWindow: m.contextWindow ?? 524288,
      maxTokens: Math.min(m.maxTokens ?? 65536, m.contextWindow ?? 524288),
    }));

    if (prov.keyRef && !pk.providers[key]) {
      pk.providers[key] = [
        {
          id: "default",
          label: "default",
          keyRef: prov.keyRef,
          models,
        },
      ];
      pkChanged = true;
    }
  }

  if (cfgChanged) writeJson(configPath, cfg);
  if (pkChanged) writeJson(pkPath, pk);

  // Return effective contractModels view (identical to Tianshu 4.1.54 contractModels()).
  const effectiveModels = {};
  for (const [key, prov] of Object.entries(cfg.provider?.providers ?? {})) {
    if (!prov || typeof prov !== "object") continue;
    if (Array.isArray(pk.providers[key]) && pk.providers[key].length > 0) {
      effectiveModels[key] = pk.providers[key].flatMap((k) => k.models).map((m) => m.id);
    } else {
      effectiveModels[key] = (prov.models ?? []).map((m) => m.id);
    }
  }
  return { cfg, pk, effectiveModels };
}

test("targets.mjs mirrors Tianshu 4.1.54+ Windows/macOS/Linux resolution rules", () => {
  assert.equal(
    defaultRivetHome({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" }, home: "C:\\Users\\Alice" }),
    "C:\\Users\\Alice\\AppData\\Local\\.rivet",
  );
  assert.equal(
    defaultRivetHome({ platform: "darwin", env: {}, home: "/Users/alice" }),
    "/Users/alice/.rivet",
  );
  assert.equal(
    launcherConfigPath({ platform: "win32", env: { APPDATA: "C:\\Users\\Alice\\AppData\\Roaming" }, home: "C:\\Users\\Alice" }),
    "C:\\Users\\Alice\\AppData\\Roaming\\app.tianshu.desktop\\launcher.json",
  );
  assert.equal(
    launcherConfigPath({ platform: "darwin", env: {}, home: "/Users/alice" }),
    "/Users/alice/Library/Application Support/app.tianshu.desktop/launcher.json",
  );
  assert.equal(
    launcherConfigPath({ platform: "linux", env: { XDG_CONFIG_HOME: "/home/alice/.cfg" }, home: "/home/alice" }),
    "/home/alice/.cfg/app.tianshu.desktop/launcher.json",
  );

  assert.equal(isProgramFilesPath("C:\\Program Files\\Tianshu", {}), true);
  assert.equal(isProgramFilesPath("C:\\Users\\Alice\\AppData\\Local\\Tianshu", {}), false);

  const regOut = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tianshu
    DisplayName    REG_SZ    Tianshu
    DisplayVersion    REG_SZ    4.1.54
    InstallLocation    REG_SZ    "D:\\Apps\\Tianshu"

HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tianshu-Lyra
    DisplayName    REG_SZ    Tianshu-Lyra
    DisplayVersion    REG_SZ    1.0.0
    InstallLocation    REG_SZ    "D:\\Apps\\Tianshu-Lyra"
`;
  assert.deepEqual(parseWindowsUninstallOutput(regOut), ["D:\\Apps\\Tianshu", "D:\\Apps\\Tianshu-Lyra"]);
});

test("discoverTargets finds Windows portable TianshuData + custom registry + launcher.json + platform default without ~/.rivet", () => {
  const existing = new Set([
    "c:\\users\\alice\\appdata\\local\\tianshu\\tianshudata\\.rivet",
    "d:\\tools\\tianshu\\tianshudata\\.rivet",
    "c:\\users\\alice\\appdata\\local\\.rivet",
  ]);
  const res = discoverTargets({
    platform: "win32",
    home: "C:\\Users\\Alice",
    env: {
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      APPDATA: "C:\\Users\\Alice\\AppData\\Roaming",
    },
    exists: (p) => existing.has(p.toLowerCase()),
    readText: (p) => {
      if (p.toLowerCase().endsWith("launcher.json")) {
        return JSON.stringify({ rivetHome: "E:\\RivetStorage\\.rivet" });
      }
      throw new Error("ENOENT");
    },
    queryWindowsInstallDirs: () => ["D:\\Tools\\Tianshu"],
    hasCliBin: () => false,
  });

  assert.equal(res.detected, true);
  assert.deepEqual(
    res.targets.map((t) => [t.source, t.configPath]),
    [
      ["desktop-portable", "C:\\Users\\Alice\\AppData\\Local\\Tianshu\\TianshuData\\.rivet\\config.json"],
      ["desktop-portable", "D:\\Tools\\Tianshu\\TianshuData\\.rivet\\config.json"],
      ["launcher.json", "E:\\RivetStorage\\.rivet\\config.json"],
      ["platform-default", "C:\\Users\\Alice\\AppData\\Local\\.rivet\\config.json"],
    ],
  );
  // Must NEVER target legacy %USERPROFILE%\.rivet on Windows
  assert.equal(
    res.targets.some((t) => t.configPath.toLowerCase() === "c:\\users\\alice\\.rivet\\config.json"),
    false,
  );
});

test("syncBridge does not create files when Tianshu is not installed", () =>
  withTempDir((tmp) => {
  const p = pathsFor({ stateDir: path.join(tmp, "magpie-tianshu") });
  const res = syncBridge(p, {
    platform: "linux",
    home: tmp,
    env: {},
    exists: () => false,
    readText: () => {
      throw new Error("ENOENT");
    },
    hasCliBin: () => false,
  });
  assert.equal(res.state, "not_installed");
  assert.equal(res.detected, false);
  assert.equal(fs.existsSync(p.dir), false, "must not create control dir when Tianshu is absent");
  }),
);

test("full 4.1.54 multi-root lifecycle: connect, Tianshu migration convergence, catalog update, provider-keys sync, and lossless restore", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "magpie-tianshu");
  const desktopHome = path.join(tmp, "Tianshu", "TianshuData", ".rivet");
  const cliHome = path.join(tmp, "LocalAppData", ".rivet");

  // Seed Desktop 4.1.54 with realistic user config: manual "magpie", "custom-api",
  // null preset tombstones, MCP servers, and an existing provider-keys.json.
  const initialDesktopCfg = {
    provider: {
      default: "magpie",
      providers: {
        "custom-api": {
          name: "custom-api",
          keyRef: "custom-api",
          baseUrl: "https://api.example.com/v1",
          protocol: "openai",
          models: [{ id: "custom-chat", contextWindow: 1000000, maxTokens: 256000 }],
          userSaved: true,
        },
        magpie: {
          name: "magpie",
          keyRef: "magpie",
          baseUrl: "http://127.0.0.1:4321/v1",
          endpointNetworkPolicy: { origin: "http://127.0.0.1:4321", allowPrivateNetwork: true },
          protocol: "openai",
          models: [{ id: "old/manual-model", contextWindow: 128000, maxTokens: 32000 }],
          userSaved: true,
        },
        "preset-a": null,
        "preset-b": null,
      },
    },
    agent: { mode: "code", maxTurns: 200 },
    mcp: { enabled: true, servers: { github: { command: "gh-mcp" } } },
  };
  const initialDesktopPk = {
    version: 1,
    providers: {
      "custom-api": [{ id: "default", label: "default", keyRef: "custom-api", models: [{ id: "custom-chat" }] }],
      magpie: [{ id: "default", label: "default", keyRef: "magpie", models: [{ id: "old/manual-model" }] }],
    },
  };
  writeJson(path.join(desktopHome, "config.json"), initialDesktopCfg);
  writeJson(path.join(desktopHome, "provider-keys.json"), initialDesktopPk);
  fs.mkdirSync(cliHome, { recursive: true });

  const p = pathsFor({ stateDir });
  const discoverOpts = {
    env: { MAGPIE_TIANSHU_HOMES: [desktopHome, cliHome].join(path.delimiter) },
  };

  // Step 1: Magpie writes connection.json with two subscriptions + routing group.
  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/model-pro", context: 1000000, output: 65536, images: true },
      models: [
        { id: "auto/default", context: 1048576, output: 65536, efforts: ["low", "high"] },
        { id: "provider-a/model-pro", context: 1000000, output: 65536, images: true, efforts: ["low", "high"] },
        { id: "provider-b/model-fast", context: 200000, output: 65536 },
      ],
    }),
    model: "provider-a/model-pro",
  });

  const first = syncBridge(p, discoverOpts);
  assert.equal(first.state, "connected");
  assert.equal(first.targets.length, 2);
  assert.deepEqual(first.channels, ["auto-magpie", "provider-a-magpie", "provider-b-magpie"]);

  const dCfg1 = readJson(path.join(desktopHome, "config.json"));
  assert.equal(dCfg1.provider.default, "provider-a-magpie");
  assert.equal(dCfg1.agent.defaultModel, "provider-a-magpie:provider-a/model-pro");
  assert.equal(dCfg1.provider.providers["provider-a-magpie"].name, "provider-a-magpie");
  assert.deepEqual(dCfg1.provider.providers["provider-a-magpie"].endpointNetworkPolicy, {
    origin: "http://127.0.0.1:4321",
    allowPrivateNetwork: true,
  });
  // Preserves user's manual providers, null tombstones, and MCP!
  assert.equal(dCfg1.provider.providers.magpie.models[0].id, "old/manual-model");
  assert.equal(dCfg1.provider.providers["preset-a"], null);
  assert.equal(dCfg1.provider.providers["preset-b"], null);
  assert.deepEqual(dCfg1.mcp, initialDesktopCfg.mcp);

  // CLI root synced simultaneously!
  const cCfg1 = readJson(path.join(cliHome, "config.json"));
  assert.equal(cCfg1.provider.default, "provider-a-magpie");
  assert.equal(cCfg1.agent.defaultModel, "provider-a-magpie:provider-a/model-pro");

  // Step 2: Tianshu 4.1.54 boots and migrates apiKey -> keyRef and writes provider-keys.json.
  const loaded1 = simulateTianshu4154LoadConfig(desktopHome);
  assert.equal(loaded1.cfg.provider.providers["provider-a-magpie"].apiKey, undefined);
  assert.equal(loaded1.cfg.provider.providers["provider-a-magpie"].keyRef, "provider-a-magpie");
  assert.deepEqual(loaded1.effectiveModels["provider-a-magpie"], ["provider-a/model-pro"]);

  // Step 3: Next bridge sync MUST converge with zero rewrite (no infinite loop!).
  const cfgBeforeConverge = fs.readFileSync(path.join(desktopHome, "config.json"), "utf8");
  const pkBeforeConverge = fs.readFileSync(path.join(desktopHome, "provider-keys.json"), "utf8");
  const converged = syncBridge(p, discoverOpts);
  assert.equal(converged.targets[0].status, "up_to_date");
  assert.equal(fs.readFileSync(path.join(desktopHome, "config.json"), "utf8"), cfgBeforeConverge);
  assert.equal(fs.readFileSync(path.join(desktopHome, "provider-keys.json"), "utf8"), pkBeforeConverge);

  // Step 4: Magpie catalog updates (adds a new provider-a model, drops provider-b, rotates key).
  writeJson(p.control, {
    ...connect({
      gateway: { ...gateway, key: "sk-magpie-secret-v2" },
      model: { id: "provider-a/model-next", context: 1000000, output: 128000 },
      models: [
        { id: "auto/default", context: 1048576, output: 65536, efforts: ["low", "high"] },
        { id: "provider-a/model-pro", context: 1000000, output: 65536, images: true, efforts: ["low", "high"] },
        { id: "provider-a/model-next", context: 1000000, output: 128000 },
      ],
    }),
    model: "provider-a/model-next",
  });

  const updated = syncBridge(p, discoverOpts);
  assert.equal(updated.state, "connected");
  assert.equal(updated.targets[0].status, "synced");

  const dCfg2 = readJson(path.join(desktopHome, "config.json"));
  const dPk2 = readJson(path.join(desktopHome, "provider-keys.json"));
  // provider-b-magpie removed from BOTH config.json and provider-keys.json!
  assert.equal("provider-b-magpie" in dCfg2.provider.providers, false);
  assert.equal("provider-b-magpie" in dPk2.providers, false);
  // provider-a-magpie cleared from provider-keys.json and given fresh inline apiKey without stale keyRef!
  assert.equal("provider-a-magpie" in dPk2.providers, false);
  assert.equal(dCfg2.provider.providers["provider-a-magpie"].apiKey, "sk-magpie-secret-v2");
  assert.equal("keyRef" in dCfg2.provider.providers["provider-a-magpie"], false);
  // User's own providers in provider-keys.json stay completely untouched!
  assert.deepEqual(dPk2.providers["custom-api"], initialDesktopPk.providers["custom-api"]);
  assert.deepEqual(dPk2.providers.magpie, initialDesktopPk.providers.magpie);

  // Tianshu 4.1.54 reloads -> IMMEDIATELY sees the new model (not shadowed by old provider-keys.json)!
  const loaded2 = simulateTianshu4154LoadConfig(desktopHome);
  assert.deepEqual(loaded2.effectiveModels["provider-a-magpie"], [
    "provider-a/model-pro",
    "provider-a/model-next",
  ]);

  // Step 5: If provider-keys.json gets stale for a managed channel, bridge detects & repairs it!
  const poisonedPk = readJson(path.join(desktopHome, "provider-keys.json"));
  poisonedPk.providers["provider-a-magpie"][0].models = [{ id: "provider-a/stale-removed-model" }];
  writeJson(path.join(desktopHome, "provider-keys.json"), poisonedPk);
  const repaired = syncBridge(p, discoverOpts);
  assert.equal(repaired.targets[0].status, "synced");
  assert.equal("provider-a-magpie" in readJson(path.join(desktopHome, "provider-keys.json")).providers, false);

  // Step 6: Status file NEVER leaks gateway keys.
  const statusText = fs.readFileSync(p.status, "utf8");
  assert.equal(statusText.includes("sk-magpie-secret"), false, "status.json must never contain gatewayKey");

  // Step 7: Disconnect (Magpie clears connection.json) -> lossless restore across all roots!
  writeJson(p.control, {});
  const disconnected = syncBridge(p, discoverOpts);
  assert.equal(disconnected.state, "disconnected");

  const restoredDesktopCfg = readJson(path.join(desktopHome, "config.json"));
  const restoredDesktopPk = readJson(path.join(desktopHome, "provider-keys.json"));
  assert.equal(restoredDesktopCfg.provider.default, "magpie");
  assert.equal("defaultModel" in restoredDesktopCfg.agent, false, "originally absent agent.defaultModel must be removed");
  assert.equal("auto-magpie" in restoredDesktopCfg.provider.providers, false);
  assert.equal("provider-a-magpie" in restoredDesktopCfg.provider.providers, false);
  assert.equal("auto-magpie" in restoredDesktopPk.providers, false);
  assert.equal("provider-a-magpie" in restoredDesktopPk.providers, false);
  assert.equal(restoredDesktopCfg.provider.providers["preset-a"], null);
  assert.equal(restoredDesktopCfg.provider.providers["preset-b"], null);
  assert.deepEqual(restoredDesktopCfg.mcp, initialDesktopCfg.mcp);
  assert.equal(fs.existsSync(p.state), false, "state.json should be removed once fully disconnected");
  }),
);

test("catalog-only refresh respects user's manual model switch inside Tianshu, and disconnect respects it too", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "magpie-tianshu");
  const rivetHome = path.join(tmp, "rivet");
  writeJson(path.join(rivetHome, "config.json"), {
    provider: {
      default: "custom-api",
      providers: {
        "custom-api": {
          name: "custom-api",
          baseUrl: "https://api.example.com/v1",
          protocol: "openai",
          models: [{ id: "custom-chat" }],
          userSaved: true,
        },
      },
    },
    agent: { defaultModel: "custom-api:custom-chat" },
  });

  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  // Connect with provider-a/m1 selected
  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/m1" },
      models: [{ id: "provider-a/m1" }],
    }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);

  // User manually switches back to custom-api inside Tianshu while keeping Magpie channels around
  const edited = readJson(path.join(rivetHome, "config.json"));
  edited.provider.default = "custom-api";
  edited.agent.defaultModel = "custom-api:custom-chat";
  writeJson(path.join(rivetHome, "config.json"), edited);

  // Magpie background catalog refresh adds provider-a/m2 (same selected model provider-a/m1)
  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/m1" },
      models: [{ id: "provider-a/m1" }, { id: "provider-a/m2" }],
    }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);

  const afterRefresh = readJson(path.join(rivetHome, "config.json"));
  assert.equal(afterRefresh.provider.default, "custom-api");
  assert.equal(afterRefresh.agent.defaultModel, "custom-api:custom-chat");
  assert.deepEqual(
    afterRefresh.provider.providers["provider-a-magpie"].models.map((m) => m.id),
    ["provider-a/m1", "provider-a/m2"],
  );

  // Manual restoreBridge cleans managed channels while leaving custom-api intact
  const res = restoreBridge(p, discoverOpts);
  assert.equal(res.state, "disconnected");
  const afterRestore = readJson(path.join(rivetHome, "config.json"));
  assert.equal("provider-a-magpie" in afterRestore.provider.providers, false);
  assert.equal(afterRestore.provider.default, "custom-api");
  assert.equal(afterRestore.agent.defaultModel, "custom-api:custom-chat");
  }),
);

test("inspectBridge is read-only and reports discovered targets accurately", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "magpie-tianshu");
  const rivetHome = path.join(tmp, "rivet");
  writeJson(path.join(rivetHome, "config.json"), { provider: { default: "custom-api", providers: {} } });
  const p = pathsFor({ stateDir });
  const info = inspectBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } });
  assert.equal(info.detected, true);
  assert.equal(info.controlConnected, false);
  assert.equal(info.targets.length, 1);
  assert.equal(info.targets[0].configExists, true);
  assert.equal(fs.existsSync(stateDir), false, "inspectBridge must not create state files");
  }),
);

test("index.mjs exports only the default plugin function (no stray exports for Magpie host)", () => {
  assert.deepEqual(Object.keys(indexModule), ["default"]);
  assert.equal(typeof TianshuBridgePlugin, "function");
});

test("pending journal recovers cleanly after an interrupted commit", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  const configPath = path.join(rivetHome, "config.json");
  const before = JSON.stringify({ provider: { default: "custom-api", providers: {} } }, null, 2) + "\n";
  const after = JSON.stringify({ provider: { default: "auto-magpie", providers: {} } }, null, 2) + "\n";
  fs.mkdirSync(rivetHome, { recursive: true });
  fs.writeFileSync(configPath, before, "utf8");

  const p = pathsFor({ stateDir });
  writeJson(p.pending, {
    version: 1,
    changes: [{ file: configPath, before, after }],
    nextState: null,
  });

  const res = syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } });
  assert.equal(res.state, "disconnected");
  assert.equal(fs.readFileSync(configPath, "utf8"), after);
  assert.equal(fs.existsSync(p.pending), false, "pending journal must be removed after recovery");
  }),
);

test("reclaims stale dead-PID lock and reclaim guard without deadlocking", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  writeJson(p.lock, { pid: 999999, token: "dead-lock" });
  writeJson(`${p.lock}.reclaim`, { pid: 999999, token: "dead-guard" });
  const res = syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } });
  assert.equal(res.state, "disconnected");
  assert.equal(fs.existsSync(p.lock), false);
  assert.equal(fs.existsSync(`${p.lock}.reclaim`), false);
  }),
);

test("refuses symlinked/junction target directories cleanly", () =>
  withTempDir((tmp) => {
  const realDir = path.join(tmp, "real-rivet");
  const linkDir = path.join(tmp, "link-rivet");
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : "dir");
  const p = pathsFor({ stateDir });
  writeJson(p.control, {
    ...connect({ gateway, model: { id: "auto/m1" }, models: [{ id: "auto/m1" }] }),
    model: "auto/m1",
  });
  const res = syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: linkDir } });
  assert.equal(res.state, "partial_error");
  assert.equal(res.targets[0].status, "error");
  assert.match(res.targets[0].error, /symlink/i);
  }),
);

test("fails fast with LOCKED when current PID holds bridge.lock", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  writeJson(p.lock, { pid: process.pid, token: "self-held" });
  const started = Date.now();
  assert.throws(
    () => syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } }),
    (err) => err?.code === "LOCKED",
  );
  assert.ok(Date.now() - started < 200, "same-PID lock should fail fast without sleeping");
  assert.equal(fs.existsSync(`${p.lock}.reclaim`), false, "live lock contention must not leave .reclaim");
  }),
);

test("waits briefly and succeeds when another live process releases bridge.lock", () =>
  withTempDir(async (tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const fs=require('node:fs'); const f=process.argv[1]; fs.writeFileSync(f, JSON.stringify({pid:process.pid,token:'peer'})); setTimeout(()=>{ try{fs.unlinkSync(f);}catch{} }, 120);",
      p.lock,
    ],
    { stdio: "ignore" },
  );
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(p.lock) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(fs.existsSync(p.lock), true, "child process should create bridge.lock");
  const res = syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } });
  assert.equal(res.state, "disconnected");
  await new Promise((resolve) => child.once("exit", resolve));
  }),
);

test("targets.mjs strips Windows env quotes before truthiness checks and decodes GBK Chinese registry output", () => {
  const quotedHomes = discoverTargets({
    platform: "win32",
    home: "C:\\Users\\Alice",
    env: { MAGPIE_TIANSHU_HOMES: '"C:\\My Apps\\RivetA";"D:\\My Apps\\RivetB"' },
    exists: () => false,
    hasCliBin: () => false,
  });
  assert.deepEqual(
    quotedHomes.targets.map((t) => t.configPath),
    ["C:\\My Apps\\RivetA\\config.json", "D:\\My Apps\\RivetB\\config.json"],
  );

  // Empty quoted override must NOT hijack exclusive override branch; empty RIVET_CONFIG_PATH falls through to RIVET_HOME.
  const emptyQuoted = discoverTargets({
    platform: "win32",
    home: "C:\\Users\\Alice",
    env: {
      MAGPIE_TIANSHU_CONFIG: '""',
      RIVET_CONFIG_PATH: '""',
      RIVET_HOME: '"D:\\Custom Rivet"',
    },
    exists: () => false,
    queryWindowsInstallDirs: () => [],
    hasCliBin: () => false,
  });
  assert.deepEqual(
    emptyQuoted.targets.map((t) => [t.source, t.configPath]),
    [["RIVET_HOME", "D:\\Custom Rivet\\config.json"]],
  );

  // GB18030/CP936 bytes for "天枢" (0xCC 0xEC 0xCA 0xE0) decode cleanly without replacement chars.
  const gbkReg = Buffer.concat([
    Buffer.from("HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Tianshu\r\n    DisplayName    REG_SZ    ", "ascii"),
    Buffer.from([0xcc, 0xec, 0xca, 0xe0]),
    Buffer.from("\r\n    InstallLocation    REG_SZ    D:\\Tools\\Tianshu\r\n", "ascii"),
  ]);
  const decoded = decodeWindowsOutput(gbkReg);
  assert.match(decoded, /天枢/);
  assert.deepEqual(parseWindowsUninstallOutput(decoded), ["D:\\Tools\\Tianshu"]);
});

test("reaps orphaned *-magpie channels when state.json is missing and never resurrects them on disconnect", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  writeJson(path.join(rivetHome, "config.json"), {
    provider: {
      default: "stale-sub-magpie",
      providers: {
        "custom-api": {
          name: "custom-api",
          baseUrl: "https://api.example.com/v1",
          protocol: "openai",
          models: [{ id: "custom-chat" }],
          userSaved: true,
        },
        "stale-sub-magpie": {
          name: "stale-sub-magpie",
          baseUrl: "http://127.0.0.1:4321/v1",
          protocol: "openai",
          keyRef: "stale-sub-magpie",
          models: [{ id: "stale-sub/old" }],
          userSaved: true,
        },
        "provider-a-magpie": {
          name: "provider-a-magpie",
          baseUrl: "http://127.0.0.1:4321/v1",
          protocol: "openai",
          keyRef: "provider-a-magpie",
          models: [{ id: "provider-a/old" }],
          userSaved: true,
        },
      },
    },
    agent: { defaultModel: "stale-sub-magpie:stale-sub/old" },
  });
  writeJson(path.join(rivetHome, "provider-keys.json"), {
    version: 1,
    providers: {
      "stale-sub-magpie": [{ id: "default", keyRef: "stale-sub-magpie", models: [{ id: "stale-sub/old" }] }],
      "provider-a-magpie": [{ id: "default", keyRef: "provider-a-magpie", models: [{ id: "provider-a/old" }] }],
    },
  });

  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };
  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/fresh" },
      models: [{ id: "provider-a/fresh" }],
    }),
    model: "provider-a/fresh",
  });

  syncBridge(p, discoverOpts);
  const cfgOn = readJson(path.join(rivetHome, "config.json"));
  const pkOn = readJson(path.join(rivetHome, "provider-keys.json"));
  assert.equal("stale-sub-magpie" in cfgOn.provider.providers, false, "orphaned channel must be reaped");
  assert.equal("stale-sub-magpie" in pkOn.providers, false, "orphaned provider-keys entry must be reaped");
  assert.equal(cfgOn.provider.default, "provider-a-magpie");
  assert.equal(cfgOn.agent.defaultModel, "provider-a-magpie:provider-a/fresh");

  // Disconnect: orphaned managed channels & managed defaults must NOT be resurrected!
  writeJson(p.control, {});
  syncBridge(p, discoverOpts);
  const cfgOff = readJson(path.join(rivetHome, "config.json"));
  const pkOff = readJson(path.join(rivetHome, "provider-keys.json"));
  assert.equal("provider-a-magpie" in cfgOff.provider.providers, false);
  assert.equal("stale-sub-magpie" in cfgOff.provider.providers, false);
  assert.equal("provider-a-magpie" in pkOff.providers, false);
  assert.equal("default" in cfgOff.provider, false);
  assert.equal("defaultModel" in (cfgOff.agent ?? {}), false);
  assert.equal("custom-api" in cfgOff.provider.providers, true);
  }),
);

test("self-heals empty or disabled provider-keys entries, userSaved drift, and cleared defaults", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/m1" },
      models: [{ id: "provider-a/m1" }],
    }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);
  simulateTianshu4154LoadConfig(rivetHome);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "up_to_date");

  // 1. Empty provider-keys array []
  const pk1 = readJson(path.join(rivetHome, "provider-keys.json"));
  pk1.providers["provider-a-magpie"] = [];
  writeJson(path.join(rivetHome, "provider-keys.json"), pk1);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "synced");
  assert.equal("provider-a-magpie" in readJson(path.join(rivetHome, "provider-keys.json")).providers, false);

  // 2. Disabled provider-keys entry (enabled: false)
  simulateTianshu4154LoadConfig(rivetHome);
  const pk2 = readJson(path.join(rivetHome, "provider-keys.json"));
  pk2.providers["provider-a-magpie"][0].enabled = false;
  writeJson(path.join(rivetHome, "provider-keys.json"), pk2);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "synced");

  // 3. userSaved flipped to false
  simulateTianshu4154LoadConfig(rivetHome);
  const cfg3 = readJson(path.join(rivetHome, "config.json"));
  cfg3.provider.providers["provider-a-magpie"].userSaved = false;
  writeJson(path.join(rivetHome, "config.json"), cfg3);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "synced");
  assert.equal(readJson(path.join(rivetHome, "config.json")).provider.providers["provider-a-magpie"].userSaved, true);

  // 4. Cleared provider.default and agent.defaultModel
  simulateTianshu4154LoadConfig(rivetHome);
  const cfg4 = readJson(path.join(rivetHome, "config.json"));
  cfg4.provider.default = "";
  cfg4.agent.defaultModel = "";
  writeJson(path.join(rivetHome, "config.json"), cfg4);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "synced");
  const healed = readJson(path.join(rivetHome, "config.json"));
  assert.equal(healed.provider.default, "provider-a-magpie");
  assert.equal(healed.agent.defaultModel, "provider-a-magpie:provider-a/m1");
  }),
);

test("restoreBridge reports controlStillConnected and disconnect option clears active connection.json", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  writeJson(p.control, {
    ...connect({ gateway, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);

  // Default restore leaves connection.json untouched and flags controlStillConnected.
  const r1 = restoreBridge(p, discoverOpts);
  assert.equal(r1.state, "disconnected");
  assert.equal(r1.controlStillConnected, true);
  assert.equal(readJson(p.control).model, "provider-a/m1");

  // Calling restore({ disconnect: true }) even when state.json is already gone still clears connection.json.
  const r2 = restoreBridge(p, discoverOpts, { disconnect: true });
  assert.equal(r2.state, "disconnected");
  assert.equal(r2.controlDisconnected, true);
  assert.equal(r2.controlStillConnected, false);
  assert.deepEqual(readJson(p.control), {});

  // Subsequent syncBridge stays disconnected (no re-injection).
  const post = syncBridge(p, discoverOpts);
  assert.equal(post.state, "disconnected");
  }),
);

test("startBridge tolerates 2 transient LOCKED ticks before calling onError and recovers when released", () =>
  withTempDir(async (tmp) => {
    let stop = null;
    try {
    const stateDir = path.join(tmp, "state");
    const rivetHome = path.join(tmp, "rivet");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(rivetHome, { recursive: true });
    const p = pathsFor({ stateDir });
    writeJson(p.lock, { pid: process.pid, token: "held-for-test" });

    const errors = [];
    stop = startBridge(p, {
      interval: 45,
      discoverOpts: { env: { MAGPIE_TIANSHU_HOMES: rivetHome } },
      onError: (err) => errors.push(err?.code),
    });
    // Tick 1 happened synchronously inside startBridge -> suppressed (< 3).
    assert.deepEqual(errors, []);

    // Wait for >= 3 ticks to fire -> onError should be called once with LOCKED.
    const deadline = Date.now() + 1000;
    while (errors.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(errors, ["LOCKED"]);

    // Release lock -> bridge should converge cleanly without further errors.
    fs.unlinkSync(p.lock);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fs.existsSync(p.status), true);
    assert.deepEqual(errors, ["LOCKED"]);
    } finally {
      stop?.();
    }
  }),
);

test("bridge switches cleanly between split and single channel modes via MAGPIE_TIANSHU_CHANNEL_MODE", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });

  writeJson(p.control, {
    ...connect({
      gateway,
      model: { id: "provider-a/m1" },
      models: [{ id: "provider-a/m1" }, { id: "provider-b/m2" }],
    }),
    model: "provider-a/m1",
  });

  // Sync in default split mode -> two channels
  const splitRes = syncBridge(p, { env: { MAGPIE_TIANSHU_HOMES: rivetHome } });
  assert.deepEqual(splitRes.channels, ["provider-a-magpie", "provider-b-magpie"]);

  // Switch to single mode -> consolidates into auto-magpie and reaps split channels cleanly!
  const singleRes = syncBridge(p, {
    env: { MAGPIE_TIANSHU_HOMES: rivetHome, MAGPIE_TIANSHU_CHANNEL_MODE: "single" },
  });
  assert.deepEqual(singleRes.channels, ["auto-magpie"]);
  const cfg = readJson(path.join(rivetHome, "config.json"));
  assert.equal("provider-a-magpie" in cfg.provider.providers, false);
  assert.equal("provider-b-magpie" in cfg.provider.providers, false);
  assert.equal(cfg.provider.default, "auto-magpie");
  assert.equal(cfg.agent.defaultModel, "auto-magpie:provider-a/m1");
  assert.deepEqual(
    cfg.provider.providers["auto-magpie"].models.map((m) => m.id),
    ["provider-a/m1", "provider-b/m2"],
  );
  }),
);

test("runDoctor diagnoses healthy targets, drift, conflicting plugins, and never leaks gateway keys", () =>
  withTempDir(async (tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  const pluginsFile = path.join(tmp, "magpie-plugins.json");
  fs.mkdirSync(rivetHome, { recursive: true });
  writeJson(pluginsFile, {
    plugins: [
      { spec: "magpie-agent-tianshu-harness@latest" },
      { spec: "magpie-agent-tianshu@4.1.5", off: true },
    ],
  });

  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };
  writeJson(p.control, {
    ...connect({ gateway, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);
  simulateTianshu4154LoadConfig(rivetHome);

  // 1. Healthy state
  const healthy = await runDoctor(p, {
    discoverOpts,
    magpiePluginsFile: pluginsFile,
    probeFn: async () => ({ reachable: true, host: "127.0.0.1", port: 4321, latencyMs: 3 }),
  });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.summary.fail, 0);
  assert.equal(healthy.summary.warn, 0);
  const rendered = formatDoctorReport(healthy);
  assert.match(rendered, /\[OK\]/);
  assert.equal(JSON.stringify(healthy).includes("sk-magpie-secret"), false, "doctor JSON must never leak secrets");
  assert.equal(rendered.includes("sk-magpie-secret"), false, "doctor text must never leak secrets");

  // 2. Drift in provider-keys.json + conflicting enabled plugin
  const pk = readJson(path.join(rivetHome, "provider-keys.json"));
  pk.providers["provider-a-magpie"] = [];
  writeJson(path.join(rivetHome, "provider-keys.json"), pk);
  writeJson(pluginsFile, {
    plugins: [
      { spec: "magpie-agent-tianshu-harness@latest" },
      { spec: "magpie-agent-tianshu@4.1.5" },
    ],
  });

  const conflict = detectConflictingPlugins({ magpiePluginsFile: pluginsFile });
  assert.equal(conflict.enabledMatches.length, 2);

  const unhealthy = await runDoctor(p, {
    discoverOpts,
    magpiePluginsFile: pluginsFile,
    network: false,
  });
  assert.equal(unhealthy.ok, false);
  assert.equal(unhealthy.summary.fail, 1);
  assert.equal(unhealthy.summary.warn, 1);
  assert.ok(unhealthy.targets[0].drifts.includes("empty_provider_keys:provider-a-magpie"));
  assert.equal(
    unhealthy.checks.find((c) => c.id === "plugin_conflicts")?.status,
    "fail",
  );
  }),
);

test("reaps externally injected orphaned *-magpie channel even when state.json already exists (no rewrite loop)", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  writeJson(p.control, {
    ...connect({ gateway, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
    model: "provider-a/m1",
  });
  syncBridge(p, discoverOpts);
  simulateTianshu4154LoadConfig(rivetHome);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "up_to_date");

  // Inject an untracked orphaned *-magpie channel while state.json already exists.
  const cfg = readJson(path.join(rivetHome, "config.json"));
  cfg.provider.providers["rogue-sub-magpie"] = {
    name: "rogue-sub-magpie",
    baseUrl: "http://127.0.0.1:4321/v1",
    protocol: "openai",
    models: [{ id: "rogue-sub/old" }],
    userSaved: true,
  };
  writeJson(path.join(rivetHome, "config.json"), cfg);
  const pk = readJson(path.join(rivetHome, "provider-keys.json"));
  pk.providers["rogue-sub-magpie"] = [{ id: "default", keyRef: "rogue-sub-magpie", models: [{ id: "rogue-sub/old" }] }];
  writeJson(path.join(rivetHome, "provider-keys.json"), pk);

  const healed = syncBridge(p, discoverOpts);
  assert.equal(healed.targets[0].status, "synced");
  assert.equal("rogue-sub-magpie" in readJson(path.join(rivetHome, "config.json")).provider.providers, false);
  assert.equal("rogue-sub-magpie" in readJson(path.join(rivetHome, "provider-keys.json")).providers, false);

  // Must converge on the very next pass (zero rewrite loop).
  simulateTianshu4154LoadConfig(rivetHome);
  assert.equal(syncBridge(p, discoverOpts).targets[0].status, "up_to_date");
  }),
);

test("restoreBridge({ disconnect: true }) clears corrupt/incomplete connection.json even without state.json", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(rivetHome, { recursive: true });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  // Half-written / corrupt connection.json with no state.json present.
  fs.writeFileSync(p.control, '{"baseURL": "http://127.0.0.1:4321/v1"', "utf8");
  const res = restoreBridge(p, discoverOpts, { disconnect: true });
  assert.equal(res.state, "disconnected");
  assert.equal(res.controlDisconnected, true);
  assert.equal(res.controlStillConnected, false);
  assert.deepEqual(readJson(p.control), {});
  }),
);

test("detectConflictingPlugins catches Windows local paths, spaces, TianshuHarness, and CJK names without false positives", () =>
  withTempDir((tmp) => {
  const pluginsFile = path.join(tmp, "plugins.json");
  writeJson(pluginsFile, {
    plugins: [
      { spec: "magpie-agent-tianshu-harness@latest" },
      { spec: "C:\\dev\\天枢插件\\tianshu - magpie" },
      { spec: "C:\\plugins\\TianshuHarness" },
      { spec: "C:\\plugins\\TianshuPlugin" },
      { spec: "my-drivetime-plugin@1.0.0" },
      { spec: "@magpie-community/agent-opencodereview@latest" },
    ],
  });
  const res = detectConflictingPlugins({ magpiePluginsFile: pluginsFile });
  assert.deepEqual(res.enabledMatches, [
    "magpie-agent-tianshu-harness@latest",
    "C:\\dev\\天枢插件\\tianshu - magpie",
    "C:\\plugins\\TianshuHarness",
    "C:\\plugins\\TianshuPlugin",
  ]);
  }),
);

test("cli.mjs rejects unknown flags with non-zero exit code", () => {
  const repoDir = path.dirname(fileURLToPath(import.meta.url));
  assert.throws(
    () =>
      execFileSync(process.execPath, ["cli.mjs", "restore", "--disconect"], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    (err) => err.status === 1 && /Unknown option\(s\) for restore: --disconect/.test(err.stderr),
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, ["cli.mjs", "doctor", "--no-net"], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    (err) => err.status === 1 && /Unknown option\(s\) for doctor: --no-net/.test(err.stderr),
  );
});

test("empty catalog with pre-existing empty agent.defaultModel converges without rewrite loop", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  writeJson(path.join(rivetHome, "config.json"), {
    provider: { default: "custom-api", providers: {} },
    agent: { defaultModel: "" },
  });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };
  writeJson(p.control, connect({ gateway, models: [] }));

  syncBridge(p, discoverOpts);
  const cfg1 = readJson(path.join(rivetHome, "config.json"));
  assert.equal("defaultModel" in cfg1.agent, false, "broken empty defaultModel should be deleted, not restored");

  simulateTianshu4154LoadConfig(rivetHome);
  const second = syncBridge(p, discoverOpts);
  assert.equal(second.targets[0].status, "up_to_date", "must converge with zero rewrite loop");
  }),
);

test("restoreBridge reaps orphaned *-magpie channels across discovered targets even without state.json", () =>
  withTempDir((tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  writeJson(path.join(rivetHome, "config.json"), {
    provider: {
      default: "orphan-magpie",
      providers: {
        "custom-api": { name: "custom-api", baseUrl: "https://api.example.com/v1", protocol: "openai", models: [] },
        "orphan-magpie": { name: "orphan-magpie", baseUrl: "http://127.0.0.1:4321/v1", protocol: "openai", models: [] },
      },
    },
    agent: { defaultModel: "orphan-magpie:orphan/m1" },
  });
  writeJson(path.join(rivetHome, "provider-keys.json"), {
    version: 1,
    providers: {
      "orphan-magpie": [{ id: "default", keyRef: "orphan-magpie", models: [{ id: "orphan/m1" }] }],
    },
  });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };
  const res = restoreBridge(p, discoverOpts, { disconnect: true });
  assert.equal(res.state, "disconnected");
  assert.equal(res.restored.length, 1);
  assert.deepEqual(res.restored[0].reaped, ["orphan-magpie"]);

  const cfgAfter = readJson(path.join(rivetHome, "config.json"));
  const pkAfter = readJson(path.join(rivetHome, "provider-keys.json"));
  assert.equal("orphan-magpie" in cfgAfter.provider.providers, false);
  assert.equal("orphan-magpie" in pkAfter.providers, false);
  assert.equal("default" in cfgAfter.provider, false);
  assert.equal("defaultModel" in cfgAfter.agent, false);
  assert.equal("custom-api" in cfgAfter.provider.providers, true);
  }),
);

test("runDoctor flags corrupt state.json, disconnected orphaned channels, and disambiguates multi-home target IDs", () =>
  withTempDir(async (tmp) => {
  const stateDir = path.join(tmp, "state");
  const homeA = path.join(tmp, "rivetA");
  const homeB = path.join(tmp, "rivetB");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  const p = pathsFor({ stateDir });
  fs.writeFileSync(p.state, "{not-valid-json", "utf8");
  writeJson(path.join(homeA, "config.json"), {
    provider: {
      providers: {
        "orphan-magpie": { name: "orphan-magpie", baseUrl: "http://127.0.0.1:4321/v1", protocol: "openai", models: [] },
      },
    },
  });
  const report = await runDoctor(p, {
    discoverOpts: { env: { MAGPIE_TIANSHU_HOMES: [homeA, homeB].join(path.delimiter) } },
    network: false,
    magpiePluginsFile: path.join(tmp, "absent-plugins.json"),
  });
  assert.equal(report.checks.some((c) => c.id === "state_file" && c.status === "warn"), true);
  assert.equal(report.checks.some((c) => c.id === "target:MAGPIE_TIANSHU_HOMES#1" && c.status === "warn"), true);
  assert.equal(report.checks.some((c) => c.id === "target:MAGPIE_TIANSHU_HOMES#2" && c.status === "ok"), true);
  assert.ok(report.targets[0].drifts.includes("orphaned_channel:orphan-magpie"));
  }),
);

test("restoreBridge clears dangling managed default/defaultModel even when provider map entry was already removed, and doctor rejects non-object state.json", () =>
  withTempDir(async (tmp) => {
  const stateDir = path.join(tmp, "state");
  const rivetHome = path.join(tmp, "rivet");
  fs.mkdirSync(stateDir, { recursive: true });
  writeJson(path.join(rivetHome, "config.json"), {
    provider: { default: "gone-magpie", providers: {} },
    agent: { defaultModel: "gone-magpie:gone/m1" },
  });
  const p = pathsFor({ stateDir });
  const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

  // Non-object JSON array in state.json should trigger doctor state_file warning with backup/remove hint.
  fs.writeFileSync(p.state, "[]\n", "utf8");
  const doc = await runDoctor(p, {
    discoverOpts,
    network: false,
    magpiePluginsFile: path.join(tmp, "absent-plugins.json"),
  });
  const stateCheck = doc.checks.find((c) => c.id === "state_file");
  assert.equal(stateCheck?.status, "warn");
  assert.match(stateCheck?.hint ?? "", /remove/i);

  // Remove bad state.json and verify restoreBridge cleans dangling managed defaults even with empty providers map.
  fs.unlinkSync(p.state);
  const res = restoreBridge(p, discoverOpts);
  assert.equal(res.state, "disconnected");
  const cfg = readJson(path.join(rivetHome, "config.json"));
  assert.equal("default" in cfg.provider, false);
  assert.equal("defaultModel" in cfg.agent, false);
  }),
);

test("bridge & doctor honor Magpie GUI settings (channelMode, excludePrefixes, customHomes) and preserve settings on restore --disconnect", () =>
  withTempDir(async (tmp) => {
  const stateDir = path.join(tmp, "state");
  const homeA = path.join(tmp, "rivetA");
  const homeB = path.join(tmp, "rivetB");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  const p = pathsFor({ stateDir });

  // Seed an existing user provider in homeA so we can verify clean restoration when customHomes switches.
  writeJson(path.join(homeA, "config.json"), {
    provider: {
      default: "user-api",
      providers: { "user-api": { name: "user-api", baseUrl: "https://example.invalid/v1", protocol: "openai" } },
    },
  });

  const basePayload = {
    schemaVersion: 1,
    baseURL: "http://127.0.0.1:4321/v1",
    gatewayKey: "magpie-test-key",
    model: "provider-a/m1",
    models: [{ id: "provider-a/m1" }, { id: "provider-b/m2" }, { id: "beta/skip" }],
  };

  // 1. Initial sync using settings.customHomes = homeA, channelMode = single, excludePrefixes = beta
  writeJson(p.control, {
    ...basePayload,
    settings: { channelMode: "single", excludePrefixes: "beta", customHomes: homeA },
  });
  const noEnv = { env: {} };
  const s1 = syncBridge(p, noEnv);
  assert.equal(s1.state, "connected");
  assert.deepEqual(s1.channels, ["auto-magpie"]);
  assert.equal(s1.targets.length, 1);
  assert.equal(s1.targets[0].source, "settings.customHomes");

  const cfgA1 = readJson(path.join(homeA, "config.json"));
  assert.deepEqual(
    cfgA1.provider.providers["auto-magpie"].models.map((m) => m.id),
    ["provider-a/m1", "provider-b/m2"],
  );

  // Doctor reports settings sources and finds customHomes target.
  const doc1 = await runDoctor(p, {
    discoverOpts: noEnv,
    network: false,
    magpiePluginsFile: path.join(tmp, "absent-plugins.json"),
  });
  assert.equal(doc1.ok, true);
  assert.deepEqual(doc1.policy, {
    mode: "single",
    excludePrefixes: ["beta"],
    sources: { mode: "settings", excludePrefixes: "settings", targets: "settings" },
  });
  const text1 = formatDoctorReport(doc1);
  assert.match(text1, /mode=single \(settings\)/);
  assert.match(text1, /exclude=beta \(settings\)/);
  assert.match(text1, /targets=settings/);

  // 2. Switch GUI settings to split mode + customHomes = homeB: homeB syncs split channels and homeA is restored!
  writeJson(p.control, {
    ...basePayload,
    settings: { channelMode: "split", excludePrefixes: "beta", customHomes: homeB },
  });
  const s2 = syncBridge(p, noEnv);
  assert.equal(s2.state, "connected");
  assert.deepEqual(s2.channels, ["provider-a-magpie", "provider-b-magpie"]);
  assert.equal(s2.targets.length, 1);
  assert.equal(path.resolve(s2.targets[0].rivetHome), path.resolve(homeB));

  const cfgARestored = readJson(path.join(homeA, "config.json"));
  assert.equal(cfgARestored.provider.default, "user-api");
  assert.equal("auto-magpie" in cfgARestored.provider.providers, false);

  const cfgB = readJson(path.join(homeB, "config.json"));
  assert.equal("provider-a-magpie" in cfgB.provider.providers, true);
  assert.equal("provider-b-magpie" in cfgB.provider.providers, true);
  assert.equal("beta-magpie" in cfgB.provider.providers, false);

  // 3. Env MAGPIE_TIANSHU_HOMES still wins over settings.customHomes.
  const inspectedEnv = inspectBridge(p, { env: { MAGPIE_TIANSHU_HOMES: homeA } });
  assert.equal(inspectedEnv.targets[0].source, "MAGPIE_TIANSHU_HOMES");

  // 4. restoreBridge(..., { disconnect: true }) clears connection fields while preserving settings (settingsKept).
  const r1 = restoreBridge(p, noEnv, { disconnect: true });
  assert.equal(r1.state, "disconnected");
  assert.equal(r1.controlDisconnected, true);
  assert.equal(r1.controlStillConnected, false);

  const controlAfter = readJson(p.control);
  assert.deepEqual(controlAfter, {
    settings: { channelMode: "split", excludePrefixes: "beta", customHomes: homeB },
  });
  const cfgBAfter = readJson(path.join(homeB, "config.json"));
  assert.deepEqual(cfgBAfter.provider?.providers ?? {}, {});
  assert.equal("default" in (cfgBAfter.provider ?? {}), false);
  assert.equal(cfgBAfter.agent?.defaultModel, undefined);

  // 5. Calling restoreBridge(..., { disconnect: true }) again is a clean idempotent no-op.
  const r2 = restoreBridge(p, noEnv, { disconnect: true });
  assert.equal(r2.state, "disconnected");
  assert.equal(r2.controlDisconnected, undefined);
  assert.equal(r2.controlStillConnected, false);
  assert.deepEqual(readJson(p.control), {
    settings: { channelMode: "split", excludePrefixes: "beta", customHomes: homeB },
  });

  // 6. Empty or non-object `settings` resets cleanly to `{}` on restore --disconnect.
  for (const badSettings of [{}, "bad", []]) {
    writeJson(p.control, { ...basePayload, settings: badSettings });
    const rx = restoreBridge(p, noEnv, { disconnect: true });
    assert.equal(rx.controlDisconnected, true);
    assert.deepEqual(readJson(p.control), {});
  }

  // 7. Leading `~` in GUI settings.customHomes expands against `home` on both Windows and POSIX.
  const winTilde = discoverTargets({
    platform: "win32",
    home: "C:\\Users\\Dev",
    env: {},
    customHomes: "~\\TianshuData\\.rivet",
    exists: () => false,
    queryWindowsInstallDirs: () => [],
    hasCliBin: () => false,
  });
  assert.equal(winTilde.targets[0].configPath, "C:\\Users\\Dev\\TianshuData\\.rivet\\config.json");
  const posixTilde = discoverTargets({
    platform: "darwin",
    home: "/Users/dev",
    env: {},
    customHomes: "~/portable/.rivet",
    exists: () => false,
    hasCliBin: () => false,
  });
  assert.equal(posixTilde.targets[0].configPath, "/Users/dev/portable/.rivet/config.json");
  }),
);

test("startBridge reacts to live GUI settings changes and recovers cleanly from transient corrupt connection.json", () =>
  withTempDir(async (tmp) => {
    const stateDir = path.join(tmp, "state");
    const homeA = path.join(tmp, "rivetA");
    const homeB = path.join(tmp, "rivetB");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });
    const p = pathsFor({ stateDir });

    // Start with a temporarily corrupt connection.json so initial tick hits error recovery.
    fs.writeFileSync(p.control, "{half-written", "utf8");
    const errors = [];
    const stop = startBridge(p, {
      interval: 50,
      discoverOpts: { env: {} },
      onError: (err) => errors.push(err?.code || err?.message),
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(errors.length >= 1, "corrupt connection.json should report an error once");

      // Replace with valid connection.json targeting homeA in single mode.
      const basePayload = {
        schemaVersion: 1,
        baseURL: "http://127.0.0.1:4321/v1",
        gatewayKey: "magpie-live-key",
        model: "provider-a/m1",
        models: [{ id: "provider-a/m1" }, { id: "provider-b/m2" }],
      };
      writeJson(p.control, { ...basePayload, settings: { channelMode: "single", customHomes: homeA } });
      await new Promise((r) => setTimeout(r, 180));
      assert.equal("auto-magpie" in readJson(path.join(homeA, "config.json")).provider.providers, true);

      // Live switch to split mode + homeB: bridge must sync homeB and clean homeA.
      writeJson(p.control, { ...basePayload, settings: { channelMode: "split", customHomes: homeB } });
      await new Promise((r) => setTimeout(r, 180));
      const cfgB = readJson(path.join(homeB, "config.json"));
      assert.equal("provider-a-magpie" in cfgB.provider.providers, true);
      assert.equal("provider-b-magpie" in cfgB.provider.providers, true);
      assert.deepEqual(readJson(path.join(homeA, "config.json")).provider.providers, {});
    } finally {
      stop();
    }
  }),
);

test("syncBridge rotates gatewayKey cleanly after Tianshu·Lyra keyRef secrets migration", () =>
  withTempDir((tmp) => {
    const stateDir = path.join(tmp, "state");
    const rivetHome = path.join(tmp, "rivet");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(rivetHome, { recursive: true });
    const p = pathsFor({ stateDir });
    const discoverOpts = { env: { MAGPIE_TIANSHU_HOMES: rivetHome } };

    // 1. Connect with initial local gateway key and simulate Tianshu keyRef migration.
    writeJson(p.control, {
      ...connect({ gateway: { v1: gateway.v1, key: "magpie-key-v1" }, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
      model: "provider-a/m1",
    });
    assert.equal(syncBridge(p, discoverOpts).targets[0].status, "synced");
    simulateTianshu4154LoadConfig(rivetHome);
    assert.equal(syncBridge(p, discoverOpts).targets[0].status, "up_to_date");

    // 2. Rotate gatewayKey (e.g., Magpie toggles "Require a key on this computer too").
    writeJson(p.control, {
      ...connect({ gateway: { v1: gateway.v1, key: "magpie-key-v2" }, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
      model: "provider-a/m1",
    });
    const rotated = syncBridge(p, discoverOpts);
    assert.equal(rotated.targets[0].status, "synced");

    const cfgAfter = readJson(path.join(rivetHome, "config.json"));
    const provAfter = cfgAfter.provider.providers["provider-a-magpie"];
    assert.equal(provAfter.apiKey, "magpie-key-v2");
    assert.equal("keyRef" in provAfter, false, "stale keyRef must be cleared so Tianshu re-migrates secrets");
    const pkAfter = readJson(path.join(rivetHome, "provider-keys.json"));
    assert.equal("provider-a-magpie" in pkAfter.providers, false, "old provider-keys entry must be evicted on rotation");

    // 3. Re-migration converges cleanly on next pass.
    simulateTianshu4154LoadConfig(rivetHome);
    assert.equal(syncBridge(p, discoverOpts).targets[0].status, "up_to_date");
  }),
);
