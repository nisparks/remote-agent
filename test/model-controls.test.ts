import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import type { SessionMode } from "../src/types.js";
import {
  buildModelPicker,
  normalizeDesktopCatalog,
  resolveModelSelection,
  type DesktopModelPreferences,
  type ModelCatalog,
  type ModelSelection,
} from "../src/model-catalog.js";

const source = fs.readFileSync(new URL("../src/public/app.js", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../src/public/index.html", import.meta.url), "utf8");
const catalog = normalizeDesktopCatalog({
  models: [
    { id: "auto", name: "Auto", billing: { discountPercent: 10 } },
    {
      id: "manual-model", name: "Manual Model",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
      billing: { tokenPrices: { contextMax: 200000, longContext: { contextMax: 1000000 } } },
    },
    { id: "mai-code-2-flash", name: "MAI-Code-2-Flash" },
    { id: "older-model", name: "Older Model", modelPickerCategory: "lightweight" },
    { id: "blocked-model", name: "Blocked Model", policy: { state: "disabled", terms: "Ask an admin." } },
  ],
  auto_tiers: {
    defaultTier: "balance",
    tiers: [
      { id: "balance", displayName: "Standard", type: "auto" },
      { id: "hydrafusion", displayName: "High", type: "fusion" },
      { id: "hydrafusion-max", displayName: "Max", type: "fusion" },
      { id: "fast", displayName: "Fast", type: "auto", status: { pickerVisible: false } },
    ],
  },
});
const manual: ModelSelection = { model: "manual-model", reasoningEffort: "xhigh", contextTier: "long_context" };
type Session = ModelSelection & { id?: string; mode?: SessionMode; isRunning?: boolean; pendingModel?: ModelSelection & { switching?: boolean } };
type ConfigPatch = ModelSelection & { mode?: SessionMode; prompt?: string; deliveryMode?: string; attachments?: unknown[] };
type HarnessOptions = { prefs?: Partial<DesktopModelPreferences>; layout?: boolean; liveLoaders?: boolean };

class Element {
  innerHTML = "";
  textContent = "";
  value = "";
  disabled = false;
  hidden = false;
  title = "";
  focused = false;
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, Array<(event: { target: Element }) => unknown>>();
  classList = {
    toggle: (name: string, value: boolean) => value ? this.classes.add(name) : this.classes.delete(name),
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
  };
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  addEventListener(name: string, fn: (event: { target: Element }) => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), fn]);
  }
  focus() { this.focused = true; }
  async dispatch(name: string, value?: string, target: Element = this) {
    if (value !== undefined) this.value = value;
    for (const fn of this.listeners.get(name) || []) await fn({ target });
  }
}

function harness(initial: Session = manual, modelCatalog = catalog, options: HarnessOptions = {}) {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  const calls: ConfigPatch[] = [];
  const requests: Array<{ url: string; body: ConfigPatch }> = [];
  const toasts: string[] = [];
  let applied: ModelSelection = { ...initial };
  // As the server sends it: the catalog with the desktop picker's layout (older desktops send none).
  const served = (c: ModelCatalog) =>
    options.layout === false ? c : { ...c, picker: buildModelPicker(c, { prefs: options.prefs }) };
  const control = {
    fetch: async (_url: string): Promise<unknown> => served(modelCatalog),
    respond: async (patch: ConfigPatch): Promise<Record<string, unknown>> => {
      if (patch.mode) return { ok: true, mode: patch.mode };
      if (patch.prompt) return { ok: true, confirmed: true };
      const result = resolveModelSelection(modelCatalog, applied, patch);
      if (!result.ok) throw new Error(result.error);
      applied = result.selection;
      return { ok: true, ...result.selection };
    },
  };
  const context = vm.createContext({
    localStorage: { getItem: () => null },
    window: { addEventListener() {}, history: { state: null, pushState() {}, back() {} } },
    console: { warn() {}, error() {} },
    document: {
      get activeElement() { return [...elements.values()].find((element) => element.focused) || null; },
      getElementById: (id: string) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    testRequest: async (url: string, options?: { body: ConfigPatch }) => {
      if (!options?.body) return control.fetch(url);
      const patch = JSON.parse(JSON.stringify(options.body)) as ConfigPatch;
      calls.push(patch);
      requests.push({ url, body: patch });
      return control.respond(patch);
    },
    testToast: (message: string) => toasts.push(message),
  });
  assert.match(source, /\ninit\(\);\s*$/);
  // Run the real controls and event handlers without bootstrapping network access or other app views.
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, "") + `
    apiFetch = testRequest;
    showToast = testToast;
    renderSessionHeader = () => { renderModelControls(); renderSessionModeControl(); renderStopControl(); };
    scheduleActiveSessionRefresh = () => {};
    scheduleSessionsListRefresh = () => {};
    schedulePrefetchTopSessions = () => {};
    renderTurns = () => {};
    renderStagedAttachments = () => {};
    ${options.liveLoaders ? "" : "loadSessionModelCatalog = async () => {}; loadModelCatalog = async () => {};"}
    setupEventListeners();
  `, context);
  const picker = vm.runInContext(`({
    select(session, sessionId = "session-one", host = null) {
      state.activeSession = { ...session, id: sessionId };
      state.activeSessionId = sessionId;
      state.activePeerId = host;
      renderSessionHeader();
    },
    catalog(catalog) { state.modelCatalog = catalog; modelCatalogHost = state.activePeerId || ""; renderModelControls(); },
    render: renderSessionHeader,
    fetchDetail() { return fetchSessionDetail(state.activeSessionId, false); },
    loadList() { return loadSessionsList(false); },
    cached() { return state.sessionCache.get(state.activeSessionId); },
    loadAccount: loadModelCatalog,
    loadSession(force) { return loadSessionModelCatalog(state.activeSessionId, force); },
    event: handleLiveWsMessage,
    async settled() {
      while (modelCatalogRequest || sessionModelCatalogLoading) {
        await Promise.all([modelCatalogRequest?.promise, sessionModelCatalogLoading?.promise]);
      }
    },
    activeCatalog: activeModelCatalog,
    formatRate: formatModelRate,
    selection() { return state.activeSession; },
    description() { return describeModelSelection(state.activeSession); }
  })`, context) as {
    select: (session: Session, id?: string, host?: string | null) => void;
    catalog: (catalog: ModelCatalog) => void;
    render: () => void;
    fetchDetail: () => Promise<void>;
    loadList: () => Promise<void>;
    cached: () => { session: Session } | undefined;
    loadAccount: (force?: boolean) => Promise<void>;
    loadSession: (force?: boolean) => Promise<void>;
    event: (event: Record<string, unknown>) => void;
    settled: () => Promise<void>;
    activeCatalog: () => ModelCatalog;
    formatRate: (credits: number | undefined, unit?: string) => string;
    selection: () => Session;
    description: () => string;
  };
  picker.catalog(served(modelCatalog));
  picker.select({ ...initial });
  return {
    ...picker, calls, requests, toasts, control,
    catalog: (c: ModelCatalog) => picker.catalog(served(c)),
    el(id: string) {
      const element = elements.get(id);
      assert.ok(element, `Missing actual HTML control: ${id}`);
      return element;
    },
  };
}

