import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import type { PendingPermissionRequest } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-permissions-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
const { applyPermissionEvent } = await import("../src/permissions.js");
const { EventLogIndexer } = await import("../src/event-log.js");
const { SessionStateStore } = await import("../src/session-store.js");
const { DesktopAppBridge } = await import("../src/desktop-bridge.js");
const { RemoteAgentServer } = await import("../src/server.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

type Event = Record<string, unknown>;
const requested = (requestId: string, extra: Record<string, unknown> = {}): Event => ({
  type: "permission.requested", timestamp: "2026-11-05T01:00:00Z",
  data: {
    requestId,
    permissionRequest: { kind: "shell", toolCallId: `tool-${requestId}`, shellType: "powershell", fullCommandText: "Get-Location" },
    promptRequest: { kind: "commands", fullCommandText: "Get-Location", canOfferSessionApproval: false },
    ...extra,
  },
});
const completed = (requestId: string, kind = "approved"): Event => ({
  type: "permission.completed", data: { requestId, result: { kind }, decisionSource: "human_response" },
});

function writeSession(id: string, events: Event[]) {
  const folder = path.join(home, ".copilot", "session-state", id);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "workspace.yaml"), `name: Test session\ncwd: ${home}\n`);
  const file = path.join(folder, "events.jsonl");
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  return file;
}

it("tracks concurrent native requests, hook resolutions, owners and exact completions", () => {
  const pending = new Map<string, PendingPermissionRequest>();
  applyPermissionEvent(pending, requested("a", { ownerSessionId: "s1" }));
  applyPermissionEvent(pending, { ...requested("b", { ownerAgentId: "mux" }), agentId: "sub" });
  applyPermissionEvent(pending, requested("hook", { resolvedByHook: true }));
  applyPermissionEvent(pending, { type: "assistant.message", data: { content: "permission.requested: run this" } });
  applyPermissionEvent(pending, { type: "session.idle" });
  applyPermissionEvent(pending, { type: "user.message", data: { content: "continue" } });
  assert.deepEqual([...pending.keys()], ["a", "b"]);
  assert.equal(pending.get("a")?.ownerSessionId, "s1");
  assert.equal(pending.get("b")?.agentId, "sub");
  assert.equal(pending.get("a")?.request.fullCommandText, "Get-Location");
  applyPermissionEvent(pending, completed("different"));
  applyPermissionEvent(pending, completed("a", "denied-interactively-by-user"));
  assert.deepEqual([...pending.keys()], ["b"]);
  applyPermissionEvent(pending, { type: "session.start" });
  assert.equal(pending.size, 0);
});

it("persists unresolved permissions beyond the metadata cap, drops completed ones and reindexes rotated logs", async () => {
  const file = writeSession("indexed", [
    { type: "session.start" }, requested("keep"), requested("done"), completed("done"),
    ...Array.from({ length: 650 }, (_, i) => ({ type: "subagent.started", data: { toolCallId: String(i) } })),
  ]);
  const indexFile = path.join(home, "permission-index.json");
  const first = new EventLogIndexer(true, indexFile);
  assert.deepEqual((await first.refresh("indexed", file)).pendingPermissions.map((p) => p.requestId), ["keep"]);
  first.stop();
  const second = new EventLogIndexer(true, indexFile);
  assert.deepEqual(second.get("indexed")?.pendingPermissions.map((p) => p.requestId), ["keep"]);
  fs.appendFileSync(file, JSON.stringify(completed("keep")) + "\n");
  assert.equal((await second.refresh("indexed", file)).pendingPermissions.length, 0);
  fs.writeFileSync(file, JSON.stringify(requested("replacement")) + "\n");
  assert.deepEqual((await second.refresh("indexed", file)).pendingPermissions.map((p) => p.requestId), ["replacement"]);
  second.stop();
});

it("recovers requests from history before indexing, refreshes stale cache, and removes resolved prompts", async () => {
  const file = writeSession("history", [requested("a"), requested("b"), completed("a"), { type: "session.idle" }]);
  const store = new SessionStateStore({ persistEventIndex: false });
  try {
    assert.deepEqual(store.getSessionPermissions("history").map((p) => p.requestId), ["b"]);
    assert.equal(store.getSessionConversationAndArtifacts("history").awaitingPermission?.requestId, "b");
    await store.getFreshSessionPermissions("history");
    fs.appendFileSync(file, JSON.stringify(completed("b")) + "\n");
    assert.equal((await store.getFreshSessionPermissions("history")).length, 0);
    assert.equal(store.getSessionPermissions("history").length, 0);
  } finally { store.stopBackgroundWork(); }
});

