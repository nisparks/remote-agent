import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it, type TestContext } from "node:test";
import vm from "node:vm";
import type { RemoteSessionSummary, SessionPermissionState } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-tool-permissions-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
const { DesktopAppBridge, DesktopConflictError } = await import("../src/desktop-bridge.js");
const { RemoteAgentServer } = await import("../src/server.js");
const { SessionStateStore } = await import("../src/session-store.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

type Bridge = InstanceType<typeof DesktopAppBridge>;
type Message = Record<string, unknown>;

function receive(bridge: Bridge, message: Message) {
  Reflect.get(bridge, "handleServerMessage").call(bridge, message);
}

function connectedBridge(t: TestContext) {
  const bridge = new DesktopAppBridge();
  Reflect.set(bridge, "ws", {});
  Reflect.set(bridge, "connected", true);
  const sent: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { sent.push(payload); return true; });
  const changes: Array<{ sessionId: string; permissionMode: SessionPermissionState }> = [];
  bridge.on("permission_mode_changed", (change) => changes.push(change));
  return { bridge, sent, changes };
}

it("reads the enforced mode with the desktop's own query and surfaces command errors", async (t) => {
  const { bridge, sent, changes } = connectedBridge(t);
  const read = bridge.getSessionPermissionMode("s");
  assert.equal(sent[0].type, "get_session_permission_mode");
  assert.equal(sent[0].session_id, "s");
  receive(bridge, { type: "command_result", request_id: sent[0].request_id, data: "manual" });
  assert.deepEqual(await read, { effective: "manual", available: ["manual", "allow-all"] });
  assert.equal(changes.length, 1);

  const missing = bridge.getSessionPermissionMode("gone");
  receive(bridge, { type: "command_result", request_id: sent[1].request_id, error: "not found: session gone" });
  await assert.rejects(missing, /not found/);
  const garbled = bridge.getSessionPermissionMode("s");
  receive(bridge, { type: "command_result", request_id: sent[2].request_id, data: "yes" });
  await assert.rejects(garbled, /invalid permission mode/);
  assert.equal(bridge.getSessionPermissionState("gone"), undefined);
});

