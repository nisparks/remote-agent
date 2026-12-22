import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, it, mock } from "node:test";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { SessionStateStore } from "../src/session-store.js";
import type { RemoteAgentServer } from "../src/server.js";

const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-content-"));
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;
const sessionId = "content-session";
const sessionDir = path.join(fakeHome, ".copilot", "session-state", sessionId);
const filesDir = path.join(sessionDir, "files");
const mediaFile = path.join(filesDir, "published-updates", "capture", "0-demo.mp4");
const token = "content-fixture-token";
let store: SessionStateStore;
let server: RemoteAgentServer;
let baseUrl: string;

function captured(relative: string, owner = sessionId) {
  return { reference: { scope: "workspace", sessionId: owner, path: relative, mediaType: "video/mp4" } };
}

function writeEvents(id: string, data: Array<{ type: string; data: unknown; timestamp?: string }>) {
  const dir = path.join(fakeHome, ".copilot", "session-state", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "events.jsonl"), data.map((e, i) =>
    JSON.stringify({ type: e.type, data: e.data, id: `event-${i}`, timestamp: e.timestamp ?? "2026-11-27T10:00:00.000Z" })
  ).join("\n") + "\n");
}

before(async () => {
  fs.mkdirSync(path.dirname(mediaFile), { recursive: true });
  fs.writeFileSync(mediaFile, "0123456789");
  fs.writeFileSync(path.join(filesDir, "note.md"), "# Demo");
  fs.writeFileSync(path.join(filesDir, "after.png"), "image");
  const mod = await import("../src/session-store.js");
  store = new mod.SessionStateStore({ persistEventIndex: false });
  // This isolated home has no Desktop connection information or live sessions.
  assert.equal(fs.existsSync(path.join(fakeHome, ".copilot", "run")), false);
  const { RemoteAgentServer } = await import("../src/server.js");
  server = new RemoteAgentServer({ port: 0, host: "127.0.0.1", customToken: token, allowLocalhostBypass: false, enableWanAutoStart: false });
  baseUrl = `http://127.0.0.1:${(await server.start()).port}`;
});

after(async () => {
  await server?.stop();
  store?.stopBackgroundWork();
  fs.rmSync(fakeHome, { recursive: true, force: true });
});

it("renders successful Desktop chat_update payloads, including an MP4 and before/after attachments", () => {
  writeEvents(sessionId, [
    { type: "assistant.message", data: { messageId: "tool-turn", content: "", toolRequests: [{ name: "publish_chat_update", toolCallId: "publish", arguments: {} }] } },
    { type: "tool.execution_complete", data: { toolCallId: "publish", success: true, result: { content: JSON.stringify({
      kind: "chat_update", version: 1, message: "Watch the **demo**.",
      attachments: [
        { kind: "video", title: "Demo in motion", file: captured("published-updates/capture/0-demo.mp4") },
        { kind: "comparison", title: "Before and after", before: captured("after.png"), after: captured("note.md") },
        { kind: "link", title: "Source", url: "https://example.com/demo" },
        { kind: "image", title: "Missing", file: captured("missing.png") },
      ],
    }) } } },
  ]);
  const result = store.getSessionConversationAndArtifacts(sessionId);
  const turn = result.turns.find((t) => t.id === "tool-turn")!;
  assert.equal(turn.content, "Watch the **demo**.");
  assert.equal(turn.attachments?.length, 4);
  assert.equal(turn.attachments?.[0].title, "Demo in motion");
  assert.equal(turn.attachments?.[0].files[0].category, "video");
  assert.equal(turn.attachments?.[0].files[0].mimeType, "video/mp4");
  assert.equal(turn.attachments?.[0].files[0].publishedAt, "2026-11-27T10:00:00.000Z");
  assert.equal(result.artifacts.find((f) => f.fullPath === mediaFile)?.publishedAt, turn.attachments[0].files[0].publishedAt);
  assert.equal(turn.attachments?.[1].files.length, 2);
  assert.equal(turn.attachments?.[2].url, "https://example.com/demo");
  assert.match(turn.attachments?.[3].unavailableReason || "", /not available/);
});

