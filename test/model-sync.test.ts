import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { WebSocket } from "ws";
import { DesktopAppBridge } from "../src/desktop-bridge.js";
import { CopilotSdkEngine } from "../src/sdk-engine.js";
import { SessionStateStore } from "../src/session-store.js";
import { RemoteAgentServer } from "../src/server.js";
import type { ModelCatalog, ModelPickerView } from "../src/model-catalog.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function notification(ws: WebSocket, type: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", read); reject(new Error(`Missing ${type}`)); }, 5000);
    function read(data: Buffer) {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (message.type !== type) return;
      clearTimeout(timer);
      ws.off("message", read);
      resolve(message);
    }
    ws.on("message", read);
  });
}

it("changes session models through SDK fallback when the desktop bridge is disconnected", async (t) => {
  const calls: Array<Record<string, unknown>> = [];
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => false);
  t.mock.method(CopilotSdkEngine.prototype, "initialize", async () => ({
    available: true,
    sdkPath: "fake",
    cliPath: "fake",
    cliVersion: "1",
  }));
  t.mock.method(CopilotSdkEngine.prototype, "setSessionModel", async (params) => {
    calls.push(params as unknown as Record<string, unknown>);
    return { method: "copilot-sdk", model: "auto", autoTier: "hydrafusion" };
  });
  t.mock.method(SessionStateStore.prototype, "listSessions", () => ([
    {
      id: "fallback-session",
      workspaceId: "fallback-session",
      title: "Fixture",
      sessionType: "project",
      isRunning: false,
      activityStatus: "idle",
      mode: "interactive",
      model: "auto",
      contextTier: "default",
      autoTier: "balance",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      counts: { turns: 0, artifacts: 0, images: 0, models3d: 0, todos: 0, todosDone: 0 },
    },
  ]));
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => ({
    model: "auto",
    contextTier: "default",
  }));
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({
    model: "auto",
    contextTier: "default",
    autoTier: "balance",
  }));

  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "sdk-model-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions/fallback-session/config`, {
    method: "POST",
    headers: { Authorization: "Bearer sdk-model-fixture", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "auto", autoTier: "hydrafusion" }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { method?: string; adjustments?: string[]; autoTier?: string };
  assert.equal(body.method, "copilot-sdk");
  assert.equal(body.autoTier, "hydrafusion");
  assert.match(String(body.adjustments?.[0] || ""), /standalone SDK fallback/i);
  assert.equal(calls.length, 1);
  assert.equal((calls[0].selection as { autoTier?: string }).autoTier, "hydrafusion");
});

it("turns on Copilot Fusion with its levels for a session the desktop hasn't loaded yet", async (t) => {
  const account = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "manual", name: "Manual", supportedReasoningEfforts: ["low", "high"] },
      { id: "other", name: "Other" },
    ],
    auto_tiers: { defaultTier: "standard", tiers: [
      { id: "standard", displayName: "Standard", type: "auto", fusionTier: "standard" },
      { id: "high", displayName: "High", type: "fusion" },
    ] },
  };
  let loaded = false;
  const sent: unknown[] = [];
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "getQueuedSelection", () => undefined);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => account);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => {
    if (!loaded) throw new Error("Failed to list session models: invalid argument: Session model list is available after the cloud session is connected.");
    return { ...account, session_id: "unloaded-session" };
  });
  t.mock.method(DesktopAppBridge.prototype, "resumeSession", async () => { loaded = true; });
  t.mock.method(DesktopAppBridge.prototype, "setSessionModel", async (_id: string, sel: Record<string, unknown>) => {
    sent.push(sel);
    return { ...sel, queued: false };
  });
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => ({ model: "manual", reasoningEffort: "high", contextTier: "default" }));
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({ model: "manual", contextTier: "default" }));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "fusion-unloaded-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer fusion-unloaded-fixture", "Content-Type": "application/json" };

  const shown = await (await fetch(`${base}/api/sessions/unloaded-session/models`, { headers })).json() as
    ModelCatalog & { picker: ModelPickerView };
  assert.notEqual(shown.stale, true, "an unloaded session is a known state, not an unconfirmed catalog");
  assert.equal(shown.autoTiersUnverified, true);
  assert.deepEqual(shown.picker.autoTiers, ["standard", "high"]);

  const manual = await fetch(`${base}/api/sessions/unloaded-session/config`, {
    method: "POST", headers, body: JSON.stringify({ model: "other" }),
  });
  assert.equal(manual.status, 200, await manual.clone().text());

  const fusion = await fetch(`${base}/api/sessions/unloaded-session/config`, {
    method: "POST", headers, body: JSON.stringify({ model: "auto", autoTier: "high" }),
  });
  assert.equal(fusion.status, 200, await fusion.clone().text());
  assert.equal(loaded, true, "the session is loaded to confirm its levels before one is sent");
  assert.deepEqual(sent.at(-1), { model: "auto", autoTier: "high" });
});