it("changes tool permissions like the desktop picker and only reports what the runtime enforces", async (t) => {
  const { bridge, sent, changes } = connectedBridge(t);
  const change = bridge.setSessionPermissionMode("s", "allow-all");
  assert.deepEqual({ ...sent[0], request_id: undefined }, {
    type: "set_session_auto_approve", session_id: "s", auto_approve: true, permission_mode: "allow-all", request_id: undefined,
  });
  await assert.rejects(bridge.setSessionPermissionMode("s", "manual"), DesktopConflictError);
  assert.equal(sent.length, 1, "a second change must not race the first");
  // Pushed before the result: what was asked for, not what is enforced.
  receive(bridge, { type: "session_permission_mode_changed", session_id: "s", permission_mode: "allow-all" });
  assert.equal(bridge.getSessionPermissionState("s"), undefined);
  receive(bridge, { type: "command_result", request_id: sent[0].request_id, data: "allow-all" });
  assert.deepEqual(await change, { effective: "allow-all", requested: "allow-all", available: ["manual", "allow-all"] });
  assert.equal(changes.at(-1)?.permissionMode.effective, "allow-all");

  const refused = bridge.setSessionPermissionMode("s", "manual");
  assert.equal(sent[1].auto_approve, false);
  receive(bridge, { type: "command_result", request_id: sent[1].request_id, data: "allow-all" });
  await assert.rejects(refused, /enforces allow-all, not the requested manual/);
  assert.equal(bridge.getSessionPermissionState("s")?.effective, "allow-all");

  receive(bridge, { type: "session_permission_projection", session_id: "s", state: {
    incarnation: "a", revision: 2, requested_mode: "manual", effective_mode: "manual", available_modes: ["manual", "allow-all"],
  } });
  await assert.rejects(bridge.setSessionPermissionMode("s", "assisted"), /doesn't offer assisted/);
  assert.equal(sent.length, 2);
  await assert.rejects(bridge.setSessionPermissionMode("s", "bogus" as never), DesktopConflictError);

  const failed = bridge.setSessionPermissionMode("s", "allow-all");
  receive(bridge, { type: "error", request_id: sent[2].request_id, message: "Native refusal" });
  await assert.rejects(failed, /Native refusal/);
  Reflect.set(bridge, "connected", false);
  await assert.rejects(bridge.setSessionPermissionMode("s", "allow-all"), /not connected/);
});

it("orders projections by incarnation and revision and forgets state when the desktop goes away", (t) => {
  const { bridge, changes } = connectedBridge(t);
  const project = (incarnation: string, revision: number, effective: string, available = ["manual", "assisted", "allow-all"]) =>
    receive(bridge, { type: "session_permission_projection", session_id: "s", state: {
      incarnation, revision, requested_mode: "allow-all", effective_mode: effective, available_modes: available,
    } });
  project("a", 3, "manual");
  assert.deepEqual(bridge.getSessionPermissionState("s"), {
    effective: "manual", requested: "allow-all", available: ["manual", "assisted", "allow-all"],
  });
  project("a", 3, "allow-all");
  project("a", 2, "allow-all");
  assert.equal(bridge.getSessionPermissionState("s")?.effective, "manual", "stale projections are ignored");
  project("b", 1, "allow-all");
  assert.equal(bridge.getSessionPermissionState("s")?.effective, "allow-all", "a restarted session starts a new sequence");
  project("b", 2, "allow-all");
  assert.equal(changes.length, 2, "unchanged state is not re-broadcast");
  receive(bridge, { type: "session_permission_projection", session_id: "s", state: { incarnation: "b", revision: 3 } });
  assert.equal(bridge.getSessionPermissionState("s")?.effective, "allow-all");
  bridge.stop();
  assert.equal(bridge.getSessionPermissionState("s"), undefined);
});

it("ensures a new session's mode, applying it only when the runtime started otherwise", async (t) => {
  const bridge = new DesktopAppBridge();
  Reflect.set(bridge, "connected", true);
  let current = "allow-all";
  const sets: string[] = [];
  const reads = t.mock.method(bridge, "getSessionPermissionMode", async () => ({ effective: current, available: [] }));
  t.mock.method(bridge, "setSessionPermissionMode", async (_id: string, mode: string) => {
    sets.push(mode);
    current = mode;
    return { effective: mode, available: [] };
  });
  assert.equal((await bridge.ensureSessionPermissionMode("s", "allow-all")).effective, "allow-all");
  assert.deepEqual(sets, []);
  current = "manual";
  assert.equal((await bridge.ensureSessionPermissionMode("s", "allow-all")).effective, "allow-all");
  assert.deepEqual(sets, ["allow-all"]);

  let failures = 1;
  reads.mock.mockImplementation(async () => {
    if (failures-- > 0) throw new Error("not found: session s");
    return { effective: "manual", available: [] };
  });
  assert.equal((await bridge.ensureSessionPermissionMode("s", "manual", 2)).effective, "manual", "retries while the session starts");

  let firstRead = true;
  reads.mock.mockImplementation(async () => {
    if (firstRead) {
      firstRead = false;
      setTimeout(() => receive(bridge, {
        type: "session_permission_mode_changed",
        session_id: "race",
        permission_mode: "manual",
        effective_permission_mode: "manual",
      }), 0);
      throw new Error("session is still starting");
    }
    return { effective: "manual", requested: "manual", available: [] };
  });
  await assert.rejects(
    bridge.ensureSessionPermissionMode("race", "allow-all", 2),
    /keeping the latest desktop selection/
  );
  assert.deepEqual(sets, ["allow-all"], "creation must not override a later explicit permission choice");

  reads.mock.mockImplementation(async () => { throw new Error("still starting"); });
  await assert.rejects(bridge.ensureSessionPermissionMode("s", "manual", 1), /still starting/);
});

it("serves and changes tool permissions over the authenticated API without guessing", async (t) => {
  let connected = true;
  let state: SessionPermissionState | undefined = { effective: "manual", requested: "allow-all", available: ["manual", "allow-all"] };
  let failure: Error | null = null;
  const sets: string[] = [];
  const persisted: RemoteSessionSummary = {
    id: "fixture", title: "Fixture", sessionType: "project", isRunning: false, mode: "autopilot",
    createdAt: "", updatedAt: "", counts: { turns: 0, artifacts: 0, images: 0, models3d: 0, todos: 0, todosDone: 0 },
  };
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => connected);
  t.mock.method(DesktopAppBridge.prototype, "getSessionPermissionState", () => state);
  t.mock.method(DesktopAppBridge.prototype, "getSessionPermissionMode", async () => state);
  t.mock.method(DesktopAppBridge.prototype, "setSessionPermissionMode", async (_id: string, mode: "manual" | "allow-all") => {
    sets.push(mode);
    if (failure) throw failure;
    state = { effective: mode, requested: mode, available: ["manual", "allow-all"] };
    return state;
  });
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ ...persisted }]);
  const token = "permission-fixture";
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: token, allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const route = (session = "fixture") => `${base}/api/sessions/${session}/permission-mode`;
  const post = (body: unknown, session = "fixture") =>
    fetch(route(session), { method: "POST", headers, body: JSON.stringify(body) });

  assert.equal((await fetch(route(), { method: "POST", body: JSON.stringify({ mode: "allow-all" }) })).status, 401);
  for (const invalid of [null, [], {}, { mode: "approve" }, { mode: "autopilot" }, { mode: "allow-all", sessionId: "other" }]) {
    assert.equal((await post(invalid)).status, 400, JSON.stringify(invalid));
  }
  assert.deepEqual(sets, []);
  connected = false;
  assert.equal((await post({ mode: "allow-all" })).status, 503);
  connected = true;
  assert.equal((await post({ mode: "allow-all" }, "absent")).status, 404);
  assert.deepEqual(sets, []);

  const read = await fetch(route(), { headers });
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { ok: true, permissionMode: state });
  const list = await (await fetch(`${base}/api/sessions`, { headers })).json() as { sessions: RemoteSessionSummary[] };
  assert.equal(list.sessions[0].permissionMode?.effective, "manual");
  const detail = await (await fetch(`${base}/api/sessions/fixture`, { headers })).json() as { session: RemoteSessionSummary };
  assert.equal(detail.session.permissionMode?.requested, "allow-all");

  const changed = await post({ mode: "allow-all" });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json() as { permissionMode: SessionPermissionState }).permissionMode.effective, "allow-all");
  failure = new DesktopConflictError("A tool-permission change is already awaiting desktop confirmation.");
  const conflict = await post({ mode: "manual" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { permissionMode: SessionPermissionState }).permissionMode.effective, "allow-all");
  failure = new Error("The desktop enforces allow-all, not the requested manual.");
  const refused = await post({ mode: "manual" });
  assert.equal(refused.status, 502);
  assert.match((await refused.json() as { error: string }).error, /not confirmed: The desktop enforces allow-all/);
  assert.deepEqual(sets, ["allow-all", "manual", "manual"]);
});