it("keeps image event times and gallery order across a replay and cold bridge restart", async () => {
  const { SessionStateStore } = await import("../src/session-store.js");
  const id = "replayed-images";
  const folder = path.join(fakeHome, ".copilot", "session-state", id, "files");
  const dir = path.join(folder, "transcript-images");
  fs.mkdirSync(dir, { recursive: true });
  const older = Buffer.alloc(3 * 1024 * 1024 + 17, 7); // Base64 crosses a 4 MiB index chunk.
  const newer = Buffer.from([1, 2, 3]);
  const date = (day: number) => `2024-01-0${day}T08:30:00.000Z`;
  const image = (bytes: Buffer, day: number) => ({
    type: "session.binary_asset", timestamp: date(day),
    data: { assetId: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, type: "image",
      mimeType: "image/png", byteLength: bytes.length, data: bytes.toString("base64"), description: "preview" },
  });
  writeEvents(id, [image(older, 1), image(newer, 3), image(newer, 4)]);
  const cachePath = (name: string) => path.join(dir, name.repeat(64) + ".png");
  fs.writeFileSync(cachePath("a"), older);
  fs.writeFileSync(cachePath("b"), newer);
  fs.writeFileSync(cachePath("c"), Buffer.from([3, 2, 1])); // Same length, not the same asset.
  const note = path.join(folder, "note.md");
  fs.writeFileSync(note, "ordinary file");
  fs.utimesSync(note, new Date(date(2)), new Date(date(2)));
  // An up-to-date index from the previous release has no image times to return.
  const { fileIdentity } = await import("../src/event-log.js");
  const stat = fs.statSync(path.join(folder, "..", "events.jsonl"));
  const cacheDir = path.join(fakeHome, ".copilot", "remote-agent-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, "event-index-v3.json"), JSON.stringify({ version: 3, sessions: {
    [id]: { fileId: fileIdentity(stat), scannedOffset: stat.size, fileSize: stat.size, fileMtimeMs: stat.mtimeMs,
      metaLines: [], pendingPermissions: [], subAgentsStarted: 0, subAgentsCompleted: 0 },
  } }));
  async function snapshot() {
    const cold = new SessionStateStore();
    try {
      let files = cold.getSessionConversationAndArtifacts(id).artifacts;
      const deadline = Date.now() + 8000;
      while (files.filter((f) => f.recordedAt).length !== 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        files = cold.getSessionConversationAndArtifacts(id).artifacts;
      }
      return files.map((f) =>
        [f.fullPath === note ? "note" : "image", f.recordedAt, f.updatedAt]);
    } finally { cold.stopBackgroundWork(); }
  }
  const expected = [["image", date(3), undefined], ["note", undefined, date(2)],
    ["image", date(1), undefined], ["image", undefined, undefined]];
  assert.deepEqual(await snapshot(), expected);
  fs.copyFileSync(cachePath("a"), cachePath("d"));
  fs.renameSync(cachePath("b"), cachePath("e"));
  for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), new Date(), new Date());
  assert.deepEqual(await snapshot(), expected);
});

it("keeps recorded canvases and successful published replies without their original tool-start event", async () => {
  const id = "old-presentation";
  writeEvents(id, [
    { type: "tool.execution_complete", data: { success: true, toolCallId: "old", result: { content: JSON.stringify({ kind: "chat_update", message: "Older deliverable", attachments: [] }) } } },
    { type: "tool.execution_complete", data: { success: false, toolCallId: "failed", result: { content: JSON.stringify({ kind: "chat_update", message: "Must not publish", attachments: [] }) } } },
    { type: "session.canvas.recorded", data: { instanceId: "browser", canvasId: "browser", input: { url: "https://example.com/" } } },
  ]);
  const result = store.getSessionConversationAndArtifacts(id);
  assert.deepEqual(result.turns.map((t) => t.content), ["Older deliverable"]);
  assert.equal(result.canvases[0].url, "https://example.com/");
  const { EventLogIndexer } = await import("../src/event-log.js");
  const index = new EventLogIndexer(false);
  try {
    const meta = await index.refresh(id, path.join(fakeHome, ".copilot", "session-state", id, "events.jsonl"));
    assert.equal(meta.metaLines.length, 2);
    assert.ok(meta.metaLines.some((m) => m.line.includes("Older deliverable")));
    assert.ok(!meta.metaLines.some((m) => m.line.includes("Must not publish")));
  } finally { index.stop(); }
});

