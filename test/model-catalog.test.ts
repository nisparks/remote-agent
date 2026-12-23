import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applySessionModels,
  buildModelPicker,
  contextSizeLabel,
  defaultEffortFor,
  effortLabel,
  listedAutoTiers,
  modelsFromAppState,
  normalizeDesktopCatalog,
  normalizeModel,
  resolveModelSelection,
} from "../src/model-catalog.js";

// Shapes mirror the desktop app's `models_list` reply.
const desktopReply = {
  type: "models_list",
  models: [
    { id: "auto", name: "Auto", capabilities: {}, billing: { discountPercent: 10 } },
    {
      id: "claude-opus-5.5",
      name: "Claude Opus 5.5",
      vendor: "Anthropic",
      modelPickerCategory: "powerful",
      policy: { state: "enabled" },
      supportedReasoningEfforts: ["max", "low", "high", "medium", "xhigh"],
      capabilities: { limits: { max_context_window_tokens: 1000000 } },
      billing: { tokenPrices: { contextMax: 200000, longContext: { contextMax: 1000000 } } },
    },
    {
      id: "gemini-4-argon",
      name: "Gemini 4 Argon",
      modelPickerCategory: "powerful",
      policy: { state: "enabled" },
      supportedReasoningEfforts: ["low", "medium", "high"],
      billing: { tokenPrices: { contextMax: 200000, longContext: { contextMax: 983040 } } },
    },
    {
      id: "claude-haiku-4.5",
      name: "Claude Haiku 4.5",
      modelPickerCategory: "lightweight",
      policy: { state: "enabled" },
      capabilities: { limits: { max_context_window_tokens: 200000 } },
      billing: { tokenPrices: { inputPrice: 100 } },
    },
    { id: "blocked-model", name: "Blocked", policy: { state: "disabled" }, supportedReasoningEfforts: ["low"] },
  ],
  auto_tiers: {
    defaultTier: "balance",
    tiers: [
      {
        id: "balance",
        displayName: "Standard",
        description: "Everyday coding.",
        type: "auto",
        status: { enabled: true, pickerVisible: true },
        billing: { promo: { discountPercent: 30, message: "30% off", endsAt: "2999-01-01T00:00:00Z" } },
      },
      { id: "hydrafusion", displayName: "High", description: "Hard tasks.", type: "fusion", status: { enabled: true } },
      { id: "hydrafusion-max", displayName: "Max", description: "Most demanding tasks.", type: "fusion", status: { enabled: true } },
      {
        id: "retired-tier",
        displayName: "Old",
        description: "",
        type: "auto",
        status: { enabled: false, pickerVisible: true },
        billing: { promo: { discountPercent: 50, endsAt: "2001-01-01T00:00:00Z" } },
      },
      { id: "fast", displayName: "Fast", description: "Low latency.", type: "auto", status: { enabled: true, pickerVisible: false } },
    ],
  },
};

