// Schema, provider-keys, and path-precedence contract snapshot tests pinned to
// Tianshu·Lyra 1.0+. Update these assertions intentionally when tracking future
// Tianshu·Lyra configuration schema changes.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  AUTO_CHANNEL,
  buildTianshuDesired,
  channelKeyFor,
  endpointNetworkPolicyFor,
  isManagedChannelKey,
  resolveChannelPolicy,
} from "./schema.mjs";
import { defaultRivetHome, discoverTargets, launcherConfigPath } from "./targets.mjs";
import { agent, connect } from "./tianshu.agent.js";

const TIANSHU_LYRA_CONTRACT = {
  providerFields: new Set([
    "name",
    "apiKey",
    "apiKeyEnv",
    "keyRef",
    "baseUrl",
    "endpointNetworkPolicy",
    "protocol",
    "auth",
    "capabilities",
    "fallback",
    "fallbackModel",
    "allowProFallback",
    "models",
    "keys",
    "userSaved",
    "thinking",
    "maxTokens",
    "unsupported",
    "usageCalibrationFactor",
  ]),
  modelFields: new Set([
    "id",
    "description",
    "contextWindow",
    "maxTokens",
    "reasoningEffort",
    "supportsVision",
    "supportsVideo",
    "supportsImageGen",
    "imageGen",
    "pricing",
    "tier",
    "deprecated",
    "deprecationNote",
    "capabilities",
  ]),
  pricingFields: new Set(["input", "output", "cacheRead", "cacheWrite", "reasoning", "free"]),
  capabilityFields: new Set([
    "thinkingBlock",
    "effortFormat",
    "effortCap",
    "effortLevels",
    "reasoningSplit",
    "thinkingBudgetField",
    "preservedThinkingProtocol",
  ]),
  endpointPolicyFields: new Set(["origin", "allowPrivateNetwork"]),
};

const gateway = {
  v1: "http://127.0.0.1:4321/v1",
  key: "sk-contract-test",
};

function assertStrictContract(desired) {
  for (const [key, prov] of Object.entries(desired.providersByKey)) {
    assert.equal(isManagedChannelKey(key), true, `channel key ${key} must be in managed namespace`);
    assert.notEqual(key, "magpie", "must never claim literal 'magpie' key");
    assert.equal(prov.name, key, "Lyra invariant: provider.name === map key");
    assert.equal(prov.userSaved, true, "Lyra invariant: userSaved === true");
    assert.equal(prov.protocol, "openai");

    for (const field of Object.keys(prov)) {
      assert.equal(TIANSHU_LYRA_CONTRACT.providerFields.has(field), true, `unknown provider field: ${field}`);
    }
    if (prov.endpointNetworkPolicy) {
      for (const field of Object.keys(prov.endpointNetworkPolicy)) {
        assert.equal(
          TIANSHU_LYRA_CONTRACT.endpointPolicyFields.has(field),
          true,
          `unknown endpointNetworkPolicy field: ${field}`,
        );
      }
      assert.equal(prov.endpointNetworkPolicy.origin, new URL(prov.baseUrl).origin);
      assert.equal(prov.endpointNetworkPolicy.allowPrivateNetwork, true);
    }
    for (const model of prov.models ?? []) {
      for (const field of Object.keys(model)) {
        assert.equal(TIANSHU_LYRA_CONTRACT.modelFields.has(field), true, `unknown model field: ${field}`);
      }
      if (model.contextWindow !== undefined && model.maxTokens !== undefined) {
        assert.equal(model.maxTokens <= model.contextWindow, true, `model ${model.id} maxTokens exceeds contextWindow`);
      }
      for (const field of Object.keys(model.pricing ?? {})) {
        assert.equal(TIANSHU_LYRA_CONTRACT.pricingFields.has(field), true, `unknown pricing field: ${field}`);
      }
      for (const field of Object.keys(model.capabilities ?? {})) {
        assert.equal(TIANSHU_LYRA_CONTRACT.capabilityFields.has(field), true, `unknown capability field: ${field}`);
      }
      if (model.capabilities?.effortLevels) {
        const levels = new Set(model.capabilities.effortLevels);
        const cap = model.capabilities.effortCap ?? {};
        assert.equal(
          Object.values(cap).every((wire) => levels.has(wire)),
          true,
          `model ${model.id} maps an effortCap rung not in effortLevels`,
        );
        assert.equal(model.capabilities.effortFormat, "reasoning_effort");
      }
    }
  }
}