it("reads open canvases and widgets independently of the transcript cache", () => {
  const db = new DatabaseSync(path.join(fakeHome, ".copilot", "data.db"));
  try {
    db.exec("CREATE TABLE session_open_canvases (session_id TEXT, payload TEXT, sort_order INTEGER); CREATE TABLE widget_states (session_id TEXT, widget_type TEXT, loading INTEGER, active INTEGER, data_json TEXT)");
    const add = db.prepare("INSERT INTO session_open_canvases VALUES (?, ?, 0)");
    add.run(sessionId, JSON.stringify({ instanceId: "video", canvasId: "editor", title: "Video canvas", input: { scope: "workspace", path: "published-updates/capture/0-demo.mp4" } }));
    add.run(sessionId, JSON.stringify({ instanceId: "extension", canvasId: "custom", input: {} }));
    add.run("another", JSON.stringify({ instanceId: "private", canvasId: "editor", input: {} }));
    db.prepare("INSERT INTO widget_states VALUES (?, 'inbox', 0, 1, ?)").run(sessionId, JSON.stringify({ items: [{ id: "one", title: "Done", checked: true }] }));
    const first = store.getSessionPanels(sessionId, undefined);
    assert.equal(first.canvases.length, 2);
    assert.equal(first.canvases[0].files[0].category, "video");
    assert.match(first.canvases[1].unavailableReason || "", /interactive canvas/);
    assert.equal(first.widgets.length, 1);
    db.prepare("DELETE FROM session_open_canvases WHERE session_id=?").run(sessionId);
    assert.equal(store.getSessionPanels(sessionId, undefined).canvases.length, 0);
  } finally { db.close(); }
});

it("keeps a recent chat's whole visible family navigable, including on older Desktop schemas", async () => {
  const db = new DatabaseSync(path.join(fakeHome, ".copilot", "data.db"));
  try {
    db.exec(`
      CREATE TABLE sessions (id PRIMARY KEY, title, session_type, mode, model, reasoning_effort, context_tier,
        is_running, was_interrupted, created_at, updated_at, archived_at, forked_from_session_id,
        total_input_tokens, total_output_tokens, total_cached_tokens, total_reasoning_tokens, total_nano_aiu,
        context_current_tokens, context_input_token_limit);
      CREATE TABLE workspaces (id, session_id, project_id, worktree_id, updated_at, name, branch, archived_at,
        source_path, creator_session_id, coordinating_creator_session_id, last_diff_files_changed,
        last_diff_insertions, last_diff_deletions);
      CREATE TABLE worktrees (id, path, base_branch);
      CREATE TABLE projects (id, name, github_owner, github_repo, main_repo_path, github_account_id, copilot_account_id);
      CREATE TABLE chat_parent_links (session_id PRIMARY KEY, parent_session_id);
      INSERT INTO chat_parent_links VALUES ('child', 'parent'), ('recent', 'child'), ('sibling', 'parent'), ('archived', 'parent');
    `);
    const insert = db.prepare("INSERT INTO sessions(id,title,session_type,updated_at) VALUES (?, ?, 'general_chat', ?)");
    for (const id of ["parent", "child", "sibling", "archived", "unrelated"]) insert.run(id, id, "2024");
    db.exec("UPDATE sessions SET archived_at = '2025' WHERE id = 'archived'");
    for (let i = 0; i < 80; ++i) insert.run(`other-${i}`, "Other", "2025");
    insert.run("recent", "Latest grandchild", "2026");

    const response = await fetch(`${baseUrl}/api/sessions?token=${token}`);
    assert.equal(response.status, 200);
    const { sessions } = await response.json() as { sessions: Array<{ id: string; parentSessionId?: string }> };
    const links = new Map(sessions.map((s) => [s.id, s.parentSessionId]));
    assert.ok(links.has("parent"));
    assert.equal(links.get("recent"), "child");
    assert.equal(links.get("child"), "parent");
    assert.equal(links.get("sibling"), "parent");
    assert.ok(!links.has("archived") && !links.has("unrelated"));

    db.exec("DROP TABLE chat_parent_links; UPDATE sessions SET forked_from_session_id='parent' WHERE id='recent'");
    store.invalidateSessionsList();
    assert.equal(store.listSessions().find((s) => s.id === "recent")?.parentSessionId, "parent");
  } finally { db.close(); }
});

it("does not expose foreign-session files, unsafe URLs, or traversing canvas references", async () => {
  const { canvasContent, sharedContent } = await import("../src/desktop-content.js");
  const calls: string[] = [];
  const context = { sessionId, filesDir, addFile: (file: string) => { calls.push(file); return null; } };
  const foreign = sharedContent({ file: captured("note.md", "other"), url: "javascript:alert(1)" }, "id", context);
  assert.deepEqual(foreign.files, []);
  assert.equal(foreign.url, undefined);
  canvasContent({ canvasId: "editor", instanceId: "unsafe", input: { scope: "workspace", path: "../../other/files/secret.txt" } }, context);
  assert.deepEqual(calls, []);
});