it("waits for matching native completion, sends one-time decisions, and surfaces refusal/disconnection", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Record<string, unknown>[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Record<string, unknown>) => { sent.push(payload); return true; });
  let done = false;
  const reply = bridge.respondToPermission({ sessionId: "s", requestId: "p", approved: true }).then((result) => { done = true; return result; });
  assert.deepEqual(sent[0], { type: "respond_to_permission", session_id: "s", request_id: "p", result: "approve-once" });
  bridge.emit("desktop_message", { type: "session_event", session_id: "other", event: completed("p") });
  bridge.emit("desktop_message", { type: "session_event", session_id: "s", event: completed("other") });
  await Promise.resolve();
  assert.equal(done, false);
  bridge.emit("desktop_message", { type: "session_event", session_id: "s", event: completed("p") });
  assert.equal(await reply, "approved");
  assert.equal(bridge.listenerCount("desktop_message"), 0);

  const denial = bridge.respondToPermission({ sessionId: "s", requestId: "d", approved: false });
  assert.equal(sent.at(-1)?.result, "reject");
  bridge.emit("desktop_message", { type: "session_event", session_id: "s", event: completed("d", "denied-interactively-by-user") });
  assert.equal(await denial, "denied-interactively-by-user");
  const refused = bridge.respondToPermission({ sessionId: "s", requestId: "e", approved: true });
  bridge.emit("desktop_message", { type: "error", request_id: "e", message: "Request expired" });
  await assert.rejects(refused, /expired/);
  const disconnected = bridge.respondToPermission({ sessionId: "s", requestId: "f", approved: true });
  bridge.emit("disconnected");
  await assert.rejects(disconnected, /disconnected before confirmation/);
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("reports missing native confirmation as a timeout, never as successful approval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = new DesktopAppBridge();
  t.mock.method(bridge, "sendRaw", () => true);
  const pending = bridge.respondToPermission({ sessionId: "s", requestId: "timeout", approved: true });
  const rejected = assert.rejects(pending, /Timed out.*respond_to_permission/);
  t.mock.timers.tick(16_000);
  await rejected;
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("exposes permission controls over the API with auth, freshness, sub-agent, duplicate and failure guards", async (t) => {
  const file = writeSession("api-permissions", [requested("one"), requested("two"), { ...requested("sub", { ownerSessionId: "child-execution" }), agentId: "sub-agent" }]);
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  let connected = true;
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => connected);
  const sends: Array<{ sessionId: string; requestId: string; approved: boolean }> = [];
  let respond = async (params: typeof sends[number]) => {
    const kind = params.approved ? "approved" : "denied-interactively-by-user";
    fs.appendFileSync(file, JSON.stringify(completed(params.requestId, kind)) + "\n");
    return kind;
  };
  t.mock.method(DesktopAppBridge.prototype, "respondToPermission", async (params: typeof sends[number]) => {
    sends.push(params);
    return respond(params);
  });
  t.mock.method(DesktopAppBridge.prototype, "sendMessage", () => { throw new Error("Permission answers must never send steering prompts"); });
  const server = new RemoteAgentServer({ host: "127.0.0.1", port: 0, customToken: "permission-fixture", allowLocalhostBypass: false, enableWanAutoStart: false });
  const { port } = await server.start();
  const url = `http://127.0.0.1:${port}/api/sessions/api-permissions`;
  const headers = { Authorization: "Bearer permission-fixture", "Content-Type": "application/json" };
  const post = (body: unknown, auth = true) => fetch(`${url}/respond-permission`, { method: "POST", headers: auth ? headers : { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    const detail = await (await fetch(url, { headers })).json() as { session: { awaitingPermission: PendingPermissionRequest; pendingPermissions: PendingPermissionRequest[] } };
    assert.equal(detail.session.awaitingPermission.requestId, "one");
    assert.equal(detail.session.pendingPermissions.length, 3);
    assert.equal((await post({ requestId: "one", approved: true }, false)).status, 401);
    for (const body of [null, {}, { requestId: "one", approved: "true" }, { requestId: "", approved: false }]) {
      assert.equal((await post(body)).status, 400);
    }
    assert.equal((await post({ requestId: "not-pending", approved: true })).status, 409);
    connected = false;
    assert.equal((await post({ requestId: "one", approved: true })).status, 503);
    connected = true;
    assert.equal(sends.length, 0);
    const approved = await post({ requestId: "one", approved: true });
    assert.equal(approved.status, 200);
    assert.deepEqual(await approved.json(), { ok: true, result: "approved" });
    assert.equal((await post({ requestId: "one", approved: true })).status, 409);
    assert.equal(sends.length, 1);

    let release!: (result: string) => void;
    let started!: () => void;
    const starting = new Promise<void>((resolve) => { started = resolve; });
    respond = async () => { started(); return new Promise<string>((resolve) => { release = resolve; }); };
    const pending = post({ requestId: "two", approved: false });
    await starting;
    assert.equal((await post({ requestId: "two", approved: false })).status, 409);
    release("denied-interactively-by-user");
    assert.equal((await pending).status, 200);
    assert.equal(sends.length, 2);

    respond = async (params) => {
      fs.appendFileSync(file, JSON.stringify({ ...completed(params.requestId), agentId: "sub-agent" }) + "\n");
      return "approved";
    };
    const subAgent = await post({ requestId: "sub", approved: true });
    assert.equal(subAgent.status, 200);
    assert.deepEqual(sends.at(-1), { sessionId: "api-permissions", requestId: "sub", approved: true });

    fs.appendFileSync(file, JSON.stringify(requested("error")) + "\n");
    respond = async () => { throw new Error("Desktop disconnected before confirmation"); };
    const failed = await post({ requestId: "error", approved: true });
    assert.equal(failed.status, 502);
    assert.match((await failed.json() as { error: string }).error, /not confirmed/);
    const fresh = await (await fetch(url, { headers })).json() as typeof detail;
    assert.ok(fresh.session.pendingPermissions.some((p) => p.requestId === "error"), "failure must retain the request");
  } finally { await server.stop(); }
});