describe("confirmed mobile session modes", () => {
  it("keeps the requested mode visible during refreshes, blocks overlapping changes and confirms it explicitly", async () => {
    const ui = harness({ ...manual, mode: "interactive" });
    let finish!: (value: Record<string, unknown>) => void;
    ui.control.respond = () => new Promise((resolve) => { finish = resolve; });
    const pending = ui.el("sessionModeSelect").dispatch("change", "autopilot");
    assert.equal(ui.selection().mode, "interactive", "the requested mode is not yet confirmed");
    ui.select({ ...manual, mode: "interactive" });
    assert.equal(ui.el("sessionModeSelect").value, "autopilot");
    assert.equal(ui.el("sessionModeSelect").disabled, true);
    await ui.el("sessionModeSelect").dispatch("change", "plan");
    assert.equal(ui.calls.length, 1);
    assert.equal(ui.el("sessionModeSelect").value, "autopilot");
    ui.el("promptInput").value = "keep this draft";
    await ui.el("sendPromptBtn").dispatch("click");
    assert.equal(ui.calls.length, 1);
    assert.equal(ui.el("promptInput").value, "keep this draft");
    finish({ ok: true, mode: "autopilot" });
    await pending;
    assert.equal(ui.selection().mode, "autopilot");
    assert.equal(ui.el("sessionModeSelect").disabled, false);
    assert.deepEqual(ui.requests[0], { url: "/api/sessions/session-one/mode", body: { mode: "autopilot" } });
  });

  it("does not resend a stale dropdown mode with a message", async () => {
    const ui = harness({ ...manual, mode: "autopilot" });
    ui.el("sessionModeSelect").value = "interactive";
    ui.el("promptInput").value = "continue";
    await ui.el("sendPromptBtn").dispatch("click");
    assert.deepEqual(ui.requests[0], {
      url: "/api/sessions/session-one/message",
      body: { prompt: "continue", deliveryMode: "immediate", attachments: [] },
    });
  });

  it("does not roll back a newer mode when a model request fails", async () => {
    const ui = harness({ ...manual, mode: "interactive" });
    let rejectModel!: (error: Error) => void;
    ui.control.respond = (patch) => patch.mode
      ? Promise.resolve({ ok: true, mode: patch.mode })
      : new Promise((_, reject) => { rejectModel = reject; });
    const model = ui.el("sessionModelSelect").dispatch("change", "mai-code-2-flash");
    await ui.el("sessionModeSelect").dispatch("change", "autopilot");
    rejectModel(new Error("Model rejected"));
    await model;
    assert.equal(ui.selection().mode, "autopilot");
    assert.equal(ui.el("sessionModeSelect").value, "autopilot");
    assert.equal(ui.selection().model, manual.model);
  });

  it("rejects stale detail and inventory responses that started before mode confirmation", async () => {
    const ui = harness({ ...manual, mode: "interactive" });
    let finishDetail!: (result: unknown) => void;
    let finishList!: (result: unknown) => void;
    ui.control.fetch = (url) => new Promise((resolve) => {
      if (url === "/api/sessions") finishList = resolve;
      else finishDetail = resolve;
    });
    const detail = ui.fetchDetail();
    const list = ui.loadList();
    await ui.el("sessionModeSelect").dispatch("change", "autopilot");
    finishDetail({ session: { id: "session-one", mode: "interactive" } });
    finishList({ sessions: [{ id: "session-one", mode: "interactive" }] });
    await Promise.all([detail, list]);
    assert.equal(ui.selection().mode, "autopilot");
    assert.equal(ui.cached(), undefined, "the stale response must not be cached for a later selection");
  });

  it("honors a newer native change instead of pinning autopilot after the HTTP reply", async () => {
    const ui = harness({ ...manual, mode: "interactive" });
    let finish!: (result: Record<string, unknown>) => void;
    ui.control.respond = () => new Promise((resolve) => { finish = resolve; });
    const pending = ui.el("sessionModeSelect").dispatch("change", "autopilot");
    ui.event({ type: "session_mode_updated", sessionId: "session-one", mode: "autopilot" });
    ui.event({ type: "session_mode_updated", sessionId: "session-one", mode: "plan" });
    finish({ ok: true, mode: "autopilot" });
    await pending;
    assert.equal(ui.selection().mode, "plan");
    assert.equal(ui.el("sessionModeSelect").value, "plan");
  });

  it("keeps failure visible and never applies an old desktop's response to the newly selected desktop", async () => {
    const ui = harness({ ...manual, mode: "interactive" });
    ui.control.respond = async () => ({ ok: false });
    await ui.el("sessionModeSelect").dispatch("change", "autopilot");
    assert.equal(ui.selection().mode, "interactive");
    assert.match(ui.toasts.at(-1)!, /did not confirm/);
    let finish!: (result: Record<string, unknown>) => void;
    ui.control.respond = () => new Promise((resolve) => { finish = resolve; });
    const pending = ui.el("sessionModeSelect").dispatch("change", "autopilot");
    ui.select({ ...manual, mode: "plan" }, "session-one", "other-desktop");
    finish({ ok: true, mode: "autopilot" });
    await pending;
    assert.equal(ui.selection().mode, "plan");
    assert.equal(ui.el("sessionModeSelect").value, "plan");
  });
});