it("changes the model of a new session the desktop hasn't applied one to yet, in one step", async (t) => {
  const account = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "manual", name: "Manual", supportedReasoningEfforts: ["low", "high"], supportedContextTiers: ["default", "long_context"] },
    ],
    auto_tiers: { defaultTier: "standard", tiers: [{ id: "standard", displayName: "Standard", type: "auto" }] },
  };
  const sent: unknown[] = [];
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  // No turn events seen yet, and the list counts the new session's first log writes as running.
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => undefined);
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "fresh-session", isRunning: true }]);
  let turns: unknown[] = [];
  t.mock.method(SessionStateStore.prototype, "getSessionConversationAndArtifacts", () => ({ turns }));
  t.mock.method(DesktopAppBridge.prototype, "getQueuedSelection", () => undefined);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => account);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ ...account, session_id: "fresh-session" }));
  t.mock.method(DesktopAppBridge.prototype, "setSessionModel", async (_id: string, sel: Record<string, unknown>) => {
    sent.push(sel);
    return { ...sel, queued: false };
  });
  // Account policy supplies the model: the app leaves it unset until the runtime starts the first turn.
  let row: Record<string, string | undefined> | null = { model: undefined, reasoningEffort: undefined, contextTier: undefined };
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => row);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({}));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "fresh-model-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer fresh-model-fixture", "Content-Type": "application/json" };
  const change = (body: Record<string, unknown>, id = "fresh-session") =>
    fetch(`${base}/api/sessions/${id}/config`, { method: "POST", headers, body: JSON.stringify(body) });

  const shown = await (await fetch(`${base}/api/sessions/fresh-session/models`, { headers })).json() as { picker: ModelPickerView };
  assert.equal(shown.picker.selectedModel, "auto", "the picker shows the Auto the session will start on");

  const manual = await change({ model: "manual", reasoningEffort: "high", contextTier: "long_context" });
  assert.equal(manual.status, 200, await manual.clone().text());
  assert.equal((await manual.clone().json() as { queued: boolean }).queued, false, "a session without turns isn't mid-turn");
  assert.deepEqual(sent, [{ model: "manual", reasoningEffort: "high", contextTier: "long_context" }],
    "nothing is applied yet, so long context needs no separate step");

  sent.length = 0;
  const auto = await change({ model: "auto" });
  assert.equal(auto.status, 200, await auto.clone().text());
  assert.equal((await auto.json() as { unchanged?: boolean }).unchanged, undefined);
  assert.equal(sent.length, 1, "Auto is only displayed until the first turn, so choosing it is still sent");
  assert.equal((sent[0] as { model: string }).model, "auto");

  // Once its first turn is under way, the running state is trusted and the choice waits for the turn.
  turns = [{ role: "user", content: "hi" }];
  sent.length = 0;
  const held = await change({ model: "manual" });
  assert.equal(held.status, 200, await held.clone().text());
  assert.equal((await held.json() as { queued: boolean }).queued, true);
  assert.equal(sent.length, 0);

  row = null;
  sent.length = 0;
  const unknown = await change({ model: "manual" }, "unknown-session");
  assert.equal(unknown.status, 404);
  assert.equal(sent.length, 0);
});

it("moves a session onto and off a custom provider's model the way the desktop picker does", async (t) => {
  const catalog = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "copilot-big", name: "Big", supportedReasoningEfforts: ["low", "max"], supportedContextTiers: ["default", "long_context"] },
      { id: "copilot-other", name: "Other" },
      { id: "local-llm/nano-q4", name: "Nano Q4", providerId: "local-llm", supportedReasoningEfforts: ["low", "high", "max"] },
    ],
  };
  let bridge!: DesktopAppBridge;
  const wire: Array<{ payload: Record<string, unknown>; timeoutMs: number }> = [];
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ ...catalog, session_id: "s" }));
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>, timeoutMs: number) => {
    wire.push({ payload, timeoutMs });
    // The app reports a provider's model by its own id plus provider_id.
    const { type: _type, ...fields } = payload;
    return { ...fields, type: "session_model_result" };
  });
  let row = { model: "copilot-big", reasoningEffort: "max", contextTier: "long_context" };
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => row);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => row);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "provider-model-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const change = async (model: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/sessions/s/config`, {
      method: "POST",
      headers: { Authorization: "Bearer provider-model-fixture", "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{ model: string }>;
  };

  assert.equal((await change("local-llm/nano-q4")).model, "local-llm/nano-q4");
  assert.deepEqual(wire[0].payload, {
    type: "set_session_model", session_id: "s", model: "nano-q4", provider_id: "local-llm",
    reasoning_effort: "max", context_tier: "default",
  });
  assert.ok(wire[0].timeoutMs >= 65_000, "moving the session to another provider reloads it");
  const external: unknown[] = [];
  bridge.on("external_model_change", (change) => external.push(change));
  const push = (message: Record<string, unknown>) => Reflect.get(bridge, "handleServerMessage").call(bridge, message);
  push({ type: "session_model_result", session_id: "s", model: "nano-q4", provider_id: "local-llm" });
  assert.deepEqual(external, [], "the app's echo of the switch isn't a change made in the desktop");

  row = { model: "local-llm/nano-q4", reasoningEffort: "max", contextTier: "default" };
  await change("copilot-big");
  assert.equal(wire[1].payload.model, "copilot-big");
  assert.equal("provider_id" in wire[1].payload, false, "no provider_id moves the session back to Copilot");
  assert.ok(wire[1].timeoutMs >= 65_000);

  row = { model: "copilot-big", reasoningEffort: "max", contextTier: "default" };
  await change("copilot-other");
  assert.ok(wire[2].timeoutMs >= 65_000, "even a same-provider change can require a cold resume");

  push({ type: "session_model_queued", session_id: "other", model: "nano-q4", provider_id: "local-llm" });
  assert.equal(bridge.getQueuedSelection("other")?.model, "local-llm/nano-q4");
  assert.equal(external.length, 1);
});