it("discovers relative Markdown media references, including names containing spaces", () => {
  const id = "markdown-media";
  const directory = path.join(fakeHome, ".copilot", "session-state", id, "files");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "my video.mp4"), "video");
  writeEvents(id, [{ type: "assistant.message", data: { content: "[Watch](my%20video.mp4)", messageId: "message" } }]);
  const result = store.getSessionConversationAndArtifacts(id);
  assert.equal(result.turns[0].artifacts[0].name, "my video.mp4");
});

it("prioritizes recent gallery branches instead of truncating in directory-name order", () => {
  const id = "large-gallery";
  const directory = path.join(fakeHome, ".copilot", "session-state", id, "files");
  fs.mkdirSync(path.join(directory, "a-old"), { recursive: true });
  for (let i = 0; i < 610; i++) {
    const file = path.join(directory, "a-old", `${i}.txt`);
    fs.writeFileSync(file, "old");
    fs.utimesSync(file, new Date(0), new Date(0));
  }
  fs.utimesSync(path.join(directory, "a-old"), new Date(0), new Date(0));
  fs.mkdirSync(path.join(directory, "z-new"));
  fs.writeFileSync(path.join(directory, "z-new", "latest.mp4"), "video");
  assert.ok(store.getSessionConversationAndArtifacts(id).artifacts.some((a) => a.name === "latest.mp4"));
});

it("preserves multiple published results and the original assistant text in the same tool turn", () => {
  const id = "multiple-updates";
  writeEvents(id, [
    { type: "assistant.message", data: { content: "Original text", toolRequests: [
      { name: "publish_chat_update", toolCallId: "one", arguments: {} },
      { name: "publish_chat_update", toolCallId: "two", arguments: {} },
    ] } },
    ...["one", "two"].map((call) => ({
      type: "tool.execution_complete",
      data: { toolCallId: call, success: true, result: { content: JSON.stringify({ kind: "chat_update", message: call, attachments: [] }) } },
    })),
  ]);
  assert.deepEqual(store.getSessionConversationAndArtifacts(id).turns.map((t) => t.content), ["Original text", "one", "two"]);
});

it("retains a failed background agent as failed when its parent is still loaded", () => {
  const id = "failed-agent";
  writeEvents(id, [
    { type: "subagent.started", data: { toolCallId: "old", executionMode: "background" } },
    { type: "subagent.failed", data: { toolCallId: "old", totalToolCalls: 12 } },
    { type: "subagent.started", data: { toolCallId: "running", executionMode: "background" } },
  ]);
  fs.writeFileSync(path.join(fakeHome, ".copilot", "session-state", id, `inuse.${process.pid}.lock`), "");
  const { subAgents } = store.getSessionConversationAndArtifacts(id);
  assert.deepEqual(subAgents.map((agent) => [agent.toolCallId, agent.status]), [["old", "failed"], ["running", "running"]]);
  assert.equal(subAgents[0].totalToolCalls, 12);
});

it("marks where the conversation was compacted in the transcript", () => {
  const id = "compacted-session";
  writeEvents(id, [
    { type: "user.message", data: { content: "Before" } },
    { type: "session.compaction_complete", data: { success: false, error: "Model refused" } },
    { type: "session.compaction_complete", data: {
      success: true, outcome: "applied", preCompactionTokens: 619_840, postCompactionTokens: 80_210, summaryContent: "Summary",
    }, timestamp: "2026-11-27T10:05:00.000Z" },
    { type: "user.message", data: { content: "After" } },
  ]);
  const { turns } = store.getSessionConversationAndArtifacts(id);
  assert.deepEqual(turns.map((t) => [t.role, t.content]), [
    ["user", "Before"],
    ["system", "Conversation compacted · 620K → 80K tokens"],
    ["user", "After"],
  ]);
  assert.equal(turns[1].timestamp, "2026-11-27T10:05:00.000Z");
});