describe("mobile Copilot Fusion controls", () => {
  it("exposes Fusion while a named model is selected, including MAI models", () => {
    const ui = harness();
    assert.equal(ui.el("sessionFusionToggle").style.display, "");
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "false");
    assert.match(ui.el("sessionModelSelect").innerHTML, /Copilot Fusion/);
    assert.match(ui.el("sessionModelSelect").innerHTML, /MAI-Code-2-Flash/);
    assert.doesNotMatch(ui.el("sessionModelSelect").innerHTML, /10% off/);
    assert.equal(ui.el("sessionAutoTierControl").style.display, "none");
    assert.equal(ui.el("sessionEffortSelect").style.display, "");
    assert.equal(ui.el("sessionContextTierSelect").value, "long_context");
  });

  it("shows Standard, High and Max as Fusion effort levels, not model reasoning", () => {
    for (const tier of catalog.autoTiers.slice(0, 3)) {
      const ui = harness({ model: "auto", autoTier: tier.id });
      assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "true");
      assert.equal(ui.el("sessionAutoTierControl").style.display, "");
      assert.equal(ui.el("sessionAutoTierSelect").value, tier.id);
      for (const name of ["Standard", "High", "Max"]) assert.match(ui.el("sessionAutoTierSelect").innerHTML, new RegExp(name));
      assert.doesNotMatch(ui.el("sessionAutoTierSelect").innerHTML, /Fast/);
      assert.equal(ui.el("sessionEffortSelect").style.display, "none");
      assert.equal(ui.el("sessionContextTierSelect").style.display, "none");
      assert.equal(ui.description(), `Copilot Fusion · ${tier.name}`);
    }
  });

  it("uses the published default, switches every level, and restores manual effort and context", async () => {
    const ui = harness();
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.deepEqual(ui.calls.at(-1), { model: "auto", autoTier: "balance" });
    for (const autoTier of ["balance", "hydrafusion", "hydrafusion-max"]) {
      await ui.el("sessionAutoTierSelect").dispatch("change", autoTier);
      assert.deepEqual(ui.calls.at(-1), { model: "auto", autoTier });
    }
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.deepEqual(ui.calls.at(-1), manual);
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "false");
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.deepEqual(ui.calls.at(-1), { model: "auto", autoTier: "hydrafusion-max" });
  });

  it("shows queued Fusion choices and can replace them with the prior manual selection", async () => {
    const ui = harness();
    ui.control.respond = async (patch) => ({ ok: true, ...patch, queued: true });
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.equal(ui.selection().model, manual.model);
    assert.equal(ui.selection().pendingModel?.autoTier, "balance");
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "true");
    assert.ok(ui.el("sessionFusionToggle").classes.has("pending"));
    await ui.el("sessionAutoTierSelect").dispatch("change", "hydrafusion-max");
    assert.equal(ui.el("sessionAutoTierSelect").value, "hydrafusion-max");
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.deepEqual(ui.calls.at(-1), manual);
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "false");
  });

  it("keeps controls locked across redraws, then restores the selection after a failed request", async () => {
    const ui = harness();
    let rejectRequest: (error: Error) => void = () => assert.fail("request never started");
    ui.control.respond = () => new Promise((_, reject) => { rejectRequest = reject; });
    const request = ui.el("sessionFusionToggle").dispatch("click");
    ui.render();
    assert.equal(ui.el("sessionFusionToggle").disabled, true);
    assert.equal(ui.el("sessionAutoTierSelect").disabled, true);
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.equal(ui.calls.length, 1);
    rejectRequest(new Error("Desktop refused the change"));
    await request;
    assert.equal(ui.el("sessionFusionToggle").disabled, false);
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "false");
    assert.equal(ui.el("sessionContextTierSelect").value, "long_context");
    assert.match(ui.toasts.at(-1)!, /Desktop refused/);
  });

  it("keeps the requested model visible through refreshes and ignores detail older than its confirmation", async () => {
    const ui = harness();
    let confirm!: (result: Record<string, unknown>) => void;
    let finishDetail!: (result: unknown) => void;
    ui.control.respond = () => new Promise((resolve) => { confirm = resolve; });
    ui.control.fetch = () => new Promise((resolve) => { finishDetail = resolve; });
    const picker = ui.el("sessionModelSelect");
    const changing = picker.dispatch("change", "older-model");
    assert.equal(ui.selection().model, manual.model, "the session still runs its confirmed model");
    ui.select(manual);
    assert.equal(picker.value, "older-model");
    assert.equal(picker.disabled, true);
    assert.match(ui.el("sessionModelCatalogStatus").textContent, /switching/i);
    ui.el("promptInput").value = "wait for the new model";
    await ui.el("sendPromptBtn").dispatch("click");
    assert.equal(ui.requests.length, 1);
    assert.equal(ui.el("promptInput").value, "wait for the new model");
    const detail = ui.fetchDetail();
    confirm({ ok: true, model: "older-model", contextTier: "default" });
    await changing;
    finishDetail({ session: { id: "session-one", ...manual } });
    await detail;
    assert.equal(ui.selection().model, "older-model");
    assert.equal(picker.value, "older-model");
    assert.equal(picker.disabled, false);
    assert.equal(ui.cached(), undefined);
  });

  it("unlocks the original model on a late refusal even if a refresh already showed the switch", async () => {
    const ui = harness({ ...manual, pendingModel: { model: "older-model", switching: true } });
    const picker = ui.el("sessionModelSelect");
    assert.equal(picker.disabled, true);
    ui.event({ type: "model_switch_failed", sessionId: "session-one", error: "Cancelled by the runtime" });
    assert.equal(picker.disabled, false);
    assert.equal(picker.value, manual.model);
    assert.match(ui.toasts.at(-1)!, /Cancelled by the runtime/);
  });

  it("keeps Stop pending for the root only and separates idle from a queued model change", async () => {
    const ui = harness({ ...manual, isRunning: true, pendingModel: { model: "older-model" } });
    const button = ui.el("abortSessionBtn");
    const status = ui.el("sessionModelCatalogStatus");
    const idle = (agentId?: string) => ui.event({ type: "session_event", sessionId: "session-one", event: { type: "session.idle", agentId } });
    let finish!: (result: unknown) => void;
    let stops = 0;
    ui.control.fetch = (url) => {
      assert.equal(url, "/api/sessions/session-one/abort");
      stops++;
      return new Promise((resolve) => { finish = resolve; });
    };
    assert.equal(status.textContent, "Applies after this turn");
    const request = button.dispatch("click");
    ui.render();
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /Stopping/);
    await button.dispatch("click");
    assert.equal(stops, 1);
    idle("child");
    assert.equal(ui.selection().isRunning, true);
    idle();
    assert.match(status.textContent, /Waiting for Desktop/);
    finish({ ok: true });
    await request;
    assert.equal(button.style.display, "none");
    assert.match(ui.toasts.at(-1)!, /stopped/);
    assert.equal(ui.el("sessionModelSelect").value, "older-model");
    assert.equal(ui.selection().model, manual.model);
  });

  it("keeps Stop available on refusal without leaking delayed errors to a different desktop", async () => {
    const running = { ...manual, isRunning: true };
    const ui = harness(running);
    const stop = ui.el("abortSessionBtn");
    ui.control.fetch = async () => ({ ok: false });
    await stop.dispatch("click");
    assert.match(ui.toasts[0], /didn't accept/);
    assert.equal(stop.disabled, false);
    assert.equal(stop.style.display, "inline-flex");
    ui.control.fetch = async () => { throw new Error("Disconnected"); };
    const pending = stop.dispatch("click");
    ui.select(running, "session-one", "other");
    assert.equal(stop.disabled, false);
    await pending;
    assert.equal(ui.toasts.length, 1);
  });

  it("doesn't guess a manual model when opening a session on Fusion", async () => {
    const ui = harness({ model: "auto", autoTier: "balance" });
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.equal(ui.calls.length, 0);
    assert.equal(ui.el("sessionModelSelect").focused, true);
    assert.match(ui.toasts.at(-1)!, /Choose a model/);
    await ui.el("sessionModelSelect").dispatch("change", "mai-code-2-flash");
    assert.equal(ui.selection().model, "mai-code-2-flash");
    assert.equal(ui.el("sessionFusionToggle").attributes.get("aria-checked"), "false");
  });

  it("keeps remembered models separate by session and desktop", async () => {
    const ui = harness();
    await ui.el("sessionFusionToggle").dispatch("click");
    ui.select({ model: "auto", autoTier: "balance" }, "session-two");
    await ui.el("sessionFusionToggle").dispatch("click");
    ui.select({ model: "auto", autoTier: "balance" }, "session-one", "other-desktop");
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.equal(ui.calls.length, 1, "neither session inherits another session's manual model");
  });

  it("doesn't apply an in-flight response to a different desktop's matching session ID", async () => {
    const ui = harness();
    let finish: (result: Record<string, unknown>) => void = () => assert.fail("request never started");
    ui.control.respond = () => new Promise((resolve) => { finish = resolve; });
    const request = ui.el("sessionFusionToggle").dispatch("click");
    ui.select({ model: "mai-code-2-flash" }, "session-one", "other-desktop");
    finish({ ok: true, model: "auto", autoTier: "balance" });
    await request;
    assert.equal(ui.selection().model, "mai-code-2-flash");
    assert.equal(ui.toasts.length, 0);
  });

  it("retains unknown and currently hidden levels without claiming the default is selected", () => {
    const ui = harness({ model: "auto" });
    assert.equal(ui.el("sessionAutoTierSelect").value, "");
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /Level\?/);
    ui.select({ model: "auto", autoTier: "fast" });
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /Fast/);
    ui.select({ model: "auto", autoTier: "future-tier" });
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /future-tier/);
  });

  it("retains plain Auto for sessions without Fusion and respects policy", () => {
    const ui = harness({ model: "auto" }, { ...catalog, autoTiers: [] });
    assert.equal(ui.el("sessionFusionToggle").style.display, "none");
    assert.equal(ui.el("sessionAutoTierControl").style.display, "none");
    assert.equal(ui.description(), "Auto");
    ui.catalog({ ...catalog, autoTiers: catalog.autoTiers.map((t) => ({ ...t, enabled: false })) });
    ui.select(manual);
    assert.equal(ui.el("sessionFusionToggle").disabled, true);
    ui.catalog({ ...catalog, models: catalog.models.map((m) => ({ ...m, enabled: m.id !== "auto" })) });
    assert.equal(ui.el("sessionFusionToggle").disabled, true);
  });

  it("can turn on plain Copilot Fusion for a session that publishes no levels", async () => {
    const ui = harness(manual, { ...catalog, autoTiers: [] }, { prefs: { experiments: ["dynamic_auto_tiers"] } });
    const toggle = ui.el("sessionFusionToggle");
    assert.equal(toggle.style.display, "");
    assert.equal(toggle.disabled, false);
    await toggle.dispatch("click");
    assert.deepEqual(ui.calls.at(-1), { model: "auto" });
  });

  it("lists models in the desktop's sections: featured, More models, and Disabled models", () => {
    const ui = harness(manual, catalog, { prefs: { recentModels: ["mai-code-2-flash"] } });
    const select = ui.el("sessionModelSelect").innerHTML;
    const more = select.indexOf('<optgroup label="More models">');
    const disabled = select.indexOf('<optgroup label="Disabled models">');
    assert.ok(select.indexOf("Copilot Fusion") < select.indexOf("MAI-Code-2-Flash"));
    assert.ok(select.indexOf("MAI-Code-2-Flash") < more, "recent models are featured");
    assert.ok(more < select.indexOf("Older Model") && select.indexOf("Older Model") < disabled);
    assert.match(select.slice(disabled), /value="blocked-model" disabled title="Ask an admin\."/);
    assert.equal(ui.el("sessionModelSelect").value, "manual-model");
  });

  it("hands Fusion back to the desktop's latest model when the session has no manual choice", async () => {
    const ui = harness({ model: "auto", autoTier: "balance" }, catalog, { prefs: { recentModels: ["blocked-model", "mai-code-2-flash"] } });
    await ui.el("sessionFusionToggle").dispatch("click");
    assert.deepEqual(ui.calls.at(-1), { model: "mai-code-2-flash" });
  });

  it("shows unavailable Fusion levels as disabled with the service's reason", () => {
    const limited = {
      ...catalog,
      autoTiers: catalog.autoTiers.map((t) => (t.id === "hydrafusion-max" ? { ...t, enabled: false, statusMessage: "Upgrade to use Max." } : t)),
    };
    const ui = harness({ model: "auto", autoTier: "balance" }, limited);
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /value="hydrafusion-max" disabled title="Upgrade to use Max\.">Max \(not available\)/);
  });

  it("labels context windows and efforts as the desktop does", () => {
    const ui = harness();
    assert.match(ui.el("sessionContextTierSelect").innerHTML, /200K context.*1M context/);
    assert.match(ui.el("sessionEffortSelect").innerHTML, /Extra High/);
    assert.equal(ui.description(), "Manual Model · Extra High · 1M context");
  });

  it("still renders catalogs from desktops that send no picker layout", () => {
    const ui = harness(manual, catalog, { layout: false });
    const select = ui.el("sessionModelSelect").innerHTML;
    assert.match(select, /Older Model/);
    assert.match(select, /<optgroup label="Disabled models">.*Blocked Model/);
    assert.equal(ui.el("sessionModelSelect").value, "manual-model");
  });

  it("refreshes rendered models and all options when an offering is changed, not just its fixture", async () => {
    const ui = harness({ model: "auto", autoTier: "balance" }, catalog, { liveLoaders: true });
    const changed = normalizeDesktopCatalog({
      models: [
        { id: "auto", name: "Auto" },
        { id: "new-provider-next", name: "New offering", supportedReasoningEfforts: ["low", "future-effort"],
          supportedContextTiers: ["default", "extended-next"] },
        { id: "blocked-next", name: "Disabled offering", policy: { state: "disabled", terms: "Policy changed." } },
      ],
      auto_tiers: { defaultTier: "fusion-next", tiers: [
        { id: "fusion-next", type: "fusion", displayName: "New effort level" },
        { id: "hidden-next", type: "fusion", displayName: "Hidden", status: { pickerVisible: false } },
      ] },
    });
    const served = { ...changed, picker: buildModelPicker(changed) };
    ui.control.fetch = async () => served;
    ui.event({ type: "models_updated" });
    await ui.settled();
    const models = ui.el("sessionModelSelect").innerHTML;
    assert.match(models, /New offering/);
    assert.match(models, /value="blocked-next" disabled title="Policy changed\."/);
    assert.doesNotMatch(models, /manual-model|mai-code-2-flash|older-model/);
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /New effort level/);
    assert.doesNotMatch(ui.el("sessionAutoTierSelect").innerHTML, /hidden-next|hydrafusion/);
    assert.match(ui.el("sessionAutoTierSelect").innerHTML, /value="balance" disabled.*not offered/);
    ui.select({ model: "new-provider-next", reasoningEffort: "future-effort", contextTier: "extended-next" });
    assert.match(ui.el("sessionEffortSelect").innerHTML, /future-effort/);
    assert.match(ui.el("sessionContextTierSelect").innerHTML, /extended-next/);
    assert.equal(ui.el("sessionContextTierSelect").value, "extended-next");
  });

  it("doesn't lose a change notification while a session catalog request is in flight", async () => {
    const ui = harness(manual, catalog, { liveLoaders: true });
    let finishOld: (result: ModelCatalog) => void = () => assert.fail("request not started");
    const changed = { ...catalog, models: [...catalog.models, { id: "just-added", name: "Just added", enabled: true, efforts: [] }] };
    let sessionReads = 0;
    ui.control.fetch = (url) => {
      if (url.includes("/sessions/") && ++sessionReads === 1) return new Promise((resolve) => { finishOld = resolve; });
      return Promise.resolve(changed);
    };
    const pending = ui.loadSession(true);
    ui.event({ type: "models_updated", sessionId: "session-one" });
    finishOld(catalog);
    await pending;
    await ui.settled();
    assert.equal(sessionReads, 2, "notification forces another read instead of using the old response");
    assert.match(ui.el("sessionModelSelect").innerHTML, /just-added/);
  });

  it("never applies an older desktop's response to a newly selected desktop", async () => {
    const ui = harness(manual, catalog, { liveLoaders: true });
    let finishOld: (result: ModelCatalog) => void = () => assert.fail("request not started");
    ui.control.fetch = () => new Promise((resolve) => { finishOld = resolve; });
    const old = ui.loadAccount(true);
    ui.select(manual, "session-one", "other-desktop");
    const other = { ...catalog, models: [{ id: "other-only", name: "Other", enabled: true, efforts: [] }] };
    ui.control.fetch = async () => other;
    await ui.loadAccount(true);
    finishOld(catalog);
    await old;
    assert.deepEqual(ui.activeCatalog().models.map((m) => m.id), ["other-only"]);
  });

  it("keeps the previous session catalog visibly stale if a refresh fails", async () => {
    const ui = harness(manual, catalog, { liveLoaders: true });
    await ui.loadSession(true);
    ui.control.fetch = async () => { throw new Error("Desktop disconnected"); };
    await ui.loadSession(true);
    assert.match(ui.el("sessionModelSelect").innerHTML, /manual-model/);
    assert.equal(ui.el("sessionModelCatalogStatus").textContent, "Cached options");
    assert.equal(ui.el("sessionModelCatalogStatus").title, "Desktop disconnected");
  });

  it("forces fresh capability checks when any option control gains focus", async () => {
    const ui = harness(manual, catalog, { liveLoaders: true });
    const reads: string[] = [];
    ui.control.fetch = async (url) => { reads.push(url); return catalog; };
    for (const id of ["sessionModelSelect", "sessionFusionToggle", "sessionAutoTierSelect", "sessionEffortSelect", "sessionContextTierSelect"]) {
      await ui.el(id).dispatch("focus");
      await ui.settled();
    }
    assert.equal(reads.length, 10);
    assert.ok(reads.every((url) => url.endsWith("?refresh=1")));
  });
});