it("tracks a slow same-provider switch until Desktop answers, then accepts a retry after cancellation", async (t) => {
  const original = { model: "original", contextTier: "long_context", reasoningEffort: "max", currentTokens: 552_331 };
  const model = "claude-opus-5.6";
  const prices = { inputPrice: 400, outputPrice: 2000 };
  const catalog = { models: [
    { id: original.model, name: "Original" },
    { id: model, name: "Opus", supportedReasoningEfforts: ["high", "max"], billing: { tokenPrices: {
      ...prices, maxPromptTokens: 200_000, longContext: { ...prices, maxPromptTokens: 1_000_000 },
    } } },
  ] };
  const first = deferred<Record<string, unknown>>();
  const started = deferred<void>();
  const sent: Record<string, unknown>[] = [];
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "getSessionPermissionState", () => ({ effective: "manual" }));
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ models: [{ id: model }] }));
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>) => {
    sent.push(payload);
    started.resolve();
    if (sent.length === 1) return first.promise;
    return { ...payload, type: "session_model_result" };
  });
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "slow", model: original.model }]);
  t.mock.method(SessionStateStore.prototype, "getDesktopModelPreferences", () => ({ contextTierByModel: {}, recentModels: [] }));
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => original);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => original);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "slow-switch", allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const url = `http://127.0.0.1:${port}/api/sessions/slow`;
  const headers = { Authorization: "Bearer slow-switch", "Content-Type": "application/json", Connection: "close" };
  const change = () => fetch(`${url}/config`, { method: "POST", headers, body: JSON.stringify({ model }) });
  const detail = async () => (await (await fetch(url, { headers })).json() as {
    session: { model: string; pendingModel?: { model: string; switching?: boolean } };
  }).session;
  const changing = change();
  await started.promise;
  const during = await detail();
  const repeat = await (await change()).json() as { switching?: boolean };
  const message = await fetch(`${url}/message`, { method: "POST", headers, body: JSON.stringify({ prompt: "wait" }) });
  first.resolve({ type: "session_model_change_rejected", message: "The model change was cancelled by the runtime." });
  const cancelled = await changing;
  assert.equal(cancelled.status, 502);
  assert.match(await cancelled.text(), /cancelled by the runtime/);
  assert.equal(sent[0].context_tier, "long_context");
  assert.equal(sent[0].compact_conversation, undefined);
  assert.equal(during.model, original.model);
  assert.equal(during.pendingModel?.model, model);
  assert.equal(during.pendingModel?.switching, true);
  assert.equal(repeat.switching, true);
  assert.equal(message.status, 409);
  assert.equal(sent.length, 1);
  assert.equal((await detail()).pendingModel, undefined);
  const retry = await change();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json() as { model: string }).model, model);
  assert.equal(sent.length, 2);
});

it("keeps a queued choice visible while Stop releases it and Desktop refreshes the session", async (t) => {
  const catalog = { models: [{ id: "old" }, { id: "next" }] };
  const refreshing = deferred<void>();
  const ready = deferred<void>();
  let bridge!: DesktopAppBridge;
  let busy = true;
  let switches = 0;
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => busy);
  t.mock.method(DesktopAppBridge.prototype, "getSessionPermissionState", () => ({ effective: "manual" }));
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => {
    if (!busy) { refreshing.resolve(); await ready.promise; }
    return catalog;
  });
  t.mock.method(DesktopAppBridge.prototype, "setSessionModel", async () => {
    ++switches;
    return { model: "next", queued: false };
  });
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "turn", model: switches ? "next" : "old", isRunning: true }]);
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => ({ model: "old" }));
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({ model: "old" }));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "turn", allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=turn`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const base = `http://127.0.0.1:${port}/api/sessions/turn`;
  const headers = { Authorization: "Bearer turn", "Content-Type": "application/json", Connection: "close" };
  const detail = async () => (await (await fetch(base, { headers })).json() as {
    session: { isRunning: boolean; model: string; pendingModel?: { model: string; switching?: boolean } };
  }).session;
  const post = (path: string, data: unknown) =>
    fetch(`${base}/${path}`, { method: "POST", headers, body: JSON.stringify(data) });
  assert.equal((await (await post("config", { model: "next" })).json() as { queued: boolean }).queued, true);
  bridge.emit("session_event", { sessionId: "turn", event: { type: "session.idle", agentId: "child" } });
  assert.equal((await detail()).pendingModel?.switching, undefined);
  busy = false;
  bridge.emit("session_event", { sessionId: "turn", event: { type: "session.idle" } });
  await refreshing.promise;
  const applying = await detail();
  assert.equal(applying.isRunning, false);
  assert.equal(applying.pendingModel?.model, "next");
  assert.equal(applying.pendingModel?.switching, true);
  assert.equal((await post("message", { prompt: "too soon" })).status, 409);
  assert.equal(switches, 0);
  const notice = notification(ws, "model_switch_notice");
  ready.resolve();
  assert.equal((await notice).applied, true);
  const applied = await detail();
  assert.equal(applied.model, "next");
  assert.equal(applied.pendingModel, undefined);
  assert.equal(switches, 1);
});

