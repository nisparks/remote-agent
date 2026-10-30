import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { WebSocket } from "ws";
import { DesktopAppBridge } from "../src/desktop-bridge.js";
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