test("contract: multimodal capabilities (vision, video, imageGen) survive connect() -> buildTianshuDesired()", () => {
  const control = {
    ...connect({
      gateway,
      model: { id: "provider-a/omni", context: 256000, output: 32768, images: true, video: true, imageGen: true },
      models: [
        { id: "provider-a/omni", context: 256000, output: 32768, images: true, video: true, imageGen: true },
        { id: "provider-b/paint", supportsImageGen: true, supportsVideo: true },
      ],
    }),
    model: "provider-a/omni",
  };

  const desired = buildTianshuDesired(control);
  assertStrictContract(desired);

  assert.deepEqual(desired.providersByKey["provider-a-magpie"].models[0], {
    id: "provider-a/omni",
    contextWindow: 256000,
    maxTokens: 32768,
    supportsVision: true,
    supportsVideo: true,
    supportsImageGen: true,
  });
  assert.deepEqual(desired.providersByKey["provider-b-magpie"].models[0], {
    id: "provider-b/paint",
    supportsVideo: true,
    supportsImageGen: true,
  });
});

test("contract: optional channel policies (single mode and prefix exclusion) preserve valid defaultModel", () => {
  const control = {
    ...connect({
      gateway,
      model: { id: "beta/model-selected", context: 128000 },
      models: [
        { id: "auto/default" },
        { id: "provider-a/model-1" },
        { id: "beta/model-selected", context: 128000 },
        { id: "beta/model-excluded" },
        { id: "lab/exp-1" },
      ],
    }),
    model: "beta/model-selected",
  };

  // 1. Exclude prefixes: drops beta/model-excluded & lab/exp-1, keeps explicitly selected beta/model-selected!
  const filtered = buildTianshuDesired(control, {
    env: { MAGPIE_TIANSHU_EXCLUDE_PREFIXES: "beta, lab" },
  });
  assertStrictContract(filtered);
  assert.deepEqual(filtered.channelKeys, ["auto-magpie", "provider-a-magpie", "beta-magpie"]);
  assert.deepEqual(
    filtered.providersByKey["beta-magpie"].models.map((m) => m.id),
    ["beta/model-selected"],
  );
  assert.equal(filtered.providersByKey["beta-magpie"].models[0].contextWindow, 128000);
  assert.equal(filtered.defaultModel, "beta-magpie:beta/model-selected");

  // 2. Single-channel mode: consolidates all retained models into auto-magpie.
  const single = buildTianshuDesired(control, {
    env: { MAGPIE_TIANSHU_CHANNEL_MODE: "single", MAGPIE_TIANSHU_EXCLUDE_PREFIXES: "lab" },
  });
  assertStrictContract(single);
  assert.deepEqual(single.channelKeys, [AUTO_CHANNEL]);
  assert.equal(single.defaultProvider, AUTO_CHANNEL);
  assert.equal(single.defaultModel, `${AUTO_CHANNEL}:beta/model-selected`);
  assert.deepEqual(
    single.providersByKey[AUTO_CHANNEL].models.map((m) => m.id),
    ["auto/default", "provider-a/model-1", "beta/model-selected", "beta/model-excluded"],
  );

  assert.deepEqual(resolveChannelPolicy({}), { mode: "split", excludePrefixes: [] });
});