it("reports Desktop's final verdict even after the phone gets a pending response", async (t) => {
  const target = { model: "new" };
  const catalog = { models: [{ id: "old" }, { id: target.model, name: "New" }] };
  let answer = deferred<Record<string, unknown>>();
  let started = deferred<void>();
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>) => {
    assert.equal(payload.type, "set_session_model");
    started.resolve();
    return answer.promise;
  });
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => ({ model: "old" }));
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({ model: "old" }));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "pending-switch", allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=pending-switch`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const check = async (session: string, result: Record<string, unknown>, event: string) => {
    started = deferred<void>();
    answer = deferred<Record<string, unknown>>();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const request = fetch(`http://127.0.0.1:${port}/api/sessions/${session}/config`, {
      method: "POST", headers: { Authorization: "Bearer pending-switch", "Content-Type": "application/json", Connection: "close" },
      body: JSON.stringify(target),
    });
    await started.promise;
    t.mock.timers.tick(51_000);
    t.mock.timers.reset();
    const response = await request;
    assert.equal(response.status, 202);
    assert.equal((await response.json() as { switching: boolean }).switching, true);
    const notice = notification(ws, event);
    answer.resolve(result);
    const data = await notice;
    assert.equal(data.sessionId, session);
    return data;
  };
  const success = await check("ok", { type: "session_model_result", ...target }, "model_switch_notice");
  assert.equal(success.applied, true);
  const refusal = { type: "session_model_change_rejected", message: "Cancelled" };
  assert.match(String((await check("cancel", refusal, "model_switch_failed")).error), /Cancelled/);
  const compact = await check("big", { ...refusal, message: "Too large", compaction: {} }, "model_switch_notice");
  assert.equal(compact.applied, false);
  assert.match(String(compact.message), /\/compact/);
});

