import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DesktopAppBridge, type DesktopProject } from "../src/desktop-bridge.js";
import { CreationError, SessionCreationService } from "../src/session-creation.js";
import { RemoteAgentServer } from "../src/server.js";

type Message = Record<string, unknown>;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "creation-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bridge = new DesktopAppBridge();
  const project: DesktopProject = { id: "p1", name: "Example", containerKind: "repository", mainRepoPath: root };
  const calls: Message[] = [];
  t.mock.method(bridge, "isConnected", () => true);
  t.mock.method(bridge, "listProjects", async () => [project]);
  t.mock.method(bridge, "getStorageLocation", async () => root);
  t.mock.method(bridge, "registerProject", async (payload: Message) => {
    calls.push(payload);
    return { ...project, containerKind: payload.type === "create_repository_from_folder" ? "folder" : "repository" } satisfies DesktopProject;
  });
  t.mock.method(bridge, "createWorkspace", async (p: DesktopProject, id: string, name: string) => {
    calls.push({ type: "workspace", project: p, id, name });
    return { id, displayPath: root };
  });
  t.mock.method(bridge, "createSession", async (params: Message) => { calls.push({ type: "session", ...params }); return "s1"; });
  t.mock.method(bridge, "renameSession", async () => {});
  const ensured: Message[] = [];
  t.mock.method(bridge, "ensureSessionPermissionMode", async (sessionId: string, mode: string) => {
    ensured.push({ sessionId, mode });
    return { effective: mode, available: ["manual", "allow-all"] };
  });
  const directory = path.join(root, "receipts");
  let notifications = 0;
  const service = new SessionCreationService(bridge, () => { notifications++; }, directory);
  return { root, directory, bridge, project, calls, ensured, service, notifications: () => notifications };
}

async function settled(service: SessionCreationService, id: string) {
  for (let i = 0; i < 100; i++) {
    const op = service.get(id)!;
    if (op.status !== "running") return op;
    await sleep(10);
  }
  assert.fail("creation did not settle");
}

it("creates native chats without a workspace, kickoff prompt, or model override", async (t) => {
  const f = fixture(t);
  const request = { requestId: crypto.randomUUID(), kind: "chat", name: "Idea", permissionMode: "allow-all" };
  f.service.start(request);
  const op = await settled(f.service, request.requestId);
  assert.equal(op.status, "complete");
  assert.equal(op.sessionId, "s1");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].workspace, undefined);
  assert.equal(f.calls[0].model, undefined);
  assert.equal(f.calls[0].prompt, undefined);
  assert.equal(f.calls[0].permissionMode, "allow-all");
  assert.deepEqual(f.ensured, [{ sessionId: "s1", mode: "allow-all" }]);
  assert.equal(op.permissionMode, "allow-all");
  assert.equal(op.warning, undefined);
  assert.equal(f.notifications(), 1);
});

it("requires an explicit tool-permission choice and only offers manual or allow-all at creation", async (t) => {
  const f = fixture(t);
  for (const permissionMode of [undefined, "", "assisted", "approve", true]) {
    assert.throws(
      () => f.service.start({ requestId: crypto.randomUUID(), kind: "chat", permissionMode }),
      (error: unknown) => error instanceof CreationError && error.status === 400 && /tool permissions/.test(error.message),
    );
  }
  assert.equal(f.calls.length, 0);
  const request = { requestId: crypto.randomUUID(), kind: "chat", permissionMode: "manual" };
  f.service.start(request);
  assert.equal((await settled(f.service, request.requestId)).permissionMode, "manual");
  assert.equal(f.calls[0].permissionMode, "manual");
  assert.throws(() => f.service.start({ ...request, permissionMode: "allow-all" }), (error: unknown) =>
    error instanceof CreationError && error.status === 409);
});