it("spaces detail rebuilds while a session keeps writing files and re-resolves only changed files", () => {
  const id = "busy-library";
  const directory = path.join(fakeHome, ".copilot", "session-state", id, "files");
  fs.mkdirSync(directory, { recursive: true });
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(directory, `${i}.png`), "image");
  writeEvents(id, [{ type: "assistant.message", data: { content: "Rendering", messageId: "m" } }]);
  const retries: number[] = [];
  const realpath = fs.realpathSync.native;
  let resolved = 0;
  store.onStaleDetailServed = (_id, retryInMs) => retries.push(retryInMs);
  fs.realpathSync.native = ((file: fs.PathLike) => { resolved++; return realpath(file); }) as typeof realpath;
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const first = store.getSessionConversationAndArtifacts(id);
    assert.equal(first.artifacts.length, 20);
    const fresh = path.join(directory, "fresh.png");
    fs.writeFileSync(fresh, "new");
    store.invalidateArtifactCache(id, false, fresh);
    assert.equal(store.getSessionConversationAndArtifacts(id), first, "a file write must not force an immediate rebuild");
    assert.equal(retries.length, 1);
    assert.ok(retries[0] > 0, "a trailing refresh is requested");

    mock.timers.tick(16_000);
    resolved = 0;
    const next = store.getSessionConversationAndArtifacts(id);
    assert.equal(next.artifacts.length, 21);
    assert.ok(next.artifacts.some((a) => a.fullPath === fresh));
    assert.equal(resolved, 1, "unchanged files reuse the resolution validated by the walk's stat");
  } finally {
    mock.timers.reset();
    fs.realpathSync.native = realpath;
    store.onStaleDetailServed = null;
  }
});

it("coalesces session-list rebuilds from file events and announces only displayed index changes", async () => {
  const id = "quiet-index";
  writeEvents(id, [{ type: "session.start", data: {} }]);
  const eventsPath = path.join(fakeHome, ".copilot", "session-state", id, "events.jsonl");
  const announced: string[] = [];
  const retries: number[] = [];
  store.onPermissionsIndexed = (indexed) => { if (indexed === id) announced.push(indexed); };
  store.onStaleListServed = (retryInMs) => retries.push(retryInMs);
  try {
    await store.getFreshSessionPermissions(id);
    assert.equal(announced.length, 1);
    fs.appendFileSync(eventsPath, JSON.stringify({ type: "assistant.message", data: { content: "progress" } }) + "\n");
    await store.getFreshSessionPermissions(id);
    assert.equal(announced.length, 1, "ordinary progress must not trigger a list refresh");
    fs.appendFileSync(eventsPath, JSON.stringify({ type: "subagent.started", data: { toolCallId: "agent" } }) + "\n");
    await store.getFreshSessionPermissions(id);
    assert.equal(announced.length, 2, "a new agent changes the displayed counts");

    const statSync = fs.statSync;
    let logStats = 0;
    fs.statSync = ((file: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (path.resolve(String(file)) === eventsPath) logStats++;
      return statSync(file, options);
    }) as typeof fs.statSync;
    try {
      store.getSessionPermissions(id, true);
      store.getSessionPermissions(id, true);
      assert.equal(logStats, 1, "list refreshes must not stat every unchanged session log");
      store.invalidateSessionCache(id);
      store.getSessionPermissions(id, true);
      assert.equal(logStats, 2, "a reported change is checked on the next refresh");
    } finally { fs.statSync = statSync; }

    mock.timers.enable({ apis: ["Date"], now: Date.now() });
    store.invalidateSessionsList();
    const list = store.listSessions();
    store.invalidateSessionCache(id);
    assert.equal(store.listSessions(), list, "file events must not force back-to-back list rebuilds");
    assert.equal(retries.length, 1);
    assert.ok(retries[0] > 0, "a trailing list refresh is requested");
    mock.timers.tick(11_000);
    const rebuilt = store.listSessions();
    assert.notEqual(rebuilt, list);
    store.invalidateSessionsList();
    assert.notEqual(store.listSessions(), rebuilt, "explicit changes apply immediately");

    // A late file write is counted after the rescan throttle instead of waiting for the safety TTL.
    const lateId = "late-counts";
    const lateDir = path.join(fakeHome, ".copilot", "session-state", lateId);
    const lateFiles = path.join(lateDir, "files");
    fs.mkdirSync(lateFiles, { recursive: true });
    fs.writeFileSync(path.join(lateDir, "workspace.yaml"), "name: Late counts\n");
    const dataDb = path.join(fakeHome, ".copilot", "data.db");
    if (fs.existsSync(dataDb)) {
      const db = new DatabaseSync(dataDb);
      try {
        db.prepare("INSERT INTO sessions(id,title,session_type,updated_at) VALUES (?, 'Late counts', 'general_chat', '2027')").run(lateId);
      } catch { /* No Desktop session table: the list falls back to workspace.yaml. */ } finally { db.close(); }
    }
    const artifactsOf = (sessions: Array<{ id: string; counts?: { artifacts: number } }>) =>
      sessions.find((s) => s.id === lateId)?.counts?.artifacts;
    store.invalidateSessionsList();
    assert.equal(artifactsOf(store.listSessions()), 0);
    fs.writeFileSync(path.join(lateFiles, "late.md"), "done");
    store.invalidateSessionCache(lateId);
    retries.length = 0;
    store.invalidateSessionsList();
    assert.equal(artifactsOf(store.listSessions()), 0, "counts scanned moments ago are not rescanned yet");
    assert.equal(retries.length, 1, "a trailing list refresh is requested for the pending count");
    assert.ok(retries[0] > 0 && retries[0] <= 5_050);
    mock.timers.tick(10_000);
    assert.equal(artifactsOf(store.listSessions()), 1);
  } finally {
    mock.timers.reset();
    store.onPermissionsIndexed = null;
    store.onStaleListServed = null;
  }
});