it("compacts a conversation too large for the chosen model with the next message, as the desktop picker does", async (t) => {
  const catalog = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "copilot-big", name: "Big", supportedReasoningEfforts: ["low", "max"] },
      { id: "copilot-other", name: "Other" },
      { id: "local-llm/nano-q4", name: "Nano Q4", providerId: "local-llm" },
    ],
  };
  let bridge!: DesktopAppBridge;
  const wire: Array<{ payload: Record<string, unknown>; timeoutMs: number }> = [];
  const order: string[] = [];
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ ...catalog, session_id: "s" }));
  const compacted = deferred<Record<string, unknown>>();
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>, timeoutMs: number) => {
    wire.push({ payload, timeoutMs });
    order.push(String(payload.type));
    if (payload.compact_conversation) return compacted.promise;
    if (payload.model === "nano-q4") {
      return {
        type: "session_model_change_rejected", session_id: "s", request_id: payload.request_id, compaction: true,
        warning: "This conversation has 620K tokens. local-llm/nano-q4 can use 229K tokens. Use /compact to make the conversation smaller, then change the model again.",
      };
    }
    const { type: _type, ...fields } = payload;
    return { ...fields, type: "session_model_result" };
  });
  // While the app compacts, it holds the session's messages until the model has changed.
  let held = false;
  t.mock.method(DesktopAppBridge.prototype, "sendMessage", async () => {
    order.push("send_message");
    return { ok: true, method: "desktop-ws" as const, confirmed: !held };
  });
  const row = { model: "copilot-big", reasoningEffort: "max", contextTier: "default" };
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => row);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => row);
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "s" }]);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "compaction-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=compaction-fixture`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer compaction-fixture", "Content-Type": "application/json" };
  const change = async (model: string) => {
    const response = await fetch(`${base}/api/sessions/s/config`, { method: "POST", headers, body: JSON.stringify({ model }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{
      model: string; queued: boolean; unchanged?: boolean; compacting?: boolean; compactsConversation?: boolean; adjustments: string[];
    }>;
  };
  const message = async () => {
    const response = await fetch(`${base}/api/sessions/s/message`, { method: "POST", headers, body: JSON.stringify({ prompt: "go on" }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<{ compacting?: boolean; steeringItem: { waitsForCompaction?: boolean; unconfirmed?: boolean } }>;
  };

  const waiting = await change("local-llm/nano-q4");
  assert.equal(waiting.model, "local-llm/nano-q4");
  assert.equal(waiting.queued, true);
  assert.equal(waiting.compactsConversation, true, "the app's offer to compact isn't reported as a failure");
  assert.deepEqual(waiting.adjustments, [
    "This conversation has 620K tokens. Nano Q4 can use 229K tokens.",
    "Send /compact (or your next message compacts it first), then Nano Q4 takes over.",
  ]);
  const again = await change("local-llm/nano-q4");
  assert.equal(again.compactsConversation, true, "choosing it again keeps it waiting");
  assert.equal(wire.length, 1);

  // The app reporting the session's own model after refusing doesn't replace the waiting change.
  const push = (msg: Record<string, unknown>) => Reflect.get(bridge, "handleServerMessage").call(bridge, msg);
  push({ type: "session_model_result", session_id: "s", model: "copilot-big", reasoning_effort: "max" });

  held = true;
  const sent = await message();
  assert.deepEqual(order, ["set_session_model", "set_session_model", "send_message"], "the change goes ahead of the message");
  assert.deepEqual(wire[1].payload, {
    type: "set_session_model", session_id: "s", model: "nano-q4", provider_id: "local-llm",
    context_tier: "default", compact_conversation: true,
  });
  assert.ok(wire[1].timeoutMs >= 5 * 60_000, "compacting a large conversation can take minutes");
  assert.equal(sent.compacting, true, "a message the app holds while it compacts isn't reported as lost");
  assert.equal(sent.steeringItem.waitsForCompaction, true);
  assert.equal(sent.steeringItem.unconfirmed, undefined);

  // Choosing the model again meanwhile sends nothing: the app would run that change after the compaction,
  // reload the session, and drop the message it had just released. Another model waits for the answer.
  const repeated = await change("local-llm/nano-q4");
  assert.equal(repeated.unchanged, true);
  assert.equal(repeated.queued, true);
  assert.equal(repeated.compacting, true);
  const next = await change("copilot-other");
  assert.equal(next.queued, true);
  assert.equal(wire.length, 2);

  const notice = notification(ws, "model_switch_notice");
  compacted.resolve({ type: "session_model_result", session_id: "s", model: "nano-q4", provider_id: "local-llm" });
  assert.deepEqual(await notice, {
    type: "model_switch_notice", sessionId: "s", applied: true,
    message: "The conversation was compacted, and Nano Q4 now runs this session.",
  });
  for (let i = 0; i < 100 && wire.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(wire[2]?.payload.model, "copilot-other", "the choice made meanwhile follows the app's answer");
  assert.equal(wire[2].payload.compact_conversation, undefined);

  held = false;
  order.length = 0;
  await message();
  assert.deepEqual(order, ["send_message"], "only the message that starts the compaction carries the change");

  // Another choice replaces one waiting to compact.
  await change("local-llm/nano-q4");
  const other = await change("copilot-other");
  assert.equal(other.compactsConversation, undefined);
  order.length = 0;
  await message();
  assert.deepEqual(order, ["send_message"]);
});

it("sends no other model change while one the app didn't answer in time may still be compacting", async (t) => {
  const catalog = {
    models: [
      { id: "copilot-big", name: "Big" },
      { id: "copilot-other", name: "Other" },
      { id: "local-llm/nano-q4", name: "Nano Q4", providerId: "local-llm" },
    ],
  };
  let bridge!: DesktopAppBridge;
  const wire: Array<Record<string, unknown>> = [];
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ ...catalog, session_id: "s" }));
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>) => {
    wire.push(payload);
    if (payload.compact_conversation) throw new Error("Timed out waiting for Desktop response to set_session_model");
    if (payload.model === "nano-q4") {
      return {
        type: "session_model_change_rejected", session_id: "s", request_id: payload.request_id, compaction: true,
        warning: "This conversation has 620K tokens. local-llm/nano-q4 can use 229K tokens. Use /compact to make the conversation smaller, then change the model again.",
      };
    }
    const { type: _type, ...fields } = payload;
    return { ...fields, type: "session_model_result" };
  });
  t.mock.method(DesktopAppBridge.prototype, "sendMessage", async () => ({ ok: true, method: "desktop-ws" as const, confirmed: false }));
  const row = { model: "copilot-big", contextTier: "default" };
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => row);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => row);
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "s" }]);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "unanswered-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}/api/sessions/s`;
  const headers = { Authorization: "Bearer unanswered-fixture", "Content-Type": "application/json" };
  const post = async (route: string, body: Record<string, unknown>) => {
    const response = await fetch(`${base}/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<Record<string, unknown>>;
  };

  await post("config", { model: "local-llm/nano-q4" });
  const sent = await post("message", { prompt: "go on" });
  assert.equal(wire.length, 2);
  assert.equal(sent.compacting, true, "the app may still be compacting after its answer timed out");
  assert.equal((await post("config", { model: "local-llm/nano-q4" })).unchanged, true);
  assert.equal((await post("config", { model: "copilot-other" })).queued, true);
  assert.equal(wire.length, 2);

  // The session reporting a model change shows the app has answered; the choice made meanwhile follows.
  Reflect.get(bridge, "handleServerMessage").call(bridge, {
    type: "session_event", session_id: "s",
    event: { type: "session.model_change", data: { source: "sdk", newModel: "local-llm/nano-q4" } },
  });
  for (let i = 0; i < 100 && wire.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(wire[2]?.model, "copilot-other");
});

it("runs the session's slash commands the way the desktop composer does", async (t) => {
  let bridge!: DesktopAppBridge;
  let busy = false;
  let live = false;
  let waitingForPermission = false;
  const sent: Array<Record<string, unknown>> = [];
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => busy);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => ({ models: [] }));
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ models: [], session_id: "s" }));
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "s" }]);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "commands-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());

  // The desktop app's socket, answering as the app answered these commands live.
  const reply = (msg: Record<string, unknown>) =>
    setImmediate(() => Reflect.get(bridge, "handleServerMessage").call(bridge, msg));
  const commandEvent = (requestId: unknown, content: string) => ({
    type: "session_event", session_id: "s",
    event: { type: "assistant.message", ephemeral: true, data: { content, commandRequestId: requestId, syntheticCommandResponse: true } },
  });
  Reflect.set(bridge, "ws", {
    send(data: string) {
      const msg = JSON.parse(data) as Record<string, unknown>;
      sent.push(msg);
      const id = msg.request_id;
      const done = (outcome: string) =>
        reply({ type: "session_command_complete", session_id: "s", request_id: id, command_name: msg.command_name, outcome });
      if (msg.type === "resume_session") {
        live = true;
        reply({ type: "session_resumed", session_id: msg.session_id, request_id: id });
      } else if (msg.type === "list_session_commands" && !live) {
        reply({
          type: "session_extensibility_result", session_id: msg.session_id, method: "session.commands.list",
          result: { appSkipped: "session_not_live" },
        });
      } else if (msg.type === "list_session_commands" && waitingForPermission) {
        reply({
          type: "session_extensibility_error", session_id: msg.session_id, method: "session.commands.list",
          message: "session.commands.list failed: operation timed out: session.commands.list exceeded 30s",
        });
      } else if (msg.type === "list_session_commands") {
        reply({ type: "session_extensibility_result", session_id: "other", method: "session.commands.list", result: { commands: [] } });
        reply({
          type: "session_extensibility_result", session_id: msg.session_id, method: "session.commands.list",
          result: { commands: [
            { name: "compact", kind: "builtin", description: "Summarize the conversation", input: { hint: "focus" }, allowDuringAgentExecution: true },
            { name: "model", kind: "builtin", description: "Change the model" },
            { name: "context", kind: "builtin", description: "Show context usage" },
            { name: "usage", kind: "builtin", description: "Show usage" },
            { name: "pdf-tools", kind: "skill", description: "Work with PDFs" },
            { name: "bad name", kind: "skill" },
          ] },
        });
      } else if (msg.type === "execute_session_command" && msg.command_name === "context") {
        reply(commandEvent(id, "\u001b[1mContext\u001b[0m 12% used"));
        done("completed");
      } else if (msg.type === "execute_session_command" && msg.command_name === "usage") {
        reply(commandEvent(id, "Unknown slash command: /usage"));
        reply({ type: "error", request_id: id, message: "Failed to invoke /usage: \u001b[31mnot available\u001b[0m" });
        done("failed");
      } else if (msg.type === "execute_session_command" && msg.command_name === "pdf-tools") {
        reply({ type: "session_message_sent", session_id: "s", request_id: id });
        done("continued_as_turn");
      } else if (msg.type === "execute_session_command") {
        done("queued");
      } else if (id) {
        reply({ type: "error", request_id: id, message: "Not part of this fixture" });
      }
    },
    close() {},
  });
  Reflect.set(bridge, "connected", true);

  const base = `http://127.0.0.1:${port}/api/sessions/s/commands`;
  const headers = { Authorization: "Bearer commands-fixture", "Content-Type": "application/json" };
  const run = (body: Record<string, unknown>) => fetch(base, { method: "POST", headers, body: JSON.stringify(body) });
  const runs = () => sent.filter((m) => m.type === "execute_session_command");

  // The app lists commands only for a loaded session: an unloaded one is loaded once, then asked again.
  const [listed, alsoListed] = await Promise.all([fetch(base, { headers }), fetch(base, { headers })]);
  assert.equal(listed.status, 200);
  assert.equal(alsoListed.status, 200);
  assert.deepEqual(
    sent.filter((m) => m.type !== "execute_session_command").map((m) => m.type),
    ["list_session_commands", "resume_session", "list_session_commands"]
  );
  const { commands } = await listed.json() as { commands: Array<{ name: string; hint?: string }> };
  assert.deepEqual(commands.map((c) => c.name), ["compact", "context", "usage", "pdf-tools"],
    "the phone offers the composer's runtime commands, reports and skills, not the app's own settings");
  assert.equal(commands[0].hint, "focus");

  const context = await run({ name: "/context" });
  assert.equal(context.status, 200);
  assert.deepEqual(await context.json(), { ok: true, command: "context", outcome: "completed", output: "Context 12% used" });
  assert.deepEqual(runs()[0], {
    type: "execute_session_command", session_id: "s", request_id: runs()[0].request_id,
    command_name: "context", args: "", delivery_mode: "immediate",
  });

  busy = true;
  const compact = await run({ name: "compact", args: " keep the plan " });
  assert.deepEqual(await compact.json(), { ok: true, command: "compact", outcome: "queued", output: "" });
  assert.equal(runs()[1].args, "keep the plan");
  assert.equal(runs()[1].delivery_mode, "enqueue", "mid-turn, a command waits for the turn to end");
  busy = false;

  const skill = await run({ name: "pdf-tools", args: "merge them" });
  assert.deepEqual(await skill.json(), { ok: true, command: "pdf-tools", outcome: "continued_as_turn", output: "" });
  assert.equal(runs()[2].requested_skill_name, "pdf-tools");
  assert.equal(runs()[2].display_text, "/pdf-tools merge them");

  const failed = await run({ name: "usage" });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "Failed to invoke /usage: not available" });

  const refused = await run({ name: "model", args: "gpt" });
  assert.equal(refused.status, 404);
  assert.equal((await run({ name: "two words" })).status, 400);
  assert.equal(runs().length, 4, "commands the phone doesn't offer never reach the session");

  // A session waiting for a permission answer (e.g. an extension's, as it loads) lists no commands until
  // it gets one; the phone is told what to do rather than shown the app's timeout.
  waitingForPermission = true;
  const unavailable = await fetch(`${base}?refresh=1`, { headers });
  assert.equal(unavailable.status, 502);
  assert.match((await unavailable.json() as { error: string }).error, /exceeded 30s/);
  t.mock.method(SessionStateStore.prototype, "getFreshSessionPermissions", async () => [{ requestId: "extension-access" }]);
  const blocked = await fetch(`${base}?refresh=1`, { headers });
  assert.equal(blocked.status, 409);
  assert.deepEqual(await blocked.json(), {
    error: "This session is waiting for you to answer a permission request. Answer it, then try again.",
  });
});

