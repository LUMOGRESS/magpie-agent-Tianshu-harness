import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  AUTO_CHANNEL,
  buildTianshuDesired,
  buildTianshuModel,
  channelKeyFor,
  describeChannelPolicy,
  endpointNetworkPolicyFor,
  isManagedChannelKey,
  perMillion,
  providerEquivalent,
  reasoningCapabilities,
  resolveChannelPolicy,
} from "./schema.mjs";
import { agent, connect, CONTROL_FILE } from "./tianshu.agent.js";

const gateway = {
  v1: "http://127.0.0.1:4321/v1",
  key: "magpie-tianshu",
};

test("agent descriptor points to Magpie control JSON while preserving model picker", () => {
  assert.equal(agent.id, "tianshu");
  assert.equal(agent.bin, "tianshu");
  assert.equal(agent.dir, "~/.config/magpie-tianshu");
  assert.deepEqual(agent.aliases, ["rivet", "tianshu-lyra"]);
  assert.equal(agent.config, CONTROL_FILE);
  assert.equal(agent.format, "json");
  assert.equal(agent.model, "model");
  assert.equal(agent.prefix, undefined);
  assert.deepEqual(agent.ua, ["tianshu", "rivet"]);
  assert.equal(agent.website, "https://tianshuharness.com");
  assert.equal(typeof agent.description, "string");
  assert.ok(agent.description.trim().length > 0);
  assert.equal(typeof agent.descriptions?.zh, "string");
  assert.ok(agent.descriptions.zh.trim().length > 0);
});

