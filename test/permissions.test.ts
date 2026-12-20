import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import type { PendingPermissionRequest } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-permissions-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
const { applyPermissionEvent, canApproveWritesForSession, withPermissionOptions } = await import("../src/permissions.js");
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
const writeRequested = (requestId: string, capable = true, extra: Record<string, unknown> = {}): Event => requested(requestId, {
  permissionRequest: { kind: "write", toolCallId: `tool-${requestId}`, fileName: "C:\\repo\\new.txt", canOfferSessionApproval: capable },
  promptRequest: { kind: "write", canOfferSessionApproval: capable },
  ...extra,
});
const completed = (requestId: string, kind = "approved", approval?: Record<string, unknown>): Event => ({
  type: "permission.completed", data: { requestId, result: { kind, ...(approval ? { approval } : {}) }, decisionSource: "human_response" },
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

it("derives session write capability from the native prompt, not cached/client option flags", () => {
  const pending = new Map<string, PendingPermissionRequest>();
  applyPermissionEvent(pending, writeRequested("write"));
  const write = pending.get("write")!;
  assert.equal(canApproveWritesForSession(write), true);
  assert.equal(withPermissionOptions(write).canApproveWritesForSession, true);
  assert.equal(write.canApproveWritesForSession, undefined, "do not mutate stored requests");
  assert.equal(withPermissionOptions({ ...write, canApproveWritesForSession: false }).canApproveWritesForSession, true);
  assert.equal(canApproveWritesForSession({ ...write, prompt: undefined }), true);
  assert.equal(canApproveWritesForSession({ ...write, kind: "shell" }), false);
  assert.equal(canApproveWritesForSession({ ...write, request: { kind: "shell" } }), false);
  assert.equal(canApproveWritesForSession({ ...write, prompt: { kind: "commands", canOfferSessionApproval: true } }), false);
  for (const flag of [false, undefined, null, "true", 1]) {
    const unsupported = { ...write, canApproveWritesForSession: true, prompt: { kind: "write", canOfferSessionApproval: flag } };
    assert.equal(withPermissionOptions(unsupported).canApproveWritesForSession, false);
  }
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

it("drops prompts whose runtime shut down or was replaced, including ones cached by older indexes", async () => {
  const pending = new Map<string, PendingPermissionRequest>();
  applyPermissionEvent(pending, requested("a"));
  applyPermissionEvent(pending, { type: "session.shutdown", agentId: "sub" });
  applyPermissionEvent(pending, { type: "session.resume", agentId: "sub" });
  assert.deepEqual([...pending.keys()], ["a"], "a sub-agent's lifecycle doesn't end the session's prompts");
  applyPermissionEvent(pending, { type: "session.shutdown" });
  assert.equal(pending.size, 0);
  applyPermissionEvent(pending, requested("b"));
  applyPermissionEvent(pending, { type: "session.resume" });
  assert.equal(pending.size, 0);

  // The app reloads a session (shutdown, then resume) while an extension's access prompt is open; it asks
  // again in the new runtime and no longer knows the first request.
  const file = writeSession("reloaded", [
    { type: "session.resume" }, requested("old"), { type: "session.shutdown", data: { shutdownType: "routine" } },
    { type: "session.resume" }, requested("new"),
  ]);
  const store = new SessionStateStore({ persistEventIndex: false });
  try {
    assert.deepEqual(store.getSessionPermissions("reloaded").map((p) => p.requestId), ["new"]);
    assert.deepEqual((await store.getFreshSessionPermissions("reloaded")).map((p) => p.requestId), ["new"]);
  } finally { store.stopBackgroundWork(); }

  const indexFile = path.join(home, "upgraded-index.json");
  const fresh = new EventLogIndexer(true, indexFile);
  const index = await fresh.refresh("reloaded", file);
  fresh.stop();
  assert.deepEqual(index.metaLines.map(({ line }) => JSON.parse(line).type), [], "lifecycle events aren't kept as metadata");
  const stale = { ...index, pendingPermissions: [{ ...index.pendingPermissions[0], requestId: "old" }] };
  fs.writeFileSync(indexFile, JSON.stringify({ version: 4, sessions: { reloaded: stale, quiet: { ...index, pendingPermissions: [] } } }));
  const upgraded = new EventLogIndexer(true, indexFile);
  assert.equal(upgraded.get("reloaded"), undefined, "an older index's pending prompts are rescanned, not trusted");
  assert.ok(upgraded.get("quiet"), "indexes without pending prompts are kept");
  assert.deepEqual((await upgraded.refresh("reloaded", file)).pendingPermissions.map((p) => p.requestId), ["new"]);
  upgraded.stop();
  fs.writeFileSync(indexFile, JSON.stringify({ version: 5, sessions: { reloaded: stale } }));
  const current = new EventLogIndexer(true, indexFile);
  assert.deepEqual(current.get("reloaded")?.pendingPermissions.map((p) => p.requestId), ["old"]);
  current.stop();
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
  for (const sessionApproval of [undefined, { kind: "write" as const }]) {
    const pending = bridge.respondToPermission({ sessionId: "s", requestId: "timeout", approved: true, sessionApproval });
    const rejected = assert.rejects(pending, /Timed out.*respond_to_permission/);
    t.mock.timers.tick(16_000);
    await rejected;
  }
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("sends native session-write decisions on the emitting session and requires the matching approval scope", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Record<string, unknown>[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Record<string, unknown>) => { sent.push(payload); return true; });
  const params = { sessionId: "root", requestId: "write", approved: true, sessionApproval: { kind: "write" as const } };
  let done = false;
  const pending = bridge.respondToPermission(params).then((result) => { done = true; return result; });
  assert.deepEqual(sent[0], {
    type: "respond_to_permission", session_id: "root", request_id: "write",
    result: "approve-for-session", approval: { kind: "write" },
  });
  bridge.emit("desktop_message", { type: "session_event", session_id: "child-execution", event: completed("write", "approved-for-session", { kind: "write" }) });
  bridge.emit("desktop_message", { type: "session_event", session_id: "root", event: completed("another", "approved-for-session", { kind: "write" }) });
  await Promise.resolve();
  assert.equal(done, false);
  bridge.emit("desktop_message", { type: "session_event", session_id: "root", event: { ...completed("write", "approved-for-session", { kind: "write" }), agentId: "sub-agent" } });
  assert.equal(await pending, "approved-for-session");

  for (const approval of [undefined, { kind: "commands", commandIdentifiers: ["python"] }]) {
    const mismatched = bridge.respondToPermission(params);
    bridge.emit("desktop_message", { type: "session_event", session_id: "root", event: completed("write", "approved-for-session", approval) });
    await assert.rejects(mismatched, /did not confirm a session-scoped file-write approval/);
  }
  const refused = bridge.respondToPermission(params);
  bridge.emit("desktop_message", { type: "error", request_id: "write", message: "Standing approval is not allowed" });
  await assert.rejects(refused, /Standing approval is not allowed/);
  const disconnected = bridge.respondToPermission(params);
  bridge.emit("disconnected");
  await assert.rejects(disconnected, /disconnected before confirmation/);
  const before = sent.length;
  await assert.rejects(bridge.respondToPermission({ ...params, approved: false }), /only supported for an explicit file-write approval/);
  assert.equal(sent.length, before);
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("gates session-write API decisions on fresh capabilities and rejects forged rules, revoked prompts and one-time completion", async (t) => {
  const file = writeSession("scoped-permissions", [
    { ...writeRequested("sub", true, { ownerSessionId: "child-execution" }), agentId: "sub-agent" },
    writeRequested("once", false), requested("shell"), writeRequested("revoked"),
    writeRequested("expired"), completed("expired"), writeRequested("mismatch"), writeRequested("error"),
  ]);
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "setSessionMode", () => { throw new Error("Approval must never change mode"); });
  t.mock.method(DesktopAppBridge.prototype, "sendMessage", () => { throw new Error("Approval must never send a prompt"); });
  const sends: Array<{ sessionId: string; requestId: string; approved: boolean; sessionApproval?: { kind: "write" } }> = [];
  t.mock.method(DesktopAppBridge.prototype, "respondToPermission", async (params: typeof sends[number]) => {
    sends.push(params);
    if (params.requestId === "error") throw new Error("Desktop refused standing approval");
    const kind = params.sessionApproval && params.requestId !== "mismatch" ? "approved-for-session" : "approved";
    fs.appendFileSync(file, JSON.stringify(completed(params.requestId, kind, kind === "approved-for-session" ? params.sessionApproval : undefined)) + "\n");
    return kind;
  });
  const server = new RemoteAgentServer({ host: "127.0.0.1", port: 0, customToken: "scoped-fixture", allowLocalhostBypass: false, enableWanAutoStart: false });
  const { port } = await server.start();
  const base = `http://127.0.0.1:${port}/api/sessions`;
  const url = `${base}/scoped-permissions`;
  const headers = { Authorization: "Bearer scoped-fixture", "Content-Type": "application/json" };
  const post = (body: unknown, auth = true) => fetch(`${url}/respond-permission`, { method: "POST", headers: auth ? headers : { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const choice = { requestId: "sub", approved: true, scope: "session" };
  try {
    const detail = await (await fetch(url, { headers })).json() as { session: { awaitingPermission: PendingPermissionRequest; pendingPermissions: PendingPermissionRequest[] } };
    // Inventory reads only the index; a fresh-history check makes it available without timing-dependent polling.
    assert.equal((await post({ ...choice, requestId: "unknown" })).status, 409);
    const list = await (await fetch(base, { headers })).json() as { sessions: Array<typeof detail.session & { id: string }> };
    const listed = list.sessions.find((s) => s.id === "scoped-permissions");
    assert.ok(listed);
    for (const session of [detail.session, listed]) {
      assert.equal(session.awaitingPermission.canApproveWritesForSession, true);
      assert.equal(session.pendingPermissions.find((r) => r.requestId === "once")?.canApproveWritesForSession, false);
      assert.equal(session.pendingPermissions.find((r) => r.requestId === "shell")?.canApproveWritesForSession, false);
    }
    assert.equal((await post(choice, false)).status, 401);
    for (const body of [
      { ...choice, scope: "location" }, { ...choice, scope: null }, { ...choice, approved: false },
      { ...choice, approval: { kind: "commands", commandIdentifiers: ["*"] } },
      { ...choice, canApproveWritesForSession: true }, { ...choice, fileName: "C:\\repo\\new.txt" },
      { ...choice, mode: "autopilot" },
    ]) assert.equal((await post(body)).status, 400);
    for (const requestId of ["once", "shell", "expired"]) {
      assert.equal((await post({ ...choice, requestId })).status, 409);
    }
    fs.appendFileSync(file, JSON.stringify(writeRequested("revoked", false)) + "\n");
    assert.equal((await post({ ...choice, requestId: "revoked" })).status, 409);
    assert.equal(sends.length, 0);

    const scoped = await post(choice);
    assert.equal(scoped.status, 200);
    assert.deepEqual(await scoped.json(), { ok: true, result: "approved-for-session" });
    assert.deepEqual(sends[0], { sessionId: "scoped-permissions", requestId: "sub", approved: true, sessionApproval: { kind: "write" } });
    assert.equal((await post(choice)).status, 409);
    const once = await post({ requestId: "once", approved: true, scope: "once" });
    assert.equal(once.status, 200);
    assert.equal(sends.at(-1)?.sessionApproval, undefined);

    const mismatched = await post({ ...choice, requestId: "mismatch" });
    assert.equal(mismatched.status, 409);
    assert.match((await mismatched.json() as { error: string }).error, /resolved this request as "approved"/);
    const refused = await post({ ...choice, requestId: "error" });
    assert.equal(refused.status, 502);
    assert.match((await refused.json() as { error: string }).error, /Desktop refused standing approval/);
    const fresh = await (await fetch(url, { headers })).json() as typeof detail;
    assert.ok(fresh.session.pendingPermissions.some((r) => r.requestId === "error"));
    assert.ok(!fresh.session.pendingPermissions.some((r) => ["sub", "mismatch"].includes(r.requestId)));
  } finally { await server.stop(); }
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