it("changes a model waiting for compaction once /compact has made the conversation fit", async (t) => {
  const catalog = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "copilot-big", name: "Big" },
      { id: "local-llm/nano-q4", name: "Nano Q4", providerId: "local-llm" },
    ],
  };
  let bridge!: DesktopAppBridge;
  let tokens = "620K";
  const wire: Array<Record<string, unknown>> = [];
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => false);
  t.mock.method(DesktopAppBridge.prototype, "listModels", async () => catalog);
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", async () => ({ ...catalog, session_id: "s" }));
  t.mock.method(DesktopAppBridge.prototype, "request", async (payload: Record<string, unknown>) => {
    wire.push(payload);
    if (tokens) {
      return {
        type: "session_model_change_rejected", session_id: "s", request_id: payload.request_id, compaction: true,
        warning: `This conversation has ${tokens} tokens. local-llm/nano-q4 can use 229K tokens. Use /compact to make the conversation smaller, then change the model again.`,
      };
    }
    const { type: _type, ...fields } = payload;
    return { ...fields, type: "session_model_result" };
  });
  const row = { model: "copilot-big", contextTier: "default" };
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => row);
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => row);
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ id: "s" }]);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "compacted-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=compacted-fixture`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const response = await fetch(`http://127.0.0.1:${port}/api/sessions/s/config`, {
    method: "POST",
    headers: { Authorization: "Bearer compacted-fixture", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "local-llm/nano-q4" }),
  });
  assert.equal((await response.json() as { compactsConversation?: boolean }).compactsConversation, true);
  const compacted = (success: boolean) => Reflect.get(bridge, "handleServerMessage").call(bridge, {
    type: "session_event", session_id: "s",
    event: { type: "session.compaction_complete", data: { success, preCompactionTokens: 620_000, postCompactionTokens: 300_000 } },
  });

  compacted(false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(wire.length, 1, "a failed compaction changes nothing");

  tokens = "300K";
  let notice = notification(ws, "model_switch_notice");
  compacted(true);
  assert.deepEqual(await notice, {
    type: "model_switch_notice", sessionId: "s", applied: false,
    message: "The conversation is still too large for Nano Q4. This conversation has 300K tokens. Nano Q4 can use 229K tokens. Send /compact (or your next message compacts it first), then Nano Q4 takes over.",
  });
  assert.equal(wire.length, 2);
  assert.equal(wire[1].compact_conversation, undefined, "the retry doesn't compact again by itself");

  tokens = "";
  notice = notification(ws, "model_switch_notice");
  compacted(true);
  assert.deepEqual(await notice, {
    type: "model_switch_notice", sessionId: "s", applied: true,
    message: "The conversation was compacted, and Nano Q4 now runs this session.",
  });
  assert.deepEqual(wire[2], {
    type: "set_session_model", session_id: "s", model: "nano-q4", provider_id: "local-llm", context_tier: "default",
  });

  compacted(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(wire.length, 3, "once applied, later compactions change nothing");
});