test("contract: cross-platform Tianshu·Lyra 1.0+ path resolution & IPv6 Fake-IP policy", () => {
  assert.equal(
    defaultRivetHome({ platform: "win32", env: { LOCALAPPDATA: "C:\\Users\\Dev\\AppData\\Local" }, home: "C:\\Users\\Dev" }),
    "C:\\Users\\Dev\\AppData\\Local\\.rivet",
  );
  assert.equal(defaultRivetHome({ platform: "darwin", env: {}, home: "/Users/dev" }), "/Users/dev/.rivet");
  assert.equal(defaultRivetHome({ platform: "linux", env: {}, home: "/home/dev" }), "/home/dev/.rivet");

  assert.equal(
    launcherConfigPath({ platform: "linux", env: {}, home: "/home/dev" }),
    "/home/dev/.config/app.tianshu.desktop/launcher.json",
  );

  // Tianshu·Lyra IPv6 Fake-IP (fc00::/18) proxy addresses receive endpointNetworkPolicy.
  assert.deepEqual(endpointNetworkPolicyFor("http://[fc00::1]:4321/v1"), {
    origin: "http://[fc00::1]:4321",
    allowPrivateNetwork: true,
  });

  // macOS Desktop pre-first-launch auto-detection (Tianshu.app and Tianshu-Lyra.app).
  const macLyra = discoverTargets({
    platform: "darwin",
    home: "/Users/dev",
    env: {},
    exists: (p) => p === "/Applications/Tianshu-Lyra.app",
    readText: () => {
      throw new Error("ENOENT");
    },
    hasCliBin: () => false,
  });
  assert.equal(macLyra.detected, true);
  assert.deepEqual(
    macLyra.targets.map((t) => [t.source, t.configPath]),
    [["platform-default", "/Users/dev/.rivet/config.json"]],
  );

  // Linux Desktop pre-first-launch auto-detection (AppImage / .desktop / Flatpak / binary).
  for (const hitPath of [
    "/home/dev/.local/share/applications/tianshu.desktop",
    "/home/dev/Applications/Tianshu-Lyra.AppImage",
    "/home/dev/.local/share/applications/tianshu-lyra.desktop",
  ]) {
    const linuxDesktop = discoverTargets({
      platform: "linux",
      home: "/home/dev",
      env: {},
      exists: (p) => p === hitPath,
      readText: () => {
        throw new Error("ENOENT");
      },
      hasCliBin: () => false,
    });
    assert.equal(linuxDesktop.detected, true, `expected Linux detection for ${hitPath}`);
    assert.deepEqual(
      linuxDesktop.targets.map((t) => [t.source, t.configPath]),
      [["platform-default", "/home/dev/.rivet/config.json"]],
    );
  }

  // Non-ASCII channel keys stay inside the contract.
  assert.equal(isManagedChannelKey(channelKeyFor("中文分组/m1")), true);
});