it("completes with a visible warning when the desktop can't confirm tool permissions", async (t) => {
  const f = fixture(t);
  t.mock.method(f.bridge, "ensureSessionPermissionMode", async () => {
    throw new Error("The desktop enforces manual, not the requested allow-all.");
  });
  const request = { requestId: crypto.randomUUID(), kind: "chat", name: "Idea", permissionMode: "allow-all" };
  f.service.start(request);
  const op = await settled(f.service, request.requestId);
  assert.equal(op.status, "complete", "the session exists, so creation must not be reported as failed");
  assert.equal(op.sessionId, "s1");
  assert.equal(op.permissionMode, undefined);
  assert.match(op.warning!, /not confirmed.*enforces manual/);
  assert.match(op.message, /Check them in the session before using Autopilot/);
  assert.equal(f.calls.length, 1, "a permission failure must never create a second session");
});

it("creates blank repositories, registered projects, HTTPS clones and existing folders", async (t) => {
  const f = fixture(t);
  const requests = [
    { source: "blank", name: "my-project" },
    { source: "existing", projectId: "p1" },
    { source: "clone", url: "octo/example", accountId: "enterprise-account" },
    { source: "folder", path: f.root },
  ];
  for (const input of requests) {
    const request = { ...input, requestId: crypto.randomUUID(), kind: "project", permissionMode: "allow-all" };
    f.service.start(request);
    const op = await settled(f.service, request.requestId);
    assert.equal(op.status, "complete", op.error);
    assert.equal(op.projectId, "p1");
    assert.ok(op.workspaceId);
  }
  assert.ok(fs.existsSync(path.join(f.root, "my-project")));
  assert.ok(f.calls.some((c) => c.type === "init_repository_from_path"));
  const clone = f.calls.find((c) => c.type === "create_repository_from_clone")!;
  assert.equal(clone.url, "https://github.com/octo/example.git");
  assert.equal(clone.github_account_id, "enterprise-account");
  assert.equal(f.calls.filter((c) => c.type === "workspace").length, 4);
  assert.equal((f.calls.filter((c) => c.type === "workspace").at(-1)?.project as DesktopProject).containerKind, "folder");
});

it("deduplicates retries, persists receipts and refuses reuse for different inputs", async (t) => {
  const f = fixture(t);
  const request = { requestId: crypto.randomUUID(), kind: "chat", permissionMode: "manual" };
  f.service.start(request);
  f.service.start(request);
  assert.equal((await settled(f.service, request.requestId)).status, "complete");
  const restarted = new SessionCreationService(f.bridge, () => {}, f.directory);
  assert.equal(restarted.start(request).sessionId, "s1");
  assert.equal(f.calls.length, 1);
  assert.throws(() => restarted.start({ ...request, name: "different" }), (error: unknown) =>
    error instanceof CreationError && error.status === 409);

  const interruptedId = crypto.randomUUID();
  fs.writeFileSync(path.join(f.directory, `${interruptedId}.json`), JSON.stringify({
    id: interruptedId, input: { kind: "chat", name: "New chat", permissionMode: "manual" }, status: "running",
  }));
  assert.equal(restarted.start({ requestId: interruptedId, kind: "chat", permissionMode: "manual" }).status, "interrupted");
  assert.equal(f.calls.length, 1, "an ambiguous result after restart must never recreate a session");
});

it("validates requests before side effects and never overwrites an existing blank-project folder", async (t) => {
  const f = fixture(t);
  for (const input of [
    { kind: "nope" }, { kind: "chat", name: 7 }, { kind: "project", source: "existing" },
    ...["../escape", "CON", "nul.txt", "foo.", "foo\\bar", ""].map((name) => ({ kind: "project", source: "blank", name })),
    ...["file:///tmp/repo", "http://host/repo", "https://user:password@host/owner/repo", "https://host/owner/repo?token=x", "--help"]
      .map((url) => ({ kind: "project", source: "clone", url })),
    { kind: "project", source: "folder", path: "relative" },
  ]) {
    assert.throws(() => f.service.start({ requestId: crypto.randomUUID(), permissionMode: "manual", ...input }), CreationError);
  }
  assert.equal(f.calls.length, 0);
  fs.mkdirSync(path.join(f.root, "exists"));
  const request = { requestId: crypto.randomUUID(), kind: "project", source: "blank", name: "exists", permissionMode: "manual" };
  f.service.start(request);
  assert.match((await settled(f.service, request.requestId)).error!, /already exists/);
  assert.equal(f.calls.length, 0);
});

