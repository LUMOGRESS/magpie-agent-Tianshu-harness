// Schema, provider-keys, and path-precedence contract snapshot tests pinned to
// Tianshu (rivet harness) v4.1.54+. Update these assertions intentionally when
// tracking future Tianshu 4.2+ / 5.x configuration schema changes.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  AUTO_CHANNEL,
  buildTianshuDesired,
  channelKeyFor,
  isManagedChannelKey,
  resolveChannelPolicy,
} from "./schema.mjs";
import { defaultRivetHome, discoverTargets, launcherConfigPath } from "./targets.mjs";
import { connect } from "./tianshu.agent.js";

const TIANSHU_4154_CONTRACT = {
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
  url: "http://127.0.0.1:4321",
  v1: "http://127.0.0.1:4321/v1",
  key: "sk-contract-test",
};

function assertStrictContract(desired) {
  for (const [key, prov] of Object.entries(desired.providersByKey)) {
    assert.equal(isManagedChannelKey(key), true, `channel key ${key} must be in managed namespace`);
    assert.notEqual(key, "magpie", "must never claim literal 'magpie' key");
    assert.equal(prov.name, key, "4.1.54 invariant: provider.name === map key");
    assert.equal(prov.userSaved, true, "4.1.54 invariant: userSaved === true");
    assert.equal(prov.protocol, "openai");

    for (const field of Object.keys(prov)) {
      assert.equal(TIANSHU_4154_CONTRACT.providerFields.has(field), true, `unknown provider field: ${field}`);
    }
    if (prov.endpointNetworkPolicy) {
      for (const field of Object.keys(prov.endpointNetworkPolicy)) {
        assert.equal(
          TIANSHU_4154_CONTRACT.endpointPolicyFields.has(field),
          true,
          `unknown endpointNetworkPolicy field: ${field}`,
        );
      }
      assert.equal(prov.endpointNetworkPolicy.origin, new URL(prov.baseUrl).origin);
      assert.equal(prov.endpointNetworkPolicy.allowPrivateNetwork, true);
    }
    for (const model of prov.models ?? []) {
      for (const field of Object.keys(model)) {
        assert.equal(TIANSHU_4154_CONTRACT.modelFields.has(field), true, `unknown model field: ${field}`);
      }
      for (const field of Object.keys(model.pricing ?? {})) {
        assert.equal(TIANSHU_4154_CONTRACT.pricingFields.has(field), true, `unknown pricing field: ${field}`);
      }
      for (const field of Object.keys(model.capabilities ?? {})) {
        assert.equal(TIANSHU_4154_CONTRACT.capabilityFields.has(field), true, `unknown capability field: ${field}`);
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

test("contract: cross-platform Tianshu 4.1.54+ path resolution (Windows, macOS, Linux)", () => {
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

  // Linux Desktop pre-first-launch auto-detection (Flatpak / .desktop / binary).
  const linuxDesktop = discoverTargets({
    platform: "linux",
    home: "/home/dev",
    env: {},
    exists: (p) => p === "/home/dev/.local/share/applications/tianshu.desktop",
    readText: () => {
      throw new Error("ENOENT");
    },
    hasCliBin: () => false,
  });
  assert.equal(linuxDesktop.detected, true);
  assert.deepEqual(
    linuxDesktop.targets.map((t) => [t.source, t.configPath]),
    [["platform-default", "/home/dev/.rivet/config.json"]],
  );

  // Non-ASCII channel keys stay inside the contract.
  assert.equal(isManagedChannelKey(channelKeyFor("中文分组/m1")), true);
});

test("contract: package.json ships doctor.mjs, stays zero-dep, and keeps npm 11 bin normalized", async () => {
  const pkg = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.bin["magpie-tianshu"], "cli.mjs");
  assert.equal(pkg.files.includes("doctor.mjs"), true);
  assert.equal(pkg.files.includes("docs"), false);
  assert.equal(pkg.files.includes("contract.test.mjs"), false);
});