it("requires authentication for Desktop viewing and reports a disconnected app without capturing", async () => {
  assert.equal((await fetch(`${baseUrl}/api/desktop-preview`)).status, 401);
  const response = await fetch(`${baseUrl}/api/desktop-preview?token=${token}`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not connected/);
});

it("streams authenticated media with byte seeking, suffix ranges, HEAD, and explicit range errors", async () => {
  const url = `${baseUrl}/api/sessions/${sessionId}/artifact?path=${encodeURIComponent(mediaFile)}`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { Authorization: `Bearer ${token}` };
  const full = await fetch(url, { headers });
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(await full.text(), "0123456789");
  for (const [range, expected, contentRange] of [
    ["bytes=2-5", "2345", "bytes 2-5/10"],
    ["bytes=8-", "89", "bytes 8-9/10"],
    ["bytes=-3", "789", "bytes 7-9/10"],
  ]) {
    const response = await fetch(url, { headers: { ...headers, Range: range } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), contentRange);
    assert.equal(await response.text(), expected);
  }
  for (const range of ["bytes=99-", "bytes=5-1", "bytes=-0", "bytes=0-1,3-4", "bytes=99999999999999999999-"]) {
    const response = await fetch(url, { headers: { ...headers, Range: range } });
    assert.equal(response.status, 416, range);
    assert.equal(response.headers.get("content-range"), "bytes */10");
    assert.equal(await response.text(), "");
  }
  const head = await fetch(url, { method: "HEAD", headers });
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(await head.text(), "");
});

it("contains relative document assets and serves active document types sandboxed", async () => {
  const url = `${baseUrl}/api/sessions/${sessionId}/artifact?token=${token}&path=${encodeURIComponent(path.join(filesDir, "note.md"))}`;
  const inside = await fetch(`${url}&relative=after.png`);
  assert.equal(inside.status, 200);
  assert.match(inside.headers.get("content-security-policy") || "", /sandbox/);
  await inside.arrayBuffer();
  assert.equal((await fetch(`${url}&relative=..%2F..%2Foutside`)).status, 404);
  const download = await fetch(`${url}&download=1`);
  assert.match(download.headers.get("content-disposition") || "", /attachment/);
  await download.arrayBuffer();
});

it("preserves range requests and download headers while streaming media through a peer host", async () => {
  const upstream = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer peer-fixture");
    assert.equal(req.headers.range, "bytes=2-5");
    assert.ok(!req.url?.includes(token));
    res.writeHead(206, {
      "Content-Type": "video/mp4", "Content-Length": 4, "Content-Range": "bytes 2-5/10",
      "Accept-Ranges": "bytes", "Content-Disposition": "attachment; filename=demo.mp4",
    });
    res.end("2345");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as AddressInfo).port;
  store.upsertPeerHost({ id: "media-peer", name: "Media peer", lanUrl: `http://127.0.0.1:${port}`, token: "peer-fixture" });
  try {
    const response = await fetch(`${baseUrl}/api/peer-proxy/media-peer/api/sessions/example/artifact?token=${token}`, {
      headers: { Range: "bytes=2-5" },
    });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 2-5/10");
    assert.equal(response.headers.get("content-length"), "4");
    assert.match(response.headers.get("content-disposition") || "", /demo.mp4/);
    assert.equal(await response.text(), "2345");
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.removePeerHost("media-peer");
  }
});