it("surfaces partial failures without deleting created resources or retrying", async (t) => {
  const f = fixture(t);
  t.mock.method(f.bridge, "createSession", async () => { throw new Error("Desktop refused account"); });
  const request = { requestId: crypto.randomUUID(), kind: "project", source: "blank", name: "keep-me", permissionMode: "manual" };
  f.service.start(request);
  const op = await settled(f.service, request.requestId);
  assert.equal(op.status, "failed");
  assert.match(op.error!, /Desktop refused/);
  assert.equal(op.projectId, "p1");
  assert.ok(op.workspaceId);
  assert.ok(fs.existsSync(path.join(f.root, "keep-me")));
  const before = f.calls.length;
  assert.equal(f.service.start(request).status, "failed");
  assert.equal(f.calls.length, before);
});

it("matches native workspace completion, not mere acceptance, and rejects init errors", async (t) => {
  const bridge = new DesktopAppBridge();
  const project: DesktopProject = { id: "p", name: "Repo", mainRepoPath: os.tmpdir(), containerKind: "repository" };
  const sent: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { sent.push(payload); return true; });
  const promise = bridge.createWorkspace(project, "w1", "New");
  bridge.emit("desktop_message", { type: "workspace_create_accepted", request_id: "w1", workspace_id: "w1" });
  bridge.emit("desktop_message", { type: "workspace_created", request_id: "different", workspace: { id: "elsewhere" } });
  bridge.emit("desktop_message", { type: "workspace_created", request_id: "w1", workspace: { id: "w1", displayPath: "worktree", isInitialized: false } });
  let resolved = false;
  void promise.then(() => { resolved = true; });
  await sleep(5);
  assert.equal(resolved, false);
  bridge.emit("desktop_message", { type: "workspace_init_progress", workspace_id: "w1", step: "ready" });
  assert.deepEqual(await promise, { id: "w1", displayPath: "worktree" });
  assert.equal(sent[0].type, "create_worktree_workspace");
  assert.equal(sent[0].base_branch, undefined);
  assert.equal(sent[0].kickoff_prompt, undefined);
  assert.equal(bridge.listenerCount("desktop_message"), 0);

  const failure = bridge.createWorkspace(project, "w2", "New");
  bridge.emit("desktop_message", { type: "workspace_init_progress", workspace_id: "w2", step: "failed", error: "git failed" });
  await assert.rejects(failure, /git failed/);
  const disconnected = bridge.createWorkspace(project, "w3", "New");
  bridge.emit("disconnected");
  await assert.rejects(disconnected, /disconnected/);
  assert.equal(bridge.listenerCount("desktop_message"), 0);
});

