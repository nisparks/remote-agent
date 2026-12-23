import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it, type TestContext } from "node:test";
import vm from "node:vm";
import type { RemoteSessionSummary, RepositoryTrustSnapshot, SessionPermissionState } from "../src/types.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ra-tool-permissions-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
const { DesktopAppBridge, DesktopConflictError } = await import("../src/desktop-bridge.js");
const { RemoteAgentServer } = await import("../src/server.js");
const { SessionStateStore } = await import("../src/session-store.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

type Bridge = InstanceType<typeof DesktopAppBridge>;
type Message = Record<string, unknown>;

const untrustedRepository: RepositoryTrustSnapshot = {
  projectId: "project", projectName: "Mesh <to> Solid", repositoryPath: "C:\\Projects\\Mesh-to-Solid",
  workspaceId: "workspace", status: "repository_untrusted", hasTrustGrant: false,
  trustAllFutureChanges: false, sha256: "a".repeat(64), canAccept: true,
};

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

it("reads hydrated trust and binds the review to the active workspace", async (t) => {
  const { bridge, sent } = connectedBridge(t);
  const reading = bridge.getRepositoryTrust("project", "workspace");
  assert.equal(sent[0].prefer_hydrated, true);
  assert.equal(sent[0].type, "list_repositories");
  receive(bridge, { type: "repository_list", request_id: sent[0].request_id, hydration_complete: false, repositories: [] });
  assert.equal(sent.length, 1, "an unhydrated absent status is not a trust decision");
  receive(bridge, { type: "repository_list", request_id: sent[0].request_id, hydration_complete: true, repositories: [{
    id: "project", name: "Mesh <to> Solid", mainRepoPath: untrustedRepository.repositoryPath,
    runConfigTrustKey: "trust-generation",
    repoConfigTrustByHost: [{
      hostId: "local", hasTrustGrant: false, hasConfigSnapshot: true,
      trust: { status: "repository_untrusted", currentSha256: "b".repeat(64) },
    }],
  }] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[1].type, "get_workspace_run_config");
  assert.equal(sent[1].workspace_id, "workspace");
  receive(bridge, {
    type: "workspace_run_config", request_id: sent[1].request_id, repository_id: "project", workspace_id: "workspace",
    run_config: { trustKey: "trust-generation", repoConfigTrust: {
      status: "repository_untrusted", currentSha256: untrustedRepository.sha256,
    } },
  });
  assert.deepEqual(await reading, { ...untrustedRepository, summary: undefined });
});

it("rejects foreign, inconsistent, and incomplete repository review snapshots", async (t) => {
  const bridge = new DesktopAppBridge();
  let project: Message = {
    id: "project", name: "Mesh", mainRepoPath: untrustedRepository.repositoryPath, runConfigTrustKey: "v1",
    repoConfigTrustByHost: [{ hostId: "local", hasTrustGrant: false, trust: { status: "repository_untrusted" } }],
  };
  let workspace: Message = {
    project_id: "other-project", workspace_id: "workspace", run_config: { trustKey: "v1" },
  };
  t.mock.method(bridge, "request", async (payload: Message) =>
    payload.type === "list_repositories" ? { repositories: [project] } : workspace);
  await assert.rejects(bridge.getRepositoryTrust("project", "workspace"), /different workspace/);
  workspace = { project_id: "project", workspace_id: "workspace", run_config: { trustKey: "v0" } };
  await assert.rejects(bridge.getRepositoryTrust("project", "workspace"), /changed while loading/);
  workspace = { project_id: "project", workspace_id: "workspace", run_config: {
    trustKey: "v1", repoConfigTrust: { status: "untrusted", currentSha256: untrustedRepository.sha256 },
  } };
  await assert.rejects(bridge.getRepositoryTrust("project", "workspace"), /configuration to review/);
  project = { ...project, repoConfigTrustByHost: [] };
  await assert.rejects(bridge.getRepositoryTrust("project"), /trust is unavailable/);
});

it("does not offer trust acceptance for broken configuration or an invalid review hash", async (t) => {
  const bridge = new DesktopAppBridge();
  let trust: Message = { status: "untrusted", currentSha256: untrustedRepository.sha256 };
  t.mock.method(bridge, "request", async () => ({ projects: [{
    id: "project", name: "Mesh", mainRepoPath: untrustedRepository.repositoryPath,
    repoConfigTrustByHost: [{ hostId: "local", hasTrustGrant: false, trust }],
  }] }));
  for (const errorKey of ["parseError", "projectExtensionsError", "repositoryHooksError"]) {
    trust.currentSummary = { [errorKey]: "Invalid configuration" };
    assert.equal((await bridge.getRepositoryTrust("project")).canAccept, false);
  }
  trust = { ...trust, currentSummary: {}, currentSha256: "invalid" };
  assert.equal((await bridge.getRepositoryTrust("project")).canAccept, false);
});

it("accepts only the reviewed repository snapshot and confirms persistent native trust without changing mode", async (t) => {
  const { bridge, sent } = connectedBridge(t);
  let snapshot = { ...untrustedRepository };
  t.mock.method(bridge, "getRepositoryTrust", async () => snapshot);
  const mode = t.mock.method(bridge, "setSessionPermissionMode", async () => { throw new Error("not allowed in trust action"); });
  for (const [hash, repoPath] of [["b".repeat(64), snapshot.repositoryPath], [snapshot.sha256!, "C:\\Other"]]) {
    await assert.rejects(bridge.acceptRepositoryTrust("s", "project", "workspace", hash, repoPath), DesktopConflictError);
  }
  assert.equal(sent.length, 0, "stale or different-path reviews cannot grant trust");
  const accepted = bridge.acceptRepositoryTrust("s", "project", "workspace", snapshot.sha256!, snapshot.repositoryPath);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    bridge.acceptRepositoryTrust("s2", "project", "workspace", snapshot.sha256!, snapshot.repositoryPath),
    DesktopConflictError
  );
  assert.deepEqual({ ...sent[0], request_id: undefined }, {
    type: "accept_repo_config", repository_id: "project", project_id: "project", host_id: "local", session_id: "s",
    workspace_id: "workspace", sha256: snapshot.sha256, trust_all_future_changes: true, request_id: undefined,
  });
  snapshot = { ...snapshot, status: "absent", hasTrustGrant: true, trustAllFutureChanges: true, canAccept: false };
  receive(bridge, { type: "command_result", request_id: sent[0].request_id, data: null });
  assert.deepEqual(await accepted, snapshot);
  assert.equal(mode.mock.callCount(), 0);

  snapshot = { ...untrustedRepository };
  const unconfirmed = bridge.acceptRepositoryTrust("s", "project", "workspace", snapshot.sha256!, snapshot.repositoryPath);
  await new Promise((resolve) => setImmediate(resolve));
  receive(bridge, { type: "command_result", request_id: sent[1].request_id, data: null });
  await assert.rejects(unconfirmed, /did not confirm repository trust/);
  assert.equal(sent.length, 2, "an unconfirmed grant is never retried automatically");

  snapshot = { ...untrustedRepository, canAccept: false };
  await assert.rejects(
    bridge.acceptRepositoryTrust("s", "project", "workspace", snapshot.sha256!, snapshot.repositoryPath),
    DesktopConflictError
  );
  assert.equal(sent.length, 2);
  snapshot = { ...untrustedRepository };
  const refused = bridge.acceptRepositoryTrust("s", "project", "workspace", snapshot.sha256!, snapshot.repositoryPath);
  await new Promise((resolve) => setImmediate(resolve));
  receive(bridge, { type: "command_result", request_id: sent[2].request_id, error: "Repository changed.", error_code: "repo_config_changed" });
  await assert.rejects(refused, /Repository changed/);
  assert.equal(sent.length, 3, "a native rejection is never retried");
});

it("serves and changes tool permissions over the authenticated API without guessing", async (t) => {
  let connected = true;
  let state: SessionPermissionState | undefined = { effective: "manual", requested: "allow-all", available: ["manual", "allow-all"] };
  let failure: Error | null = null;
  const sets: string[] = [];
  const persisted: RemoteSessionSummary = {
    id: "fixture", title: "Fixture", sessionType: "project", isRunning: false, mode: "autopilot",
    activityStatus: "idle", model: "auto",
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

  const trustUrl = `${base}/api/sessions/fixture/repository-trust`;
  const acceptances: unknown[][] = [];
  let trustFailure: Error | null = null;
  t.mock.method(DesktopAppBridge.prototype, "getRepositoryTrust", async () => untrustedRepository);
  t.mock.method(DesktopAppBridge.prototype, "acceptRepositoryTrust", async (...args: unknown[]) => {
    acceptances.push(args);
    if (trustFailure) throw trustFailure;
    return { ...untrustedRepository, status: "absent", hasTrustGrant: true, trustAllFutureChanges: true, canAccept: false };
  });
  const trustPost = (body: unknown) => fetch(trustUrl, { method: "POST", headers, body: JSON.stringify(body) });
  const decision = {
    projectId: "project", workspaceId: "workspace", repositoryPath: untrustedRepository.repositoryPath,
    sha256: untrustedRepository.sha256, trustAllFutureChanges: true,
  };
  assert.deepEqual(await (await fetch(trustUrl, { headers })).json(), { ok: true, repositoryTrust: null });
  assert.equal((await trustPost(decision)).status, 400, "chats cannot grant repository trust");
  persisted.projectId = "project";
  persisted.workspaceId = "workspace";
  assert.equal((await fetch(trustUrl, { method: "POST", body: JSON.stringify(decision) })).status, 401);
  for (const body of [null, [], {}, { ...decision, trustAllFutureChanges: false }, { ...decision, sha256: "bad" },
    { ...decision, hostId: "other" }, { ...decision, trustAllFutureChanges: undefined }]) {
    assert.equal((await trustPost(body)).status, 400);
  }
  assert.equal((await trustPost({ ...decision, projectId: "other" })).status, 409);
  assert.equal((await trustPost({ ...decision, workspaceId: "other" })).status, 409);
  connected = false;
  assert.equal((await trustPost(decision)).status, 503);
  connected = true;
  assert.equal((await fetch(`${base}/api/sessions/missing/repository-trust`, { headers })).status, 404);
  assert.deepEqual(acceptances, []);
  assert.deepEqual((await (await fetch(trustUrl, { headers })).json() as { repositoryTrust: RepositoryTrustSnapshot }).repositoryTrust, untrustedRepository);
  trustFailure = new DesktopConflictError("Repository trust changed. Review it again.");
  assert.equal((await trustPost(decision)).status, 409);
  trustFailure = new Error("The desktop did not confirm repository trust.");
  assert.equal((await trustPost(decision)).status, 502);
  trustFailure = null;
  assert.equal((await trustPost(decision)).status, 200);
  assert.deepEqual(acceptances.at(-1), ["fixture", "project", "workspace", decision.sha256, decision.repositoryPath]);
  assert.deepEqual(sets, ["allow-all", "manual", "manual"], "trust and tool permissions are independent actions");
});

class Element {
  innerHTML = "";
  textContent = "";
  value = "";
  disabled = false;
  hidden = false;
  checked = false;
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
    repositoryTrust: null as RepositoryTrustSnapshot | null,
    respond: async (url: string, body?: Message): Promise<unknown> => {
      if (url.endsWith("/repository-trust")) return { ok: true, repositoryTrust: control.repositoryTrust };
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
    trust: acceptRepositoryTrust,
    refreshTrust() { return refreshRepositoryTrustView(permissionModeView); },
    peer(id) { state.activePeerId = id; },
    submit() { return applyPermissionMode({ preventDefault() {} }); },
  })`, context) as {
    select(session: UiSession): void; session(): UiSession; event(message: Message): void;
    open(): void; setMode(mode: string): Promise<void>; submit(): Promise<void>;
    trust(): Promise<void>; refreshTrust(): Promise<void>; peer(id: string): void;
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
  assert.deepEqual(phone.requests.map((r) => [r.url, r.body]), [
    ["/api/sessions/s/permission-mode", undefined], ["/api/sessions/s/repository-trust", undefined],
  ]);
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
  assert.equal(phone.requests.length, 2, "nothing is sent without a choice");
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
  assert.deepEqual(phone.requests.slice(2).map((r) => [r.url, r.body]), [["/api/sessions/s/permission-mode", { mode: "allow-all" }]]);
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

it("requires a separate repository-wide trust decision before elevating tool permissions", async () => {
  const phone = ui({ id: "s", title: "Mesh", mode: "autopilot", permissionMode: manualState });
  phone.control.repositoryTrust = { ...untrustedRepository };
  phone.open();
  await phone.settle();
  assert.equal(phone.el("repositoryTrustPanel").hidden, false);
  assert.equal(phone.el("repositoryTrustConsent").checked, false);
  assert.equal(phone.el("acceptRepositoryTrustBtn").disabled, true);
  assert.match(phone.el("repositoryTrustDescription").textContent, /Mesh <to> Solid/);
  assert.equal(phone.el("repositoryTrustDescription").innerHTML, "", "repository names are rendered as text");
  await phone.choose("allow-all");
  assert.equal(phone.el("applyPermissionModeBtn").disabled, true);
  await phone.submit();
  await phone.trust();
  assert.equal(phone.requests.filter((r) => r.body).length, 0, "mode Apply cannot grant trust, and consent starts unchecked");

  await phone.el("repositoryTrustConsent").dispatch("change", { target: { checked: true } });
  assert.equal(phone.el("acceptRepositoryTrustBtn").disabled, false);
  let release!: () => void;
  const respond = phone.control.respond;
  phone.control.respond = async (url, body) => {
    if (url.endsWith("/repository-trust") && body) {
      await new Promise<void>((resolve) => { release = resolve; });
      phone.control.repositoryTrust = {
        ...untrustedRepository, status: "trusted", hasTrustGrant: true, trustAllFutureChanges: true, canAccept: false,
      };
    }
    return respond(url, body);
  };
  const pending = phone.trust();
  await phone.trust();
  assert.equal(phone.el("acceptRepositoryTrustBtn").disabled, true);
  release();
  await pending;
  assert.deepEqual(phone.requests.filter((r) => r.body), [{
    url: "/api/sessions/s/repository-trust",
    body: {
      projectId: "project", workspaceId: "workspace", repositoryPath: untrustedRepository.repositoryPath,
      sha256: untrustedRepository.sha256, trustAllFutureChanges: true,
    },
  }]);
  assert.equal(phone.session().permissionMode?.effective, "manual", "trust never changes tool permissions on the user's behalf");
  assert.equal(phone.el("repositoryTrustConsent").checked, false);
  assert.equal(phone.el("applyPermissionModeBtn").disabled, false);
  await phone.submit();
  assert.equal(phone.session().permissionMode?.effective, "allow-all");
});

it("refreshes rejected trust without replaying consent, and refuses a different desktop", async () => {
  const phone = ui({ id: "s", title: "Mesh", mode: "autopilot", permissionMode: manualState });
  phone.control.repositoryTrust = { ...untrustedRepository };
  phone.open();
  await phone.settle();
  await phone.el("repositoryTrustConsent").dispatch("change", { target: { checked: true } });
  const respond = phone.control.respond;
  phone.control.respond = async (url, body) => {
    if (url.endsWith("/repository-trust") && body) {
      phone.control.repositoryTrust = { ...untrustedRepository, sha256: "b".repeat(64), summary: { hooks: "<script>unsafe()</script>" } };
      throw new Error("Repository configuration changed.");
    }
    return respond(url, body);
  };
  await phone.trust();
  assert.equal(phone.requests.filter((r) => r.body).length, 1);
  assert.equal(phone.el("repositoryTrustConsent").checked, false);
  assert.equal(phone.el("acceptRepositoryTrustBtn").disabled, true);
  assert.match(phone.el("repositoryTrustStatus").textContent, /changed.*Review the refreshed snapshot/);
  assert.match(phone.el("repositoryTrustSnapshot").textContent, /<script>unsafe\(\)<\/script>/);
  assert.equal(phone.el("repositoryTrustSnapshot").innerHTML, "", "native configuration is never executed as markup");
  await phone.el("repositoryTrustConsent").dispatch("change", { target: { checked: true } });
  phone.peer("other-desktop");
  await phone.trust();
  assert.equal(phone.requests.filter((r) => r.body).length, 1);
  assert.match(phone.el("repositoryTrustStatus").textContent, /selected desktop changed/);
});

it("fails closed on unavailable trust and requires review of changed configuration even with a prior grant", async () => {
  const phone = ui({ id: "s", title: "Mesh", mode: "autopilot", permissionMode: manualState });
  phone.control.repositoryTrust = { ...untrustedRepository, hasTrustGrant: true, status: "untrusted" };
  phone.open();
  await phone.settle();
  await phone.choose("allow-all");
  assert.equal(phone.el("applyPermissionModeBtn").disabled, true);
  assert.match(phone.el("repositoryTrustTitle").textContent, /Updated repository configuration/);
  phone.control.respond = async () => ({ ok: true });
  await phone.refreshTrust();
  assert.equal(phone.el("applyPermissionModeBtn").disabled, true);
  await phone.submit();
  assert.equal(phone.requests.filter((r) => r.body).length, 0);
  assert.match(phone.el("repositoryTrustStatus").textContent, /Couldn't review repository trust/);
});

it("discards stale trust reads and resets consent whenever the snapshot is refreshed", async () => {
  const phone = ui({ id: "s", title: "Mesh", mode: "autopilot", permissionMode: manualState });
  phone.control.repositoryTrust = { ...untrustedRepository };
  phone.open();
  await phone.settle();
  await phone.el("repositoryTrustConsent").dispatch("change", { target: { checked: true } });
  const releases: Array<(value: unknown) => void> = [];
  phone.control.respond = () => new Promise((resolve) => releases.push(resolve));
  const old = phone.refreshTrust();
  const current = phone.refreshTrust();
  assert.equal(phone.el("repositoryTrustConsent").checked, false);
  releases[1]({ ok: true, repositoryTrust: { ...untrustedRepository, sha256: "b".repeat(64) } });
  await current;
  releases[0]({ ok: true, repositoryTrust: untrustedRepository });
  await old;
  assert.match(phone.el("repositoryTrustSnapshot").textContent, new RegExp("b".repeat(64)));
  assert.doesNotMatch(phone.el("repositoryTrustSnapshot").textContent, new RegExp("a".repeat(64)));
  assert.equal(phone.el("acceptRepositoryTrustBtn").disabled, true);
});
