import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import type { RemoteSessionSummary } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-session-mode-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
const { DesktopAppBridge } = await import("../src/desktop-bridge.js");
const { RemoteAgentServer } = await import("../src/server.js");
const { SessionStateStore } = await import("../src/session-store.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

type Bridge = InstanceType<typeof DesktopAppBridge>;
type Message = Record<string, unknown>;
function receive(bridge: Bridge, message: Message) {
  Reflect.get(bridge, "handleServerMessage").call(bridge, message);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("confirms only the target session's native mode, not socket dispatch or permission state", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { sent.push(payload); return true; });
  receive(bridge, { type: "session_state_result", session_id: "target", mode: "interactive" });
  assert.equal(bridge.getSessionMode("target"), "interactive");
  let finished = false;
  const change = bridge.setSessionMode("target", "autopilot").then((mode) => { finished = true; return mode; });
  assert.equal(sent[0].type, "set_session_mode");
  assert.equal(sent[0].mode, "autopilot");
  assert.equal(typeof sent[0].request_id, "string");
  assert.equal(bridge.getSessionMode("target"), "interactive");
  receive(bridge, { type: "session_mode_changed", session_id: "other", new_mode: "autopilot" });
  receive(bridge, { type: "session_permission_mode_changed", session_id: "target", mode: "autopilot" });
  await Promise.resolve();
  assert.equal(finished, false);
  await assert.rejects(bridge.setSessionMode("target", "plan"), /already awaiting/);
  assert.equal(sent.length, 1);
  receive(bridge, { type: "session_mode_changed", session_id: "target", old_mode: "interactive", new_mode: "autopilot" });
  assert.equal(await change, "autopilot");
  assert.equal(bridge.getSessionMode("target"), "autopilot");
  receive(bridge, { type: "session_mode_changed", session_id: "target", new_mode: "plan" });
  assert.equal(bridge.getSessionMode("target"), "plan", "later native changes remain authoritative");
  receive(bridge, { type: "session_mode_changed", session_id: "target", new_mode: "unknown" });
  assert.equal(bridge.getSessionMode("target"), "plan");
  const superseded = bridge.setSessionMode("target", "autopilot");
  receive(bridge, { type: "session_mode_result", session_id: "target", mode: "autopilot" });
  receive(bridge, { type: "session_mode_changed", session_id: "target", new_mode: "interactive" });
  await assert.rejects(superseded, /confirmed interactive/);
  assert.equal(bridge.getSessionMode("target"), "interactive", "an older acknowledgment cannot overwrite a newer event");
  bridge.stop();
  assert.equal(bridge.getSessionMode("target"), undefined);
});

it("accepts native mode-result acknowledgments and surfaces conflicts, errors and disconnection", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { sent.push(payload); return true; });
  const change = bridge.setSessionMode("s", "autopilot");
  receive(bridge, { type: "session_mode_result", session_id: "s", mode: "autopilot" });
  assert.equal(await change, "autopilot");
  const conflict = bridge.setSessionMode("s", "autopilot");
  receive(bridge, { type: "session_mode_result", session_id: "s", mode: "interactive" });
  await assert.rejects(conflict, /confirmed interactive/);
  assert.equal(bridge.getSessionMode("s"), "interactive");
  const refused = bridge.setSessionMode("s", "plan");
  receive(bridge, { type: "error", request_id: sent.at(-1)?.request_id, message: "Mode refused by desktop" });
  await assert.rejects(refused, /Mode refused by desktop/);
  const disconnected = bridge.setSessionMode("s", "plan");
  bridge.emit("disconnected");
  await assert.rejects(disconnected, /disconnected before confirmation/);
  assert.equal(bridge.listenerCount("desktop_message"), 0);
  t.mock.method(bridge, "sendRaw", () => false);
  await assert.rejects(bridge.setSessionMode("s", "plan"), /not connected/);
});