it("handles uncorrelated inventory and final session confirmation from the desktop", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Message[] = [];
  t.mock.method(bridge, "sendRaw", (payload: Message) => { sent.push(payload); return true; });
  const inventory = bridge.listProjects();
  assert.equal(sent[0].prefer_hydrated, undefined, "creation must not wait for remote repository hydration");
  assert.equal(sent[0].type, "list_repositories");
  bridge.emit("desktop_message", { type: "repository_list", repositories: [
    { id: "p", name: "P", mainRepoPath: os.tmpdir(), containerKind: "repository" },
    { id: "remote", name: "Remote", mainRepoPath: "remote://host/path", containerKind: "repository" },
  ] });
  assert.equal((await inventory).length, 1);
  const root = bridge.getStorageLocation();
  bridge.emit("desktop_message", { type: "storage_location", path: os.tmpdir() });
  assert.equal(await root, os.tmpdir());
  let payload: Message = {};
  t.mock.method(bridge, "request", async (p: Message, _timeout: number, done: (m: Message) => boolean) => {
    payload = p;
    assert.equal(done({ type: "session_created", provisional: true }), false);
    assert.equal(done({ type: "session_created", session_id: "s" }), true);
    return { type: "session_created", session_id: "s" };
  });
  assert.equal(await bridge.createSession({ requestId: "r", name: "Chat", permissionMode: "allow-all" }), "s");
  assert.equal(payload.session_type, "general_chat");
  assert.equal(payload.cwd, "/");
  assert.equal(payload.workspace_id, undefined);
  assert.equal(payload.client_request_id, "r");
  assert.equal(payload.permission_mode, "allow-all");
  assert.equal(payload.permission_mode_inherited, false, "an explicit choice must not be replaced by the desktop default");
  await assert.rejects(
    bridge.createSession({ requestId: "r2", name: "Chat", permissionMode: "approve" as never }),
    /tool permissions/,
  );
});

it("registers repositories with the desktop 1.5 repository replies", async (t) => {
  const bridge = new DesktopAppBridge();
  const repository = { id: "p", name: "P", mainRepoPath: os.tmpdir(), containerKind: "repository" };
  t.mock.method(bridge, "request", async (_p: Message, _timeout: number, done: (m: Message) => boolean) => {
    assert.equal(done({ type: "repository_create_progress" }), false);
    assert.equal(done({ type: "repository_created", repository }), true);
    return { type: "repository_created", repository };
  });
  assert.deepEqual(await bridge.registerProject({ type: "create_repository_from_folder", path: os.tmpdir() }), repository);
});

it("authenticates creation routes, reports offline state and returns durable job status", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "creation-api-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  let connected = true;
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => connected);
  t.mock.method(DesktopAppBridge.prototype, "listProjects", async () => []);
  t.mock.method(DesktopAppBridge.prototype, "getStorageLocation", async () => root);
  t.mock.method(DesktopAppBridge.prototype, "createSession", async () => "created-session");
  t.mock.method(DesktopAppBridge.prototype, "renameSession", async () => {});
  t.mock.method(DesktopAppBridge.prototype, "ensureSessionPermissionMode", async (_id: string, mode: string) =>
    ({ effective: mode, available: ["manual", "allow-all"] }));
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "creation-fixture", allowLocalhostBypass: false,
    enableWanAutoStart: false, creationStateDir: root,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: "Bearer creation-fixture", "Content-Type": "application/json" };
  assert.equal((await fetch(`${base}/api/session-creations`, { method: "POST", body: "{}" })).status, 401);
  const options = await fetch(`${base}/api/creation-options`, { headers });
  assert.equal(options.status, 200);
  const request = { requestId: crypto.randomUUID(), kind: "chat", permissionMode: "allow-all" };
  const post = () => fetch(`${base}/api/session-creations`, { method: "POST", headers, body: JSON.stringify(request) });
  assert.equal((await fetch(`${base}/api/session-creations`, {
    method: "POST", headers, body: JSON.stringify({ requestId: crypto.randomUUID(), kind: "chat" }),
  })).status, 400, "creation without a tool-permission choice is rejected");
  assert.equal((await post()).status, 202);
  await sleep(20);
  const result = await fetch(`${base}/api/session-creations/${request.requestId}`, { headers });
  assert.equal((await result.json() as { operation: { sessionId: string } }).operation.sessionId, "created-session");
  assert.equal((await post()).status, 200);
  connected = false;
  assert.equal((await fetch(`${base}/api/creation-options`, { headers })).status, 503);
  assert.equal((await fetch(`${base}/api/session-creations`, {
    method: "POST", headers, body: JSON.stringify({ ...request, requestId: crypto.randomUUID() }),
  })).status, 503);
});