describe("model catalog", () => {
  const catalog = normalizeDesktopCatalog(desktopReply);

  it("normalizes the desktop catalog: efforts, context tiers, policy, and Auto tiers", () => {
    const opus = catalog.models.find((m) => m.id === "claude-opus-5.5")!;
    assert.deepEqual(opus.efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(opus.category, "powerful");
    assert.equal(opus.contextWindow, 200000);
    assert.equal(opus.longContextWindow, 1000000);

    const haiku = catalog.models.find((m) => m.id === "claude-haiku-4.5")!;
    assert.deepEqual(haiku.efforts, []);
    assert.equal(haiku.contextWindow, 200000);
    assert.equal(haiku.longContextWindow, undefined);

    assert.equal(catalog.models.find((m) => m.id === "blocked-model")!.enabled, false);
    assert.equal(catalog.models.find((m) => m.id === "auto")!.discountPercent, 10);

    assert.equal(catalog.defaultAutoTier, "balance");
    assert.deepEqual(
      catalog.autoTiers.map((t) => [t.id, t.name, t.kind, t.enabled, t.visible]),
      [
        ["balance", "Standard", "auto", true, true],
        ["hydrafusion", "High", "fusion", true, true],
        ["hydrafusion-max", "Max", "fusion", true, true],
        ["retired-tier", "Old", "auto", false, true],
        ["fast", "Fast", "auto", true, false],
      ]
    );
    assert.equal(catalog.autoTiers[0].promo?.discountPercent, 30);
    assert.equal(catalog.autoTiers[3].promo, undefined, "ended promotions are dropped");
  });

  it("reads the app's cached model list in both its old and current formats", () => {
    const legacy = JSON.stringify([{ id: "auto", name: "Auto" }, { id: "gpt-6-sol", name: "GPT-6 Sol" }]);
    const current = JSON.stringify({ accountId: "acct", models: [{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] });
    assert.deepEqual(modelsFromAppState(legacy).map((m) => m.id), ["auto", "gpt-6-sol"]);
    assert.deepEqual(modelsFromAppState(current).map((m) => m.id), ["gpt-6.1-sol"]);
    assert.deepEqual(modelsFromAppState("not json"), []);
    assert.deepEqual(modelsFromAppState(undefined), []);
  });

  it("adjusts an effort the target model doesn't offer and starts it on its default context", () => {
    const result = resolveModelSelection(
      catalog,
      { model: "claude-opus-5.5", reasoningEffort: "max", contextTier: "long_context" },
      { model: "gemini-4-argon" }
    );
    assert.ok(result.ok);
    // Like the desktop, long context isn't carried over to another model.
    assert.deepEqual(result.selection, { model: "gemini-4-argon", reasoningEffort: "high", contextTier: "default" });
    assert.match(result.adjustments[0], /doesn't offer Max effort; using High/);
  });

  it("uses long context on a new model only when it was last chosen for that model in the desktop", () => {
    const prefs = { effortByModel: {}, contextTierByModel: { "gemini-4-argon": "long_context", "claude-haiku-4.5": "long_context" } };
    const current = { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "default" };
    const gemini = resolveModelSelection(catalog, current, { model: "gemini-4-argon" }, prefs);
    assert.ok(gemini.ok);
    assert.equal(gemini.selection.contextTier, "long_context");
    const haiku = resolveModelSelection(catalog, current, { model: "claude-haiku-4.5" }, prefs);
    assert.ok(haiku.ok);
    assert.equal(haiku.selection.contextTier, "default", "a model without a distinct long tier stays on default");
  });

  it("keeps a large conversation on long context only when it fits at the same published rates", () => {
    const model = (id: string, longPrice: number) => ({
      id, capabilities: { limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 128_000 } },
      billing: { tokenPrices: {
        inputPrice: 400, outputPrice: 2000, maxPromptTokens: 200_000,
        longContext: { inputPrice: longPrice, outputPrice: 2000, maxPromptTokens: 1_000_000 },
      } },
    });
    const account = normalizeDesktopCatalog({ models: [model("flat", 400), model("tiered", 800)] });
    const session = applySessionModels(account, { models: [{ id: "flat", billing: {} }, { id: "tiered" }] });
    const [flat, tiered] = session.models;
    assert.equal(flat.contextWindow, 200_000);
    assert.equal(flat.longContextWindow, 1_000_000);
    assert.deepEqual(flat.contextTiers?.map((tier) => tier.contextLabel), ["200K", "1M"]);
    assert.equal(tiered.pricing?.[1].threshold, 200_000);
    const current = { model: "other", contextTier: "long_context", currentTokens: 552_331 };
    const target = { model: "flat" };
    const change = resolveModelSelection(session, current, target);
    assert.ok(change.ok);
    assert.equal(change.selection.contextTier, "long_context");
    assert.match(change.adjustments.join(" "), /long context/i);
    for (const result of [
      resolveModelSelection(session, current, { model: "tiered" }),
      resolveModelSelection(session, current, { ...target, contextTier: "default" }),
      resolveModelSelection(session, current, target, { contextTierByModel: { flat: "default" } }),
      resolveModelSelection(session, { ...current, currentTokens: 200_000 }, target),
      resolveModelSelection(session, { ...current, currentTokens: 1_000_001 }, target),
      resolveModelSelection(session, { ...current, contextTier: "default" }, target),
      resolveModelSelection(catalog, current, { model: "gemini-4-argon" }),
    ]) {
      assert.ok(result.ok);
      assert.equal(result.selection.contextTier, "default");
    }
  });

  it("drops effort and long context for a model without them", () => {
    const result = resolveModelSelection(
      catalog,
      { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" },
      { model: "claude-haiku-4.5" }
    );
    assert.ok(result.ok);
    assert.deepEqual(result.selection, { model: "claude-haiku-4.5", contextTier: "default" });
    assert.deepEqual(result.adjustments, []);

    const explicit = resolveModelSelection(catalog, { model: "claude-haiku-4.5" }, { contextTier: "long_context" });
    assert.ok(explicit.ok);
    assert.equal(explicit.selection.contextTier, "default");
    assert.match(explicit.adjustments.join(" "), /no long-context tier/);
  });

  it("changes only the effort when that is all that was asked", () => {
    const result = resolveModelSelection(
      catalog,
      { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "default" },
      { reasoningEffort: "xhigh" }
    );
    assert.ok(result.ok);
    assert.deepEqual(result.selection, { model: "claude-opus-5.5", reasoningEffort: "xhigh", contextTier: "default" });
    assert.deepEqual(result.adjustments, []);
  });

  it("selects Auto with a requested, remembered, or default tier", () => {
    const explicit = resolveModelSelection(catalog, { model: "gemini-4-argon" }, { model: "auto", autoTier: "hydrafusion" });
    assert.ok(explicit.ok);
    assert.deepEqual(explicit.selection, { model: "auto", autoTier: "hydrafusion" });

    const remembered = resolveModelSelection(catalog, { model: "auto", autoTier: "fast" }, { model: "auto" });
    assert.ok(remembered.ok);
    assert.equal(remembered.selection.autoTier, "fast", "hidden tiers stay valid once selected");

    const byDefault = resolveModelSelection(catalog, { model: "claude-opus-5.5" }, { model: "auto" });
    assert.ok(byDefault.ok);
    assert.equal(byDefault.selection.autoTier, "balance");

    const unlisted = resolveModelSelection(catalog, {}, { model: "auto", autoTier: "intelligence" });
    assert.ok(!unlisted.ok, "levels the session doesn't publish are never sent");

    const retired = resolveModelSelection(catalog, { model: "auto", autoTier: "gone" }, { model: "auto" });
    assert.ok(retired.ok);
    assert.equal(retired.selection.autoTier, "balance", "a remembered level that disappeared falls back to the default");
    assert.match(retired.adjustments.join(" "), /isn't offered anymore/);
  });

  it("offers only plain Auto when the session publishes no Auto levels", () => {
    const noLevels = { ...catalog, autoTiers: [] };
    const plain = resolveModelSelection(noLevels, { model: "gpt-6-sol" }, { model: "auto" });
    assert.ok(plain.ok);
    assert.deepEqual(plain.selection, { model: "auto" });

    const level = resolveModelSelection(noLevels, { model: "gpt-6-sol" }, { model: "auto", autoTier: "hydrafusion" });
    assert.ok(!level.ok);
    assert.match(level.error, /only plain Auto/);

    const unconfirmed = resolveModelSelection({ ...catalog, autoTiersUnverified: true }, { model: "gpt-6-sol" }, { model: "auto" });
    assert.ok(!unconfirmed.ok, "levels a session hasn't confirmed are never sent");
  });

  it("maps all Copilot Fusion effort levels to their published routing tiers without manual settings", () => {
    for (const autoTier of ["balance", "hydrafusion", "hydrafusion-max"]) {
      const result = resolveModelSelection(
        catalog,
        { model: "claude-opus-5.5", reasoningEffort: "xhigh", contextTier: "long_context" },
        { model: "auto", autoTier }
      );
      assert.ok(result.ok);
      assert.deepEqual(result.selection, { model: "auto", autoTier });
    }
  });

  it("narrows the account catalog to a session's own list", () => {
    // `list_session_models` omits efforts and context tiers, and leaves out `auto_tiers` for accounts without levels.
    const sessionReply = {
      type: "session_models_list",
      models: [
        { id: "auto", name: "Auto", capabilities: {} },
        { id: "claude-opus-5.5", name: "Claude Opus 5.5", policy: { state: "enabled" }, billing: {} },
        { id: "gemini-4-argon", name: "Gemini 4 Argon", policy: { state: "disabled" }, billing: {} },
        { id: "session-only", name: "Session Only", billing: {} },
      ],
    };
    const narrowed = applySessionModels(catalog, sessionReply, "s1");
    assert.equal(narrowed.sessionId, "s1");
    assert.deepEqual(narrowed.models.map((m) => m.id), ["auto", "claude-opus-5.5", "gemini-4-argon", "session-only"]);
    assert.deepEqual(narrowed.models[1].efforts, ["low", "medium", "high", "xhigh", "max"], "account details are kept");
    assert.equal(narrowed.models[1].longContextWindow, 1000000);
    assert.equal(narrowed.models[2].enabled, false, "the session's policy wins");
    assert.deepEqual(narrowed.autoTiers, [], "no auto_tiers means no Auto levels");

    const withLevels = applySessionModels(catalog, { ...sessionReply, auto_tiers: desktopReply.auto_tiers });
    assert.deepEqual(withLevels.autoTiers.map((t) => t.id), ["balance", "hydrafusion", "hydrafusion-max", "retired-tier", "fast"]);
    assert.equal(withLevels.defaultAutoTier, "balance");

    assert.equal(applySessionModels(catalog, { type: "error" }), catalog, "unreadable lists leave the catalog alone");
  });

  it("keeps a custom provider's friendly name when the session list names it by its full id", () => {
    // The desktop's `list_session_models` sends local-provider models twice: first a
    // session-specific entry whose `name` is the full `providerId/model` id, then the
    // account entry with the friendly name. The first must not clobber the friendly name.
    const providerId = "2bb78142-6fae-43c9-8f3c-21c194b88930";
    const id = `${providerId}/muse-glimmer-1.5-q8`;
    const account = normalizeDesktopCatalog({
      models: [{ id, name: "Muse Glimmer 1.5 30B Q8", providerId, supportedReasoningEfforts: ["low", "xhigh"] }],
    });
    const session = applySessionModels(account, {
      models: [
        { id, name: id, billing: { multiplier: 0 }, capabilities: { limits: { max_output_tokens: 32768, max_prompt_tokens: 229376 } } },
        { id, name: "Muse Glimmer 1.5 30B Q8", providerId, supportedReasoningEfforts: ["low", "xhigh"] },
      ],
    });
    const model = session.models[0];
    assert.equal(model.name, "Muse Glimmer 1.5 30B Q8");
    assert.equal(model.providerId, providerId, "the provider id still comes from the account entry");
    assert.deepEqual(model.efforts, ["low", "xhigh"]);
    assert.equal(model.contextLimits?.maxOutputTokens, 32768, "the session entry's limits still apply");
  });

  it("strips a provider prefix from a placeholder model name", () => {
    assert.equal(normalizeModel({ id: "abc-123/muse-glimmer-1.5-q8", name: "abc-123/muse-glimmer-1.5-q8" })?.name, "muse-glimmer-1.5-q8");
    assert.equal(normalizeModel({ id: "abc-123/muse-glimmer-1.5-q8" })?.name, "muse-glimmer-1.5-q8");
    assert.equal(normalizeModel({ id: "gpt-6-sol", name: "gpt-6-sol" })?.name, "gpt-6-sol");
  });

  it("rejects unknown models, policy-disabled models, and unavailable Auto tiers", () => {
    const unknown = resolveModelSelection(catalog, {}, { model: "gpt-5.4" });
    assert.ok(!unknown.ok);
    assert.match(unknown.error, /isn't available/);

    const blocked = resolveModelSelection(catalog, {}, { model: "blocked-model" });
    assert.ok(!blocked.ok);
    assert.match(blocked.error, /Blocked isn't available to you/);

    const withTerms = resolveModelSelection(
      { ...catalog, models: catalog.models.map((m) => (m.id === "blocked-model" ? { ...m, policyTerms: "Ask your admin." } : m)) },
      {},
      { model: "blocked-model" }
    );
    assert.ok(!withTerms.ok);
    assert.equal(withTerms.error, "Ask your admin.", "the service's own explanation is shown");

    const badTier = resolveModelSelection(catalog, {}, { model: "auto", autoTier: "nonexistent" });
    assert.ok(!badTier.ok);

    const disabledTier = resolveModelSelection(catalog, {}, { model: "auto", autoTier: "retired-tier" });
    assert.ok(!disabledTier.ok);
    assert.match(disabledTier.error, /isn't available right now/);
  });

  it("rejects confirmed-empty and stale catalogs rather than bypassing validation", () => {
    const empty = normalizeDesktopCatalog({ models: [] });
    for (const model of ["auto", "withdrawn-model"]) {
      assert.equal(resolveModelSelection(empty, {}, { model }).ok, false);
    }
    const stale = resolveModelSelection({ ...catalog, stale: true }, {}, { model: "claude-opus-5.5" });
    assert.ok(!stale.ok);
    assert.match(stale.error, /couldn't confirm/);
  });

  it("passes selections through when no catalog is available", () => {
    const result = resolveModelSelection(null, { reasoningEffort: "max" }, { model: "some-new-model" });
    assert.ok(result.ok);
    assert.deepEqual(result.selection, { model: "some-new-model", reasoningEffort: "max", contextTier: "default" });
  });
});

// The live account catalog's shape (ids, names, picker categories), in the order the service sends it.
const LIVE_MODELS: Array<[string, string, string]> = [
  ["claude-sonnet-5.5", "Claude Sonnet 5.5", "versatile"],
  ["claude-sonnet-5", "Claude Sonnet 5", "versatile"],
  ["claude-opus-5.5", "Claude Opus 5.5", "powerful"],
  ["claude-haiku-5.5", "Claude Haiku 5.5", "lightweight"],
  ["claude-haiku-4.5", "Claude Haiku 4.5", "lightweight"],
  ["gpt-6.1-sol", "GPT-6.1 Sol", "powerful"],
  ["gpt-6-sol", "GPT-6 Sol", "powerful"],
  ["gpt-6-luna", "GPT-6 Luna", "lightweight"],
  ["gpt-6-astra", "GPT-6 Astra", "powerful"],
  ["gpt-5.6-sol", "GPT-5.6 Sol", "powerful"],
  ["gpt-5.6-sol-fast", "GPT-5.6 Sol Fast (Internal only)", "powerful"],
  ["gpt-5.6-terra", "GPT-5.6 Terra", "versatile"],
  ["gpt-5.6-luna", "GPT-5.6 Luna", "lightweight"],
  ["gpt-5.3-codex", "GPT-5.3-Codex", "powerful"],
  ["mai-code-1.1-flash", "MAI-Code-1.1-Flash", "lightweight"],
  ["gemini-4-argon", "Gemini 4 Argon", "powerful"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash", "versatile"],
  ["grok-4.7", "Grok 4.7", "versatile"],
  ["grok-4.6", "Grok 4.6", "versatile"],
  ["gpt-6.1-terra", "GPT-6.1 Terra", "versatile"],
  ["mai-code-2-flash", "MAI-Code-2-Flash", "lightweight"],
];

const liveReply = {
  type: "models_list",
  models: [
    { id: "auto", name: "Auto", capabilities: {}, billing: { discountPercent: 10 } },
    ...LIVE_MODELS.map(([id, name, category]) => ({
      id,
      name,
      modelPickerCategory: category,
      policy: { state: "enabled", terms: "" },
      supportedReasoningEfforts: id === "gpt-6-sol" ? ["none", "low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high"],
      capabilities: { limits: { max_context_window_tokens: 1000000, max_output_tokens: 128000 } },
      billing:
        id === "claude-opus-5.5"
          ? { tokenPrices: { contextMax: 200000, longContext: { contextMax: 1000000 } } }
          : id === "claude-haiku-4.5"
            ? { tokenPrices: { contextMax: 200000 } }
            : {},
    })),
    { id: "gpt-9-preview", name: "GPT-9 Preview", modelPickerCategory: "powerful", policy: { state: "disabled", terms: "Ask an admin." } },
  ],
  auto_tiers: desktopReply.auto_tiers,
};

describe("model picker catalog coverage", () => {
  const live = normalizeDesktopCatalog(liveReply);
  const prefs = {
    recentModels: ["claude-opus-5.5", "mai-code-2-flash", "gemini-4-argon", "gpt-6.1-sol"],
    effortByModel: {},
    contextTierByModel: {},
    experiments: ["dynamic_auto_tiers"],
  };

  it("includes every offered model once without a model-specific allowlist", () => {
    const picker = buildModelPicker(live, { prefs });
    assert.deepEqual([...picker.featured, ...picker.more].sort(), LIVE_MODELS.map(([id]) => id).sort());
    assert.deepEqual(picker.disabled, [{ id: "gpt-9-preview", reason: "Ask an admin." }]);
    assert.deepEqual(picker.recent, ["claude-opus-5.5", "mai-code-2-flash", "gemini-4-argon"]);
    assert.equal(live.models.find((m) => m.id === "gpt-5.6-sol-fast")!.name, "GPT-5.6 Sol Fast");
  });

  it("lifts the session's model to the top list, as the desktop does", () => {
    const picker = buildModelPicker(live, { prefs, selectedModel: "grok-4.6" });
    assert.ok(picker.featured.includes("grok-4.6"));
    assert.ok(!picker.more.includes("grok-4.6"));
  });

  it("lists every published Copilot Fusion level, disabled ones too, and hidden ones only while in use", () => {
    const picker = buildModelPicker(live, { prefs });
    assert.equal(picker.autoLabel, "Copilot Fusion");
    assert.deepEqual(picker.autoTiers, ["balance", "hydrafusion", "hydrafusion-max", "retired-tier"]);
    assert.equal(picker.defaultAutoTier, "balance");
    assert.deepEqual(listedAutoTiers(live, "fast").map((t) => t.id), ["balance", "hydrafusion", "hydrafusion-max", "retired-tier", "fast"]);

    const changed = normalizeDesktopCatalog({
      ...liveReply,
      auto_tiers: {
        defaultTier: "hydrafusion",
        tiers: [
          { id: "hydrafusion", displayName: "High", type: "fusion", status: { enabled: true } },
          { id: "hydrafusion-ultra", displayName: "Ultra", type: "fusion", status: { enabled: true } },
        ],
      },
    });
    const next = buildModelPicker(changed, { prefs });
    assert.deepEqual(next.autoTiers, ["hydrafusion", "hydrafusion-ultra"], "new levels appear as soon as they're published");
    assert.equal(next.defaultAutoTier, "hydrafusion");
    assert.equal(buildModelPicker(live, { prefs: { ...prefs, experiments: [] } }).autoLabel, "Auto");
  });

  it("shows the desktop's context window labels and only offers a choice for a distinct long tier", () => {
    const opus = live.models.find((m) => m.id === "claude-opus-5.5")!;
    assert.deepEqual(opus.contextTiers?.map((t) => [t.id, t.contextLabel]), [["default", "328K"], ["long_context", "1.1M"]]);
    assert.equal(contextSizeLabel(1_128_000), "1.1M");
    const haiku = live.models.find((m) => m.id === "claude-haiku-4.5")!;
    assert.deepEqual(haiku.contextTiers ?? [], []);
  });

  it("follows the desktop's effort rules and labels", () => {
    assert.equal(effortLabel("xhigh"), "Extra High");
    assert.equal(defaultEffortFor({ efforts: ["low", "medium", "high"] }), "medium");
    assert.equal(defaultEffortFor({ efforts: ["none", "low", "high"] }), "low");

    const fromAuto = resolveModelSelection(live, { model: "auto", autoTier: "balance" }, { model: "gemini-4-argon" });
    assert.ok(fromAuto.ok);
    assert.equal(fromAuto.selection.reasoningEffort, "medium");

    const tie = resolveModelSelection(live, { model: "gpt-6-sol" }, { reasoningEffort: "minimal" });
    assert.ok(tie.ok);
    assert.equal(tie.selection.reasoningEffort, "low", "an equally close effort goes to the stronger one");

    const remembered = resolveModelSelection(live, {}, { model: "gpt-6-sol" }, { effortByModel: { "gpt-6-sol": "xhigh" } });
    assert.ok(remembered.ok);
    assert.equal(remembered.selection.reasoningEffort, "xhigh");
  });

  it("honors revised capabilities even for models that used to have fixed overrides", () => {
    for (const id of ["claude-opus-4.7", "kimi-k3", "new-vendor-next"]) {
      const offered = normalizeDesktopCatalog({ models: [{
        id, name: "Updated model", supportedReasoningEfforts: ["low", "future-effort"],
        defaultReasoningEffort: "future-effort", supportedContextTiers: ["default", "extended-next"],
      }] });
      const model = offered.models[0];
      assert.deepEqual(model.efforts, ["low", "future-effort"]);
      assert.equal(model.defaultEffort, "future-effort");
      assert.deepEqual(model.contextTiers?.map((t) => t.id), ["default", "extended-next"]);
      const selection = resolveModelSelection(offered, {}, { model: id, contextTier: "extended-next" });
      assert.ok(selection.ok);
      assert.equal(selection.selection.contextTier, "extended-next");
      assert.equal(selection.selection.reasoningEffort, "future-effort");
      assert.equal(resolveModelSelection(offered, {}, { model: id, contextTier: "invented" }).ok, false);
    }
  });

  it("prefers session-published capabilities and policy over account-wide cached details", () => {
    const session = applySessionModels(live, { models: [{
      id: "claude-opus-5.5", name: "Session offering", supportedReasoningEfforts: [],
      supportedContextTiers: [], modelPickerCategory: "lightweight",
    }, {
      id: "gpt-9-preview", name: "Session-enabled model", policy: { state: "enabled" },
      supportedReasoningEfforts: ["future-effort"],
    }] });
    assert.deepEqual(session.models[0].efforts, []);
    assert.deepEqual(session.models[0].contextTiers, []);
    assert.equal(session.models[0].name, "Session offering");
    assert.equal(session.models[0].category, "lightweight");
    assert.equal(session.models[1].enabled, true);
    assert.equal(session.models[1].policyTerms, undefined);
    const abbreviated = applySessionModels(live, { models: [{ id: "gpt-9-preview" }] });
    assert.equal(abbreviated.models[0].enabled, false, "omitted policy inherits the account's restriction");
    assert.equal(abbreviated.models[0].policyTerms, "Ask an admin.");
  });

  it("inherits omitted session pricing without losing context options, while honoring changed limits", () => {
    const account = normalizeDesktopCatalog({ models: [{
      id: "context-model", name: "Context model",
      capabilities: { limits: { max_context_window_tokens: 1000000, max_output_tokens: 128000 } },
      billing: { tokenPrices: { contextMax: 200000, longContext: { contextMax: 1000000 } } },
    }] });
    const abbreviated = {
      id: "context-model", name: "Context model", billing: {},
      capabilities: { limits: { max_context_window_tokens: 1000000, max_output_tokens: 128000 } },
    };
    const session = applySessionModels(account, { models: [abbreviated] });
    assert.deepEqual(session.models[0].contextTiers, account.models[0].contextTiers);
    const revised = applySessionModels(account, { models: [{
      ...abbreviated, capabilities: { limits: { max_output_tokens: 256000 } },
    }] });
    assert.deepEqual(revised.models[0].contextTiers?.map((t) => t.contextLabel), ["456K", "1.3M"]);
    const withdrawn = applySessionModels(account, { models: [{ ...abbreviated, billing: { tokenPrices: {} } }] });
    assert.deepEqual(withdrawn.models[0].contextTiers, [], "explicitly removed prices aren't filled back in");
  });

  it("publishes AI credit rates per 1M tokens, splitting long context only when it's priced differently", () => {
    const priced = normalizeDesktopCatalog({ models: [
      { id: "flat", name: "Flat", billing: { tokenPrices: {
        batchSize: 1000000, inputPrice: 200, outputPrice: 1000, cachePrice: 10, cacheReadPrice: 99,
        cacheWritePrice: 250, cacheWrite1hPrice: 400, contextMax: 200000,
        longContext: { inputPrice: 200, outputPrice: 1000, cachePrice: 10, cacheWritePrice: 250, contextMax: 936000 },
      } } },
      { id: "tiered", name: "Tiered", billing: { tokenPrices: {
        batchSize: 1000, inputPrice: 0.01, outputPrice: 0.05, cacheReadPrice: 0.001, contextMax: 100000,
        longContext: { inputPrice: 0.05, outputPrice: 0.25, cacheReadPrice: 0.005, contextMax: 1000000 },
      } } },
      { id: "free", name: "Free", billing: { tokenPrices: { batchSize: 0, inputPrice: 0, outputPrice: 0, cachePrice: 0 } } },
      { id: "context-only", name: "Context only", billing: { tokenPrices: { contextMax: 200000, longContext: { contextMax: 1000000 } } } },
      { id: "unpriced", name: "Unpriced" },
    ] });
    const pricing = (id: string) => priced.models.find((m) => m.id === id)!.pricing;
    assert.deepEqual(pricing("flat"), [
      { id: "default", label: "Default context", input: 200, cachedInput: 10, cacheWrite: 250, output: 1000 },
    ], "matching long-context rates collapse into one row; the 1-hour cache write isn't a listed rate");
    assert.deepEqual(pricing("tiered"), [
      { id: "default", label: "Default context", threshold: 100000, input: 10, cachedInput: 1, output: 50 },
      { id: "long_context", label: "Long context", threshold: 100000, input: 50, cachedInput: 5, output: 250 },
    ]);
    assert.deepEqual(pricing("free"), [{ id: "default", label: "Default context", input: 0, cachedInput: 0, output: 0 }]);
    assert.equal(pricing("context-only"), undefined);
    assert.equal(pricing("unpriced"), undefined);
  });

  it("keeps account rates when a session abbreviates billing, and drops them when it withdraws prices", () => {
    const account = normalizeDesktopCatalog({ models: [{
      id: "priced", name: "Priced", billing: { tokenPrices: { batchSize: 1000000, inputPrice: 100, outputPrice: 500 } },
    }] });
    const kept = applySessionModels(account, { models: [{ id: "priced", name: "Priced", billing: {} }] });
    assert.deepEqual(kept.models[0].pricing, account.models[0].pricing);
    const revised = applySessionModels(account, { models: [{
      id: "priced", name: "Priced", billing: { tokenPrices: { batchSize: 1000000, inputPrice: 120, outputPrice: 600 } },
    }] });
    assert.deepEqual(revised.models[0].pricing?.map((t) => [t.input, t.output]), [[120, 600]]);
    const withdrawn = applySessionModels(account, { models: [{ id: "priced", name: "Priced", billing: { tokenPrices: {} } }] });
    assert.equal(withdrawn.models[0].pricing, undefined);
  });

  it("lists new visible routing kinds without a fixed tier-name or execution-kind whitelist", () => {
    const next = normalizeDesktopCatalog({ models: [], auto_tiers: { defaultTier: "new-routing", tiers: [
      { id: "new-routing", displayName: "New routing", type: "next-generation", status: { pickerVisible: true } },
      { id: "hidden", type: "next-generation", status: { pickerVisible: false } },
    ] } });
    assert.deepEqual(buildModelPicker(next).autoTiers, ["new-routing"]);
    assert.equal(buildModelPicker(next).defaultAutoTier, "new-routing");
  });
});