it("times out without claiming a mode change succeeded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = new DesktopAppBridge();
  t.mock.method(bridge, "sendRaw", () => true);
  const result = assert.rejects(bridge.setSessionMode("s", "autopilot"), /Timed out/);
  t.mock.timers.tick(15_001);
  await result;
  assert.equal(bridge.getSessionMode("s"), undefined);
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("does not resend a mode with ordinary messages and awaits explicit legacy mode changes before sending", async (t) => {
  const bridge = new DesktopAppBridge();
  Reflect.set(bridge, "connected", true);
  const modes: Message[] = [];
  const messages: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { modes.push(payload); return true; });
  t.mock.method(bridge, "request", async (payload: Message) => {
    messages.push(payload);
    return { type: "session_message_sent" };
  });
  await bridge.sendMessage({ sessionId: "s", prompt: "ordinary" });
  assert.equal(modes.length, 0);
  const explicit = bridge.sendMessage({ sessionId: "s", prompt: "legacy", mode: "autopilot" });
  assert.equal(messages.length, 1);
  receive(bridge, { type: "session_mode_changed", session_id: "s", new_mode: "autopilot" });
  await explicit;
  assert.equal(messages.length, 2);
  const refused = bridge.sendMessage({ sessionId: "s", prompt: "do not send", mode: "plan" });
  receive(bridge, { type: "error", request_id: modes.at(-1)?.request_id, message: "Refused" });
  await assert.rejects(refused, /Refused/);
  assert.equal(messages.length, 2);
});

it("keeps both mode APIs honest and displays native confirmation over stale persisted snapshots", async (t) => {
  let bridge!: Bridge;
  let connected = true;
  let dispatched = deferred<Message>();
  const sent: Message[] = [];
  const persisted: RemoteSessionSummary = {
    id: "fixture", title: "Fixture", sessionType: "project", isRunning: false, mode: "interactive",
    createdAt: "", updatedAt: "", counts: { turns: 0, artifacts: 0, images: 0, models3d: 0, todos: 0, todosDone: 0 },
  };
  t.mock.method(DesktopAppBridge.prototype, "start", function (this: Bridge) { bridge = this; });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => connected);
  t.mock.method(DesktopAppBridge.prototype, "sendRaw", (payload: Message) => {
    if (payload.type === "set_session_mode") { sent.push(payload); dispatched.resolve(payload); }
    return true;
  });
  t.mock.method(SessionStateStore.prototype, "listSessions", () => [{ ...persisted }]);
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "mode-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer mode-fixture", "Content-Type": "application/json" };
  const post = (route: string, body: unknown, session = "fixture") => fetch(`${base}/api/sessions/${session}/${route}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  for (const route of ["mode", "config"]) {
    for (const invalid of [null, [], { mode: "allow-all" }, { mode: null }]) {
      assert.equal((await post(route, invalid)).status, 400);
    }
    connected = false;
    assert.equal((await post(route, { mode: "autopilot" })).status, 503);
    connected = true;
    assert.equal((await post(route, { mode: "autopilot" }, "absent")).status, 404);
    dispatched = deferred<Message>();
    let finished = false;
    const response = post(route, { mode: "autopilot" }).then((r) => { finished = true; return r; });
    await dispatched.promise;
    assert.equal(finished, false);
    assert.equal(bridge.getSessionMode("fixture"), route === "mode" ? undefined : "interactive");
    receive(bridge, { type: "session_mode_result", session_id: "fixture", mode: "autopilot" });
    assert.equal((await response).status, 200);
    const list = await (await fetch(`${base}/api/sessions`, { headers })).json() as { sessions: RemoteSessionSummary[] };
    const detail = await (await fetch(`${base}/api/sessions/fixture`, { headers })).json() as { session: RemoteSessionSummary };
    assert.equal(list.sessions[0].mode, "autopilot");
    assert.equal(detail.session.mode, "autopilot");
    assert.equal(persisted.mode, "interactive", "the companion does not rewrite the desktop database");
    receive(bridge, { type: "session_mode_changed", session_id: "fixture", new_mode: "interactive" });
    dispatched = deferred<Message>();
    const denied = post(route, { mode: "autopilot" });
    const payload = await dispatched.promise;
    receive(bridge, { type: "error", request_id: payload.request_id, message: "Native refusal" });
    assert.equal((await denied).status, 502);
  }
  assert.ok(sent.every((m) => m.type === "set_session_mode"));
});