it("synchronizes changed desktop offerings through HTTP and WebSocket without applying stale choices", async (t) => {
  let bridge!: DesktopAppBridge;
  let connected = true;
  let busy = true;
  let switches = 0;
  let account: Record<string, unknown> = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "original", name: "Original", supportedReasoningEfforts: ["low", "high"] },
      { id: "retiring", name: "Retiring" },
    ],
    auto_tiers: { defaultTier: "standard", tiers: [{ id: "standard", displayName: "Standard", type: "fusion" }] },
  };
  let session: Record<string, unknown> = { ...account, session_id: "fixture-session" };
  let readAccount = async () => account;
  let readSession = async () => session;
  t.mock.method(DesktopAppBridge.prototype, "start", function(this: DesktopAppBridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => connected);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => busy);
  t.mock.method(DesktopAppBridge.prototype, "listModels", () => readAccount());
  t.mock.method(DesktopAppBridge.prototype, "listSessionModels", () => readSession());
  t.mock.method(DesktopAppBridge.prototype, "setSessionModel", async () => {
    switches += 1;
    throw new Error("This test must never switch a real desktop session");
  });
  t.mock.method(SessionStateStore.prototype, "getSessionModelConfig", () => ({ model: "original", contextTier: "default" }));
  t.mock.method(SessionStateStore.prototype, "getRecordedModelState", () => ({ model: "original", contextTier: "default" }));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "catalog-sync-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer catalog-sync-fixture", "Content-Type": "application/json" };
  const read = async (endpoint: string) => {
    const response = await fetch(`${base}${endpoint}`, { headers });
    assert.equal(response.status, 200);
    return response.json() as Promise<ModelCatalog & { picker: ModelPickerView }>;
  };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=catalog-sync-fixture`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const first = await read("/api/sessions/fixture-session/models");
  assert.deepEqual(first.models.map((m) => m.id), ["auto", "original", "retiring"]);
  const queued = await fetch(`${base}/api/sessions/fixture-session/config`, {
    method: "POST", headers, body: JSON.stringify({ model: "retiring" }),
  });
  assert.equal(queued.status, 200);
  assert.equal((await queued.json() as { queued: boolean }).queued, true);

  account = {
    models: [
      { id: "auto", name: "Auto" },
      { id: "original", name: "Original", supportedReasoningEfforts: ["medium"] },
      { id: "added", name: "Added", supportedReasoningEfforts: ["new-effort"],
        supportedContextTiers: ["default", "extended-next"] },
    ],
    auto_tiers: { defaultTier: "fusion-next", tiers: [
      { id: "fusion-next", displayName: "New level", type: "fusion" },
      { id: "restricted", displayName: "Restricted", type: "fusion", status: { enabled: false, message: "Policy changed." } },
      { id: "hidden", type: "fusion", status: { pickerVisible: false } },
    ] },
  };
  session = { ...account, session_id: "fixture-session" };
  const accountNotice = notification(ws, "models_updated");
  bridge.emit("catalog_changed", { ...account, type: "models_list" });
  await accountNotice;
  const changed = await read("/api/sessions/fixture-session/models");
  assert.deepEqual(changed.models.map((m) => m.id), ["auto", "original", "added"]);
  assert.deepEqual(changed.models.find((m) => m.id === "original")?.efforts, ["medium"]);
  assert.deepEqual(changed.picker.autoTiers, ["fusion-next", "restricted"]);
  assert.deepEqual(changed.models.find((m) => m.id === "added")?.contextTiers?.map((c) => c.id), ["default", "extended-next"]);

  const refused = notification(ws, "model_switch_failed");
  busy = false;
  bridge.emit("session_event", { sessionId: "fixture-session", event: { type: "session.idle" } });
  assert.match(String((await refused).error), /retiring.*isn't available/);
  assert.equal(switches, 0, "a retired queued model never reaches the desktop");

  readAccount = async () => { throw new Error("Account capabilities could not be refreshed"); };
  assert.equal((await read("/api/sessions/fixture-session/models?refresh=1")).stale, true);
  const staleSwitch = await fetch(`${base}/api/sessions/fixture-session/config`, {
    method: "POST", headers, body: JSON.stringify({ model: "added" }),
  });
  assert.equal(staleSwitch.status, 400);
  assert.match(String((await staleSwitch.json() as { error: string }).error), /couldn't confirm/);
  assert.equal(switches, 0);
  readAccount = async () => account;

  const oldAccount = deferred<Record<string, unknown>>();
  const accountStarted = deferred<void>();
  readAccount = () => { accountStarted.resolve(); return oldAccount.promise; };
  const oldRead = read("/api/models?refresh=1");
  await accountStarted.promise;
  const previous = account;
  account = { ...account, models: [{ id: "pushed-newest", name: "Newest" }] };
  bridge.emit("catalog_changed", { ...account, type: "models_list" });
  oldAccount.resolve(previous);
  assert.deepEqual((await oldRead).models.map((m) => m.id), ["auto", "pushed-newest"]);
  readAccount = async () => account;

  const oldSession = deferred<Record<string, unknown>>();
  const sessionStarted = deferred<void>();
  readSession = () => { sessionStarted.resolve(); return oldSession.promise; };
  const oldSessionRead = read("/api/sessions/fixture-session/models?refresh=1");
  await sessionStarted.promise;
  const pushedSession = { session_id: "fixture-session", models: [
    { id: "session-newest", name: "Session newest", supportedReasoningEfforts: ["future-effort"] },
  ] };
  bridge.emit("catalog_changed", { ...pushedSession, type: "session_models_list" });
  oldSession.resolve(session);
  assert.deepEqual((await oldSessionRead).models.map((m) => m.id), ["session-newest"]);

  connected = false;
  assert.equal((await read("/api/models?refresh=1")).stale, true);
  const offline = await read("/api/sessions/fixture-session/models");
  assert.equal(offline.stale, true);
  assert.deepEqual(offline.models.map((m) => m.id), ["session-newest"]);
  connected = true;
  account = { models: [] };
  session = { models: [], session_id: "fixture-session" };
  readSession = async () => session;
  bridge.emit("catalog_changed", { ...account, type: "models_list" });
  const empty = await read("/api/models");
  assert.deepEqual(empty.models, [], "withdrawn offerings don't leave an old model list in place");
  assert.deepEqual(empty.autoTiers, []);
  const emptySwitch = await fetch(`${base}/api/sessions/fixture-session/config`, {
    method: "POST", headers, body: JSON.stringify({ model: "original" }),
  });
  assert.equal(emptySwitch.status, 400);
  assert.match(String((await emptySwitch.json() as { error: string }).error), /isn't available/);
  assert.equal(switches, 0);
});