class Element {
  innerHTML = "";
  textContent = "";
  value = "";
  disabled = false;
  title = "";
  focused = false;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, Array<(event: unknown) => unknown>>();
  classList = {
    toggle: (name: string, value: boolean) => value ? this.classes.add(name) : this.classes.delete(name),
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    contains: (name: string) => this.classes.has(name),
  };
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, fn: (event: unknown) => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), fn]);
  }
  async dispatch(name: string, event: unknown) {
    for (const fn of this.listeners.get(name) || []) await fn(event);
  }
  contains() { return false; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() { this.focused = true; }
}

type UiSession = { id: string; title: string; mode: string; permissionMode?: SessionPermissionState | null };

function ui(session: UiSession) {
  const html = fs.readFileSync(new URL("../src/public/index.html", import.meta.url), "utf8");
  const source = fs.readFileSync(new URL("../src/public/app.js", import.meta.url), "utf8");
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  const requests: Array<{ url: string; body?: Message }> = [];
  const toasts: Array<{ message: string; kind: string }> = [];
  const control = {
    respond: async (url: string, body?: Message): Promise<unknown> => {
      if (url.endsWith("/permission-mode")) {
        return { ok: true, permissionMode: body ? { effective: body.mode, requested: body.mode, available: ["manual", "allow-all"] } : session.permissionMode };
      }
      if (url.endsWith("/mode")) return { ok: true, mode: body?.mode };
      return {};
    },
  };
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { addEventListener() {}, history: { state: null, pushState() {}, back() {} } },
    console: { warn() {}, error() {} },
    CSS: { escape: (value: string) => value },
    document: {
      getElementById: (id: string) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    testRequest: async (url: string, options?: { body?: Message }) => {
      const body = options?.body ? JSON.parse(JSON.stringify(options.body)) as Message : undefined;
      requests.push({ url, body });
      return control.respond(url, body);
    },
    testToast: (message: string, kind = "info") => toasts.push({ message, kind }),
  });
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, "") + `
    apiFetch = testRequest;
    showToast = testToast;
    renderSessionHeader = () => { renderSessionModeControl(); renderWorkspaceStatusBar(); };
    scheduleActiveSessionRefresh = () => {};
    scheduleSessionsListRefresh = () => {};
    schedulePrefetchTopSessions = () => {};
    renderTurns = () => {};
    renderStagedAttachments = () => {};
    loadSessionModelCatalog = async () => {};
    loadModelCatalog = async () => {};
    setupEventListeners();
  `, context);
  const app = vm.runInContext(`({
    select(session) {
      state.activeSession = session;
      state.activeSessionId = session.id;
      state.sessions = [session];
      state.hostStatus = { hostname: "Desk" };
      renderSessionHeader();
    },
    session: () => state.activeSession,
    event: handleLiveWsMessage,
    open: openPermissionMode,
    setMode: updateSessionMode,
    submit() { return applyPermissionMode({ preventDefault() {} }); },
  })`, context) as {
    select(session: UiSession): void; session(): UiSession; event(message: Message): void;
    open(): void; setMode(mode: string): Promise<void>; submit(): Promise<void>;
  };
  app.select(session);
  const el = (id: string) => {
    const element = elements.get(id);
    assert.ok(element, `Missing HTML control: ${id}`);
    return element;
  };
  const choose = (mode: string) => el("permissionModeOptions").dispatch("change", { target: { name: "permissionMode", value: mode } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { ...app, el, choose, settle, requests, toasts, control };
}

const manualState: SessionPermissionState = { effective: "manual", available: ["manual", "allow-all"] };

it("warns on the phone when Autopilot can't use tools and follows pushed desktop changes", async () => {
  const phone = ui({ id: "s", title: "Mesh <to> Solid", mode: "autopilot", permissionMode: manualState });
  const bar = phone.el("workspaceStatusBar").innerHTML;
  assert.match(bar, /^<button id="toolPermissionPill" class="ws-pill ws-pill-warn"/, "the warning leads the status bar");
  assert.match(bar, /Always ask · blocks Autopilot/);

  phone.event({ type: "session_permission_updated", sessionId: "s", permissionMode: { effective: "allow-all", available: ["manual", "allow-all"] } });
  assert.equal(phone.session().permissionMode?.effective, "allow-all");
  assert.doesNotMatch(phone.el("workspaceStatusBar").innerHTML, /ws-pill-warn/);
  assert.match(phone.el("workspaceStatusBar").innerHTML, /Tools <span[^>]*>Approve all</);
  phone.event({ type: "session_permission_updated", sessionId: "s", permissionMode: { effective: "sometimes" } });
  phone.event({ type: "session_permission_updated", sessionId: "s", permissionMode: null });
  assert.equal(phone.session().permissionMode?.effective, "allow-all", "malformed pushes are ignored");

  const unknown = ui({ id: "u", title: "Fresh", mode: "interactive", permissionMode: null });
  assert.match(unknown.el("workspaceStatusBar").innerHTML, /Tools <span[^>]*>Unknown</);
});

it("explains Always ask after switching to Autopilot instead of claiming success", async () => {
  const phone = ui({ id: "s", title: "Chat", mode: "interactive", permissionMode: manualState });
  await phone.setMode("autopilot");
  assert.equal(phone.toasts.at(-1)?.kind, "warn");
  assert.match(phone.toasts.at(-1)!.message, /Always ask rejects tool requests in Autopilot/);
  const allowed = ui({ id: "a", title: "Chat", mode: "interactive", permissionMode: { effective: "allow-all", available: ["manual", "allow-all"] } });
  await allowed.setMode("autopilot");
  assert.deepEqual(allowed.toasts.at(-1), { message: "Desktop mode: autopilot.", kind: "ok" });
});

it("changes a session's tool permissions only on an explicit, confirmed choice", async () => {
  const phone = ui({ id: "s", title: "Mesh <to> Solid", mode: "autopilot", permissionMode: { ...manualState, requested: "allow-all" } });
  phone.open();
  await phone.settle();
  assert.deepEqual(phone.requests.map((r) => [r.url, r.body]), [["/api/sessions/s/permission-mode", undefined]]);
  assert.ok(phone.el("permissionModeModal").classes.has("open"));
  const summary = phone.el("permissionModeSession").textContent;
  assert.match(summary, /Mesh <to> Solid on Desk\. Agent mode: autopilot\. Desktop enforces: Always ask\./);
  assert.match(summary, /Approve all was requested, but the desktop enforces Always ask/);
  assert.match(summary, /Autopilot rejects tool requests/);
  const options = phone.el("permissionModeOptions").innerHTML;
  assert.match(options, /value="manual" checked/);
  assert.match(options, /Always ask<span class="permission-mode-current">Current/);
  assert.match(options, /Auto-approves every tool, file and URL request/);
  assert.doesNotMatch(options, /Assisted/, "Assisted is offered only where the desktop allows it");
  assert.equal(phone.el("applyPermissionModeBtn").disabled, true, "re-applying the current mode is pointless");

  await phone.submit();
  assert.equal(phone.requests.length, 1, "nothing is sent without a choice");
  await phone.choose("allow-all");
  assert.equal(phone.el("applyPermissionModeBtn").disabled, false);
  let release!: () => void;
  const respond = phone.control.respond;
  phone.control.respond = async (url, body) => {
    await new Promise<void>((resolve) => { release = resolve; });
    return respond(url, body);
  };
  const pending = phone.submit();
  await phone.submit();
  assert.equal(phone.el("applyPermissionModeBtn").textContent, "Waiting for the desktop...");
  assert.equal(phone.el("permissionModeFields").disabled, true);
  release();
  await pending;
  assert.deepEqual(phone.requests.slice(1).map((r) => [r.url, r.body]), [["/api/sessions/s/permission-mode", { mode: "allow-all" }]]);
  assert.equal(phone.session().permissionMode?.effective, "allow-all");
  assert.equal(phone.el("permissionModeStatus").textContent, "Desktop confirmed: Approve all.");
  assert.doesNotMatch(phone.el("workspaceStatusBar").innerHTML, /ws-pill-warn/);
  assert.deepEqual(phone.toasts.at(-1), { message: "Tool permissions: Approve all.", kind: "ok" });
});

it("shows the desktop's real state when a change is refused and offers Assisted only with its warning", async () => {
  const phone = ui({ id: "s", title: "Chat", mode: "autopilot", permissionMode: { effective: "manual", available: ["manual", "assisted", "allow-all"] } });
  phone.open();
  await phone.settle();
  const options = phone.el("permissionModeOptions").innerHTML;
  assert.match(options, /Assisted \(Experimental\)/);
  assert.match(options, /Not a security boundary/);
  await phone.choose("allow-all");
  phone.control.respond = async () => {
    throw Object.assign(new Error("Tool permissions not confirmed: The desktop enforces manual."), {
      status: 502, data: { permissionMode: { effective: "manual", requested: "allow-all", available: ["manual", "allow-all"] } },
    });
  };
  await phone.submit();
  assert.equal(phone.el("permissionModeStatus").textContent, "Tool permissions not confirmed: The desktop enforces manual.");
  assert.ok(phone.el("permissionModeStatus").classes.has("error"));
  assert.equal(phone.session().permissionMode?.requested, "allow-all");
  assert.equal(phone.session().permissionMode?.effective, "manual");
  assert.match(phone.el("workspaceStatusBar").innerHTML, /ws-pill-warn/);
  assert.equal(phone.el("applyPermissionModeBtn").disabled, false, "the user can retry");
});