test("tianshu.agent.js stays pure moejs (no imports, no Node APIs)", async () => {
  const source = await readFile(new URL("./tianshu.agent.js", import.meta.url), "utf8");
  assert.equal(/^\s*import\s+/m.test(source), false, "tianshu.agent.js must not import modules");
  assert.equal(/\brequire\s*\(/.test(source), false, "tianshu.agent.js must not call require()");
  assert.equal(/\bprocess\./.test(source), false, "tianshu.agent.js must not access Node process");
  assert.equal(/node:/.test(source), false, "tianshu.agent.js must not reference node: builtins");
});

test("connect() emits clean control payload with top-level gatewayKey for Magpie wiring mark", () => {
  const out = connect({
    gateway,
    model: { id: "provider-a/model-pro", context: 128000, output: 16384, images: true },
    models: [
      {
        id: "provider-a/model-pro",
        name: "Model Pro",
        magpie_label: "noisy",
        context: 128000,
        output: 16384,
        images: true,
        efforts: ["low", "high", "low"],
        pricing: { prompt: "0.000001", completion: "0.000005" },
      },
      { id: "provider-a/model-pro", context: 999 }, // duplicate ignored
      null,
      {},
      { id: "" },
    ],
  });

  assert.equal(out.baseURL, gateway.v1);
  assert.equal(out.gatewayKey, gateway.key);
  assert.equal(out.models.length, 1);
  assert.deepEqual(out.models[0], {
    id: "provider-a/model-pro",
    context: 128000,
    output: 16384,
    images: true,
    efforts: ["low", "high"],
    pricing: { prompt: "0.000001", completion: "0.000005" },
  });
  assert.deepEqual(out.modelInfo, {
    id: "provider-a/model-pro",
    context: 128000,
    output: 16384,
    images: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
});

test("connect() validates gateway and models list before writing", () => {
  assert.throws(() => connect({ gateway: { key: "k" }, models: [] }), /no \/v1 address/);
  assert.throws(() => connect({ gateway: { v1: gateway.v1 }, models: [] }), /no key/);
  assert.throws(() => connect({}), /no \/v1 address/);
  assert.throws(() => connect(), /no \/v1 address/);
  for (const bad of ["not-a-list", 42, {}, true]) {
    assert.throws(() => connect({ gateway, models: bad }), /not a list/);
  }
  assert.doesNotThrow(() => connect({ gateway, models: undefined }));
  assert.doesNotThrow(() => connect({ gateway, models: null }));
});

test("channelKeyFor splits models by subscription software and never uses literal 'magpie'", () => {
  assert.equal(channelKeyFor("provider-a/model-pro"), "provider-a-magpie");
  assert.equal(channelKeyFor("provider-b/model-fast"), "provider-b-magpie");
  assert.equal(channelKeyFor("group/model-1"), "group-magpie");
  assert.equal(channelKeyFor("auto/default"), AUTO_CHANNEL);
  assert.equal(channelKeyFor("AUTO/fast"), AUTO_CHANNEL);
  assert.equal(channelKeyFor("bare-model"), AUTO_CHANNEL);
  assert.equal(channelKeyFor("Team_Hub/model-1"), "team-hub-magpie");
  assert.equal(channelKeyFor("magpie/foo"), "magpie-magpie");
  assert.notEqual(channelKeyFor("magpie/foo"), "magpie");
  assert.equal(isManagedChannelKey("provider-a-magpie"), true);
  assert.equal(isManagedChannelKey("auto-magpie"), true);
  assert.equal(isManagedChannelKey("magpie"), false);
  assert.equal(isManagedChannelKey("-magpie"), false);
});

test("endpointNetworkPolicyFor authorizes loopback and private LAN gateways but not public URLs", () => {
  assert.deepEqual(endpointNetworkPolicyFor("http://127.0.0.1:4321/v1"), {
    origin: "http://127.0.0.1:4321",
    allowPrivateNetwork: true,
  });
  assert.deepEqual(endpointNetworkPolicyFor("http://localhost:4321/v1"), {
    origin: "http://localhost:4321",
    allowPrivateNetwork: true,
  });
  assert.deepEqual(endpointNetworkPolicyFor("http://[::1]:4321/v1"), {
    origin: "http://[::1]:4321",
    allowPrivateNetwork: true,
  });
  assert.deepEqual(endpointNetworkPolicyFor("http://[::ffff:127.0.0.1]:4321/v1"), {
    origin: "http://[::ffff:7f00:1]:4321",
    allowPrivateNetwork: true,
  });
  assert.deepEqual(endpointNetworkPolicyFor("http://192.168.1.20:4321/v1"), {
    origin: "http://192.168.1.20:4321",
    allowPrivateNetwork: true,
  });
  // fc0::1 is 0fc0::1 (NOT fc00::/7); must not be misclassified as private
  assert.equal(endpointNetworkPolicyFor("http://[fc0::1]:4321/v1"), undefined);
  assert.equal(endpointNetworkPolicyFor("https://gateway.example.com/v1"), undefined);
});

test("buildTianshuModel maps capacities, clamps maxTokens, converts prices, and handles reasoning rungs", () => {
  const model = buildTianshuModel({
    id: "provider-c/model-vision",
    context: 100000,
    output: 200000, // exceeds context -> must clamp
    images: true,
    efforts: ["low", "medium", "high", "xhigh"],
    pricing: {
      prompt: "0.000001",
      completion: "0.000005",
      input_cache_read: "0.00000007",
      input_cache_write: "0.00000125",
    },
    status: "deprecated",
    deprecationNote: "use newer model",
  });

  assert.deepEqual(model, {
    id: "provider-c/model-vision",
    contextWindow: 100000,
    maxTokens: 100000,
    supportsVision: true,
    capabilities: {
      effortFormat: "reasoning_effort",
      effortLevels: ["low", "medium", "high", "xhigh"],
      reasoningSplit: true,
      effortCap: { max: "xhigh" },
    },
    pricing: {
      input: 1,
      output: 5,
      cacheRead: 0.07,
      cacheWrite: 1.25,
    },
    deprecated: true,
    deprecationNote: "use newer model",
  });

  assert.deepEqual(reasoningCapabilities(["minimal", "medium"]).effortCap, { low: "minimal" });
  assert.equal(perMillion("0.000001"), 1);
  assert.equal(perMillion(0), 0);
  assert.equal(perMillion(""), undefined);
  assert.equal(perMillion("   "), undefined);
  assert.equal(perMillion(null), undefined);
  assert.equal(perMillion(false), undefined);
  assert.equal(
    "pricing" in
      connect({
        gateway,
        models: [{ id: "x/y", pricing: { prompt: "", completion: "  ", input_cache_read: null } }],
      }).models[0],
    false,
  );
  assert.deepEqual(buildTianshuModel({ id: "opaque/model", context: 0, output: 0, images: false }), {
    id: "opaque/model",
  });
});

test("buildTianshuDesired splits channels cleanly and preserves exact selected model & Tianshu·Lyra contract", () => {
  const control = {
    ...connect({
      gateway,
      model: { id: "provider-b/model-fast", context: 200000, output: 65536 },
      models: [
        {
          id: "auto/model-large",
          context: 922000,
          output: 128000,
          images: true,
          efforts: ["none", "low", "medium", "high", "xhigh", "max", "ultra"],
          pricing: { prompt: "0.000001", completion: "0.000005" },
        },
        { id: "provider-a/model-pro", context: 1000000, output: 65536, efforts: ["low", "high"] },
        { id: "provider-b/model-fast", context: 200000, output: 65536 },
      ],
    }),
    model: "provider-b/model-fast",
  };

  const desired = buildTianshuDesired(control);
  assert.deepEqual(desired.channelKeys, ["auto-magpie", "provider-a-magpie", "provider-b-magpie"]);
  assert.equal(desired.defaultProvider, "provider-b-magpie");
  assert.equal(desired.defaultModel, "provider-b-magpie:provider-b/model-fast");

  for (const [key, provider] of Object.entries(desired.providersByKey)) {
    assert.equal(provider.name, key);
    assert.equal(provider.userSaved, true);
    assert.deepEqual(provider.endpointNetworkPolicy, {
      origin: "http://127.0.0.1:4321",
      allowPrivateNetwork: true,
    });
  }
  assert.deepEqual(desired.providersByKey["provider-a-magpie"].capabilities, {
    effortFormat: "reasoning_effort",
    reasoningSplit: true,
  });
  assert.equal("capabilities" in desired.providersByKey["provider-b-magpie"], false);
});

test("buildTianshuDesired synthesizes selected model absent from catalog without copying unrelated modelInfo", () => {
  const desired = buildTianshuDesired({
    baseURL: gateway.v1,
    gatewayKey: gateway.key,
    model: "custom/my-route",
    modelInfo: { id: "custom/my-route", context: 128000 },
    models: [{ id: "auto/default" }],
  });

  assert.equal(desired.defaultProvider, "custom-magpie");
  assert.equal(desired.defaultModel, "custom-magpie:custom/my-route");
  assert.deepEqual(desired.providersByKey["custom-magpie"].models, [
    { id: "custom/my-route", contextWindow: 128000 },
  ]);
  assert.equal(desired.providersByKey["custom-magpie"].name, "custom-magpie");
  assert.equal(desired.providersByKey["custom-magpie"].userSaved, true);

  // Stale modelInfo belonging to a DIFFERENT model must NOT bleed onto selected model
  const isolated = buildTianshuDesired({
    baseURL: gateway.v1,
    gatewayKey: gateway.key,
    model: "custom/fresh-route",
    modelInfo: { id: "other/old-model", context: 999999, images: true },
    models: [{ id: "auto/default" }],
  });
  assert.deepEqual(isolated.providersByKey["custom-magpie"].models, [{ id: "custom/fresh-route" }]);
});

test("notice mentions both languages and sync/session behavior", () => {
  assert.match(agent.notice, /Tianshu·Lyra 1\.0\+/);
  assert.match(agent.notice, /session/i);
  assert.match(agent.notice, /新开会话/);
});

test("connect() strips non-positive and non-integer context/output limits cleanly", () => {
  const out = connect({
    gateway,
    models: [
      { id: "a/valid", context: 128000, output: 16384 },
      { id: "a/zero", context: 0, output: -1 },
      { id: "a/float", context: 1.5, output: Number.NaN },
    ],
  });
  assert.deepEqual(out.models, [
    { id: "a/valid", context: 128000, output: 16384 },
    { id: "a/zero" },
    { id: "a/float" },
  ]);
});

test("channelKeyFor isolates pure non-ASCII prefixes with deterministic ASCII hash slugs", () => {
  const k1 = channelKeyFor("主力/model-1");
  const k2 = channelKeyFor("备用/model-2");
  assert.match(k1, /^ch-[0-9a-f]{8}-magpie$/);
  assert.match(k2, /^ch-[0-9a-f]{8}-magpie$/);
  assert.notEqual(k1, k2);
  assert.equal(channelKeyFor("主力/model-9"), k1);
  assert.equal(isManagedChannelKey(k1), true);
  assert.equal(isManagedChannelKey(k2), true);
  // Punctuation or whitespace-only prefixes still fall back to auto-magpie.
  assert.equal(channelKeyFor("---/model-1"), AUTO_CHANNEL);
  assert.equal(channelKeyFor("   /model-1"), AUTO_CHANNEL);
});

test("providerEquivalent checks userSaved and stale managed capabilities without rejecting Tianshu defaults", () => {
  const want = {
    name: "provider-a-magpie",
    baseUrl: "http://127.0.0.1:4321/v1",
    endpointNetworkPolicy: { origin: "http://127.0.0.1:4321", allowPrivateNetwork: true },
    protocol: "openai",
    apiKey: "sk-test",
    models: [{ id: "provider-a/m1" }],
    userSaved: true,
  };
  const baseLive = {
    name: "provider-a-magpie",
    baseUrl: "http://127.0.0.1:4321/v1",
    endpointNetworkPolicy: { origin: "http://127.0.0.1:4321", allowPrivateNetwork: true },
    protocol: "openai",
    keyRef: "provider-a-magpie",
    models: [{ id: "provider-a/m1", contextWindow: 524288, maxTokens: 65536 }],
    userSaved: true,
  };

  assert.equal(providerEquivalent("provider-a-magpie", baseLive, want, { allowKeyRef: true }), true);
  assert.equal(
    providerEquivalent("provider-a-magpie", { ...baseLive, userSaved: false }, want, { allowKeyRef: true }),
    false,
  );
  assert.equal(
    providerEquivalent(
      "provider-a-magpie",
      { ...baseLive, capabilities: { effortFormat: "reasoning_effort", reasoningSplit: true } },
      want,
      { allowKeyRef: true },
    ),
    false,
  );
  // Unrelated Tianshu·Lyra default capability keys must NOT trigger a rewrite loop.
  assert.equal(
    providerEquivalent("provider-a-magpie", { ...baseLive, capabilities: { thinkingBlock: true } }, want, {
      allowKeyRef: true,
    }),
    true,
  );
});

test("resolveChannelPolicy & buildTianshuDesired respect env > Magpie GUI settings > defaults precedence", () => {
  const settings = { channelMode: "single", excludePrefixes: "Beta, lab, beta" };
  assert.deepEqual(resolveChannelPolicy({}, settings), { mode: "single", excludePrefixes: ["beta", "lab"] });
  assert.deepEqual(describeChannelPolicy({}, settings), {
    mode: "single",
    excludePrefixes: ["beta", "lab"],
    sources: { mode: "settings", excludePrefixes: "settings" },
  });

  // Explicit env vars override GUI settings independently.
  const envOverride = describeChannelPolicy(
    { MAGPIE_TIANSHU_CHANNEL_MODE: "split", MAGPIE_TIANSHU_EXCLUDE_PREFIXES: "staging" },
    settings,
  );
  assert.deepEqual(envOverride, {
    mode: "split",
    excludePrefixes: ["staging"],
    sources: { mode: "env", excludePrefixes: "env" },
  });

  // Blank or comma-only env values fall back to GUI settings cleanly.
  assert.deepEqual(
    describeChannelPolicy({ MAGPIE_TIANSHU_CHANNEL_MODE: "  ", MAGPIE_TIANSHU_EXCLUDE_PREFIXES: " , " }, settings),
    {
      mode: "single",
      excludePrefixes: ["beta", "lab"],
      sources: { mode: "settings", excludePrefixes: "settings" },
    },
  );

  // buildTianshuDesired consumes control.settings automatically and preserves selected model.
  const control = {
    ...connect({
      gateway,
      model: { id: "beta/selected" },
      models: [{ id: "provider-a/m1" }, { id: "beta/selected" }, { id: "beta/hidden" }, { id: "lab/hidden" }],
    }),
    model: "beta/selected",
    settings,
  };
  const fromGui = buildTianshuDesired(control, { env: {} });
  assert.deepEqual(fromGui.channelKeys, [AUTO_CHANNEL]);
  assert.deepEqual(
    fromGui.providersByKey[AUTO_CHANNEL].models.map((m) => m.id),
    ["provider-a/m1", "beta/selected"],
  );
  assert.equal(fromGui.defaultModel, `${AUTO_CHANNEL}:beta/selected`);

  // Default GUI settings must keep the exact same want.hash as omitting `settings` (2.5.x convergence).
  const baseControl = {
    ...connect({ gateway, model: { id: "provider-a/m1" }, models: [{ id: "provider-a/m1" }] }),
    model: "provider-a/m1",
  };
  const hashNoSettings = buildTianshuDesired(baseControl, { env: {} }).hash;
  const hashDefaultSettings = buildTianshuDesired(
    { ...baseControl, settings: { channelMode: "split", excludePrefixes: "", customHomes: "" } },
    { env: {} },
  ).hash;
  assert.equal(hashDefaultSettings, hashNoSettings);
});