describe("mobile AI credit rates", () => {
  const tieredPrices = {
    batchSize: 1000000, inputPrice: 10, cachePrice: 1, cacheWritePrice: 12.5, outputPrice: 50, contextMax: 100000,
    longContext: { inputPrice: 50, cachePrice: 5, cacheWritePrice: 62.5, outputPrice: 250, contextMax: 1000000 },
  };
  const rawPriced = (flatInput = 175) => ({
    models: [
      { id: "auto", name: "Auto", billing: { discountPercent: 10 } },
      { id: "tiered-model", name: "Tiered Model", supportedReasoningEfforts: ["low", "high"], billing: { multiplier: 1, tokenPrices: tieredPrices } },
      { id: "flat-model", name: "Flat Model", billing: { tokenPrices: { batchSize: 1000000, inputPrice: flatInput, cachePrice: 17.5, outputPrice: 1400 } } },
      { id: "free-model", name: "Free Model", billing: { tokenPrices: { batchSize: 0, inputPrice: 0, cachePrice: 0, outputPrice: 0 } } },
      { id: "unpriced-model", name: "Unpriced Model" },
      {
        id: "blocked-model", name: "Blocked Model", policy: { state: "disabled", terms: "Ask an admin." },
        billing: { tokenPrices: { batchSize: 1000000, inputPrice: 400, outputPrice: 2000 } },
      },
    ],
    auto_tiers: {
      defaultTier: "balance",
      tiers: [
        { id: "balance", displayName: "Standard", type: "auto",
          billing: { promo: { discountPercent: 30, message: "30% off Fusion usage.", endsAt: "2999-01-01T00:00:00Z" } } },
        { id: "hydrafusion", displayName: "High", type: "fusion" },
        { id: "fast", displayName: "Fast", type: "auto", status: { pickerVisible: false } },
      ],
    },
  });
  const priced = normalizeDesktopCatalog(rawPriced());
  const cards = (html: string) => html.split("<article").slice(1);
  const card = (html: string, name: string) => cards(html).find((c) => c.includes(`<strong>${name}</strong>`)) || "";

  it("formats rates like the desktop's model details, or in USD at 1 AI credit = $0.01", () => {
    const ui = harness(manual, priced);
    assert.deepEqual([200, 12.5, 1.234, 0, 0.004, undefined].map((v) => ui.formatRate(v)), ["200", "12.5", "1.23", "0", "<0.01", "—"]);
    assert.deepEqual([200, 12.5, 1.25, 0, 0.05].map((v) => ui.formatRate(v, "usd")), ["$2.00", "$0.125", "$0.0125", "$0.00", "<$0.001"]);
  });

  it("opens from the composer with every listed model's published rates and the current model highlighted", async () => {
    const ui = harness({ model: "tiered-model", reasoningEffort: "high" }, priced);
    await ui.el("sessionModelRatesBtn").dispatch("click");
    assert.ok(ui.el("modelRatesModal").classes.has("open"));
    assert.match(ui.el("modelRatesSource").textContent, /^AI credits per 1M tokens · 1 AI credit = \$0\.01/);
    const html = ui.el("modelRatesList").innerHTML;

    const fusion = cards(html)[0];
    assert.match(fusion, /<strong>Copilot Fusion<\/strong>/);
    assert.match(fusion, /No fixed per-token rate/);
    assert.match(fusion, /Standard<\/strong> <span class="rates-tag deal">30% off/);
    assert.match(fusion, /30% off Fusion usage\./);
    assert.match(fusion, /High/);
    assert.doesNotMatch(fusion, /Fast|10% off/);

    const tiered = card(html, "Tiered Model");
    assert.match(tiered, /class="rates-card current"[^>]*id="modelRatesCurrent"/);
    assert.match(tiered, /In use/);
    assert.match(tiered, /Cache write/);
    assert.match(tiered, /≤ 100K<\/th><td>10<\/td><td>1<\/td><td>12\.5<\/td><td>50<\/td>/);
    assert.match(tiered, /&gt; 100K<\/th><td>50<\/td><td>5<\/td><td>62\.5<\/td><td>250<\/td>/);

    const flat = card(html, "Flat Model");
    assert.doesNotMatch(flat, /Cache write/, "unpublished columns are left out");
    assert.match(flat, new RegExp(`Any size</th><td>175</td><td>17\\.5</td><td>${ui.formatRate(1400)}</td>`));
    assert.match(card(html, "Free Model"), /<td>0<\/td><td>0<\/td><td>0<\/td>/);
    assert.match(card(html, "Unpriced Model"), /Rates not published\./);
    const blocked = cards(html).at(-1)!;
    assert.match(blocked, /Blocked Model[\s\S]*Not available[\s\S]*Ask an admin\./);
    assert.match(blocked, /<td>400<\/td><td>—<\/td><td>2,?000<\/td>/);
  });

  it("switches to USD, follows catalog updates, and closes", async () => {
    const ui = harness({ model: "auto", autoTier: "hydrafusion" }, priced);
    await ui.el("sessionModelRatesBtn").dispatch("click");
    assert.match(cards(ui.el("modelRatesList").innerHTML)[0], /<li class="current"><strong>High<\/strong> <span class="rates-tag current">In use/);

    await ui.el("modelRatesUnitUsd").dispatch("click");
    assert.equal(ui.el("modelRatesUnitUsd").attributes.get("aria-pressed"), "true");
    assert.equal(ui.el("modelRatesUnitCredits").attributes.get("aria-pressed"), "false");
    assert.match(ui.el("modelRatesSource").textContent, /^USD per 1M tokens/);
    assert.match(card(ui.el("modelRatesList").innerHTML, "Tiered Model"), /<td>\$0\.10<\/td><td>\$0\.01<\/td><td>\$0\.125<\/td><td>\$0\.50<\/td>/);

    ui.catalog(normalizeDesktopCatalog(rawPriced(250)));
    assert.match(card(ui.el("modelRatesList").innerHTML, "Flat Model"), /Any size<\/th><td>\$2\.50<\/td>/);

    await ui.el("closeModelRatesBtn").dispatch("click");
    assert.ok(!ui.el("modelRatesModal").classes.has("open"));
  });
});