test("contract: package.json manifest, icon SVG, bilingual summary, and zero-dep contract", async () => {
  const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(pkg.magpie.agent, "./tianshu.agent.js");
  assert.equal(pkg.main, "./index.mjs");
  assert.equal(pkg.bin["magpie-tianshu"], "cli.mjs");
  assert.equal(pkg.dependencies, undefined);

  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(pkg.magpie.icon.split(",", 2)[1], "base64").toString("utf8");
  assert.match(svg, /<svg[^>]+viewBox="0 0 1024 1024"/);
  assert.match(svg, /<rect x="40" y="40" width="944" height="944" rx="208"/);
  assert.deepEqual([...svg.matchAll(/(?:href|src)="[^"]*"/g)].map((m) => m[0]), []);
  assert.equal(/url\(['"]?(?:http|https)/.test(svg), false);
  assert.equal(agent.icon, pkg.magpie.icon);

  assert.equal(Buffer.byteLength(pkg.magpie.name, "utf8") <= 80, true);
  for (const lang of ["en", "zh"]) {
    assert.equal(Buffer.byteLength(pkg.magpie.summary[lang], "utf8") <= 300, true);
  }

  for (const required of [
    "tianshu.agent.js",
    "index.mjs",
    "bridge.mjs",
    "fs-txn.mjs",
    "targets.mjs",
    "schema.mjs",
    "proc.mjs",
    "doctor.mjs",
    "cli.mjs",
  ]) {
    assert.equal(pkg.files.includes(required), true, `files[] must include ${required}`);
  }
  assert.equal(pkg.files.includes("docs"), false);
  assert.equal(pkg.files.includes("contract.test.mjs"), false);
});

test("contract: agent.settings strictly satisfies Magpie internal/agentplug/agentplug.go checkSettings()", () => {
  // Exact constraints mirrored from yetone/magpie internal/agentplug/agentplug.go:650-759.
  const ID_OK = /^[a-z0-9][a-z0-9._-]{0,63}$/;
  const RESERVED_KEYS = new Set(["model", "provider", "effort", "subagent"]);
  const MAX_SETTINGS = 24;
  const MAX_OPTIONS = 24;

  assert.equal(Array.isArray(agent.settings), true);
  assert.ok(agent.settings.length >= 1 && agent.settings.length <= MAX_SETTINGS);

  const takenPaths = [agent.model, ...(agent.merge ?? [])].filter(Boolean);
  const seenKeys = new Set();
  const seenPaths = [];

  for (const s of agent.settings) {
    const key = String(s.key ?? "").trim();
    const label = String(s.label ?? "").trim();
    const type = String(s.type ?? "").trim().toLowerCase();
    const pathKey = String(s.path ?? "").trim() || key;
    const file = String(s.file ?? "").trim() || agent.config;

    assert.match(key, ID_OK, `invalid setting key: ${key}`);
    assert.equal(RESERVED_KEYS.has(key), false, `reserved setting key: ${key}`);
    assert.equal(seenKeys.has(key), false, `duplicate setting key: ${key}`);
    seenKeys.add(key);

    assert.ok(label.length > 0, `setting ${key} must have a non-empty label`);
    assert.equal(typeof s.labels?.zh, "string", `setting ${key} should include zh label`);
    assert.ok(s.labels.zh.trim().length > 0);
    assert.equal(file, agent.config, `setting ${key} must target agent.config`);

    for (const taken of takenPaths) {
      assert.equal(
        pathKey === taken || pathKey.startsWith(`${taken}.`) || taken.startsWith(`${pathKey}.`),
        false,
        `setting ${key} path ${pathKey} overlaps magpie key ${taken}`,
      );
    }
    for (const prev of seenPaths) {
      assert.equal(
        pathKey === prev || pathKey.startsWith(`${prev}.`) || prev.startsWith(`${pathKey}.`),
        false,
        `setting ${key} path ${pathKey} overlaps another setting path ${prev}`,
      );
    }
    seenPaths.push(pathKey);

    if (type === "toggle") {
      assert.equal(typeof s.default, "boolean");
      assert.equal(s.options?.length ?? 0, 0);
    } else if (type === "choice") {
      assert.equal(Array.isArray(s.options), true);
      assert.ok(s.options.length >= 2 && s.options.length <= MAX_OPTIONS);
      const vals = new Set();
      for (const opt of s.options) {
        const v = String(opt.value ?? "").trim();
        assert.ok(v.length > 0 && !/[\r\n]/.test(v), `invalid option value in ${key}`);
        assert.equal(vals.has(v), false, `duplicate option ${v} in ${key}`);
        vals.add(v);
      }
      assert.equal(typeof s.default, "string");
      assert.equal(vals.has(s.default), true, `choice ${key} default must match an option value`);
    } else if (type === "text") {
      assert.equal(typeof s.default, "string");
      assert.equal(/[\r\n]/.test(s.default), false);
      assert.equal(s.options?.length ?? 0, 0);
    } else {
      assert.fail(`unexpected setting type: ${type}`);
    }
  }

  // connect() must never write into any setting's root path.
  const connOut = connect({ gateway, model: { id: "auto/default" }, models: [{ id: "auto/default" }] });
  assert.equal("settings" in connOut, false);
});

test("contract: agent.website and descriptions satisfy Magpie internal/agentplug/agentplug.go Desc.check()", () => {
  assert.equal(typeof agent.website, "string");
  assert.match(agent.website, /^https?:\/\/\S+$/i);
  assert.equal(typeof agent.description, "string");
  assert.ok(agent.description.trim().length > 0);
  assert.equal(typeof agent.descriptions, "object");
  assert.ok(agent.descriptions !== null && !Array.isArray(agent.descriptions));
  assert.equal(typeof agent.descriptions.zh, "string");
  assert.ok(agent.descriptions.zh.trim().length > 0);
  for (const [lang, text] of Object.entries(agent.descriptions)) {
    assert.ok(lang.trim().length > 0);
    assert.equal(typeof text, "string");
    assert.equal(text, text.trim());
    assert.ok(text.length > 0);
  }
});