describe("slash commands", () => {
  const commands = [
    { name: "compact", kind: "builtin", description: "Summarize the conversation", hint: "focus" },
    { name: "context", kind: "builtin", description: "Show context usage" },
  ];
  function commandHarness(session: Session = manual) {
    const ui = harness(session);
    const fetchCatalog = ui.control.fetch;
    const respond = ui.control.respond;
    ui.control.fetch = async (url) => url.startsWith("/api/sessions/session-one/commands") ? { commands } : fetchCatalog(url);
    ui.control.respond = async (patch) =>
      "name" in patch ? { ok: true, command: "compact", outcome: "queued", output: "" } : respond(patch);
    return ui;
  }
  const send = async (ui: ReturnType<typeof harness>, text: string) => {
    ui.el("promptInput").value = text;
    await ui.el("sendPromptBtn").dispatch("click");
  };

  it("runs the session's commands from the composer and shows what they print", async () => {
    const ui = commandHarness();
    ui.control.respond = async () => ({ ok: true, command: "context", outcome: "completed", output: "Context 12% used" });
    await send(ui, "/context");
    assert.deepEqual(ui.requests, [{ url: "/api/sessions/session-one/commands", body: { name: "context", args: "" } }]);
    assert.ok(ui.el("commandOutputModal").classes.has("open"));
    assert.equal(ui.el("commandOutputTitle").textContent, "/context");
    assert.equal(ui.el("commandOutputText").textContent, "Context 12% used");
    assert.equal(ui.el("promptInput").value, "");
    await ui.el("closeCommandOutputBtn").dispatch("click");
    assert.ok(!ui.el("commandOutputModal").classes.has("open"));
  });

  it("keeps a failed command list visible without retrying until the user taps Retry", async () => {
    const ui = commandHarness();
    const input = ui.el("promptInput");
    const menu = ui.el("slashCommandMenu");
    const lookups: string[] = [];
    ui.control.fetch = async (url) => {
      lookups.push(url);
      if (lookups.length === 1) throw new Error("Answer the permission request first.");
      return { commands };
    };
    input.focus();
    await input.dispatch("input", "/");
    await new Promise((resolve) => setImmediate(resolve));
    await input.dispatch("input", "/comp");
    assert.equal(lookups.length, 1);
    assert.equal(menu.hidden, false);
    assert.match(menu.innerHTML, /Answer the permission request first\./);
    assert.match(menu.innerHTML, /data-retry-commands[^>]*>Retry</);

    const retry = Object.assign(new Element(), { closest: (selector: string) => selector === "[data-retry-commands]" });
    await menu.dispatch("click", undefined, retry);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(lookups, ["/api/sessions/session-one/commands", "/api/sessions/session-one/commands?refresh=1"]);
    assert.match(menu.innerHTML, /data-command="compact"/);
    assert.doesNotMatch(menu.innerHTML, /data-command="context"|Commands unavailable/);
    assert.equal(input.value, "/comp");
    assert.deepEqual(ui.requests, []);
  });

  it("keeps /compact as a draft if discovery fails instead of sending it as chat", async () => {
    const ui = commandHarness();
    const fetchCommands = ui.control.fetch;
    ui.control.fetch = async () => { throw new Error("Reconnect the desktop app."); };
    await send(ui, "/compact keep the plan");
    assert.deepEqual(ui.requests, []);
    assert.equal(ui.el("promptInput").value, "/compact keep the plan");
    assert.match(ui.toasts.at(-1)!, /Reconnect the desktop app/);
    ui.control.fetch = fetchCommands;
    await ui.el("sendPromptBtn").dispatch("click");
    assert.deepEqual(ui.requests, [{ url: "/api/sessions/session-one/commands", body: { name: "compact", args: "keep the plan" } }]);
  });

  it("ignores a slow command lookup if the session, host, or draft changed", async () => {
    for (const change of ["session", "host", "draft"]) {
      const ui = commandHarness();
      let finish!: (value: unknown) => void;
      ui.control.fetch = () => new Promise((resolve) => { finish = resolve; });
      const sending = send(ui, "/compact");
      if (change === "session") ui.select(manual, "session-two");
      if (change === "host") ui.select(manual, "session-one", "other-host");
      if (change === "draft") ui.el("promptInput").value = "new draft";
      finish({ commands });
      await sending;
      assert.deepEqual(ui.requests, [], change);
      assert.equal(ui.el("promptInput").value, change === "draft" ? "new draft" : "/compact", change);
    }
  });

  it("sends paths and commands the session doesn't offer as ordinary messages", async () => {
    const ui = commandHarness();
    await send(ui, "/home/me/notes.txt is empty");
    await send(ui, "/unknown do it");
    assert.deepEqual(ui.requests.map((r) => [r.url, r.body.prompt]), [
      ["/api/sessions/session-one/message", "/home/me/notes.txt is empty"],
      ["/api/sessions/session-one/message", "/unknown do it"],
    ]);
  });

  it("keeps a command that couldn't run in the composer", async () => {
    const ui = commandHarness();
    ui.control.respond = async () => { throw new Error("Failed to invoke /compact: busy"); };
    await send(ui, "/compact keep the plan");
    assert.deepEqual(ui.requests[0].body, { name: "compact", args: "keep the plan" });
    assert.equal(ui.el("promptInput").value, "/compact keep the plan");
    assert.equal(ui.toasts.at(-1), "/compact didn't run: Failed to invoke /compact: busy");
  });

  it("offers Compact now while a model change waits for compaction, and shows the compaction", async () => {
    const waiting = { model: "older-model", contextTier: "default", compactsConversation: true } as ModelSelection;
    const ui = commandHarness({ ...manual, pendingModel: waiting });
    assert.equal(ui.el("compactNowBtn").hidden, false);
    assert.equal(ui.el("sessionModelCatalogStatus").textContent, "Next message compacts first");
    await ui.el("compactNowBtn").dispatch("click");
    assert.deepEqual(ui.requests, [{ url: "/api/sessions/session-one/commands", body: { name: "compact", args: "" } }]);
    assert.equal(ui.el("sessionModelCatalogStatus").textContent, "Compacting conversation…");
    assert.equal(ui.el("compactNowBtn").hidden, true);
    ui.event({ type: "session_event", sessionId: "session-one", event: { type: "session.compaction_complete", data: { success: true } } });
    assert.equal(ui.el("sessionModelCatalogStatus").textContent, "Next message compacts first");
  });

  it("shows the desktop compacting the conversation for a model change instead of a lost message or a failure", async () => {
    const waiting = { model: "older-model", contextTier: "default", compactsConversation: true } as ModelSelection;
    const ui = commandHarness({ ...manual, pendingModel: waiting });
    ui.control.respond = async () => ({ ok: true, confirmed: false, compacting: true });
    await send(ui, "go on");
    assert.equal(ui.el("sessionModelCatalogStatus").textContent, "Compacting conversation…");
    assert.match(ui.toasts.at(-1)!, /^Compacting the conversation for the new model first\. .*your message runs once it's done\.$/);

    const reloaded = commandHarness({ ...manual, pendingModel: { model: "older-model", compacting: true } as ModelSelection });
    assert.equal(reloaded.el("sessionModelCatalogStatus").textContent, "Compacting conversation…");
    assert.equal(reloaded.el("compactNowBtn").hidden, true);
    reloaded.control.respond = async () => ({
      ok: true, model: "older-model", contextTier: "default", unchanged: true, queued: true, compacting: true, adjustments: [],
    });
    await reloaded.el("sessionModelSelect").dispatch("change", "older-model");
    assert.equal(reloaded.toasts.at(-1), "Desktop is still compacting the conversation for Older Model. It takes over once that's done.");
    assert.equal(reloaded.el("sessionModelCatalogStatus").textContent, "Compacting conversation…");
  });
});