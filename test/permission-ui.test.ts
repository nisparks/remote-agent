import assert from "node:assert/strict";
import fs from "node:fs";
import { it } from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/public/app.js", import.meta.url), "utf8");
type Request = { requestId: string; kind: string; toolName: string; request: Record<string, unknown>; ownerSessionId?: string; agentId?: string; canApproveWritesForSession?: boolean };
const request = (id: string): Request => ({
  requestId: id, kind: "shell", toolName: "powershell",
  request: { fullCommandText: "echo '<script>unsafe</script>'", intention: "Inspect the worktree", args: { path: "example" } },
});

class Button {
  click: () => Promise<void> = async () => {};
  constructor(readonly id: string, readonly approved: string, readonly disabled: boolean, readonly scope: string | null) {}
  getAttribute(name: string) {
    if (name === "data-request-id") return this.id;
    if (name === "data-approved") return this.approved;
    return name === "data-scope" ? this.scope : null;
  }
  addEventListener(_name: string, callback: () => Promise<void>) { this.click = callback; }
}

function harness() {
  const banner = {
    innerHTML: "", style: { display: "" },
    classList: { toggle() {} },
    buttons: [] as Button[],
    querySelectorAll() {
      this.buttons = [...this.innerHTML.matchAll(/data-request-id="([^"]+)" data-approved="([^"]+)"([^>]*)>/g)]
        .map((match) => new Button(match[1], match[2], match[3].includes("disabled"), match[3].match(/data-scope="([^"]+)"/)?.[1] || null));
      return this.buttons;
    },
  };
  const calls: Array<{ url: string; body: { requestId: string; approved: boolean; scope?: string } }> = [];
  const refreshes: string[] = [];
  const control = { request: async (): Promise<unknown> => ({ ok: true, result: "approved" }) };
  const context = vm.createContext({
    localStorage: { getItem() { return null; } },
    document: { getElementById: (id: string) => id === "actionBanner" ? banner : null, addEventListener() {} },
    window: { addEventListener() {} },
    testFetch: async (url: string, options: { body: { requestId: string; approved: boolean; scope?: string } }) => {
      calls.push({ url, body: JSON.parse(JSON.stringify(options.body)) });
      return control.request();
    },
    testDetail: () => refreshes.push("detail"),
    testList: () => refreshes.push("list"),
  });
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, "") + `
    apiFetch = testFetch;
    renderSessionHeader = () => {};
    scheduleActiveSessionRefresh = testDetail;
    scheduleSessionsListRefresh = testList;
  `, context);
  const ui = vm.runInContext(`({
    set(requests) {
      state.activeSessionId = "session";
      state.activeSession = { id: "session", title: "Test", mode: "autopilot", pendingPermissions: requests };
      renderActionBanner();
    },
    peer(id) { state.activePeerId = id; },
    pending() { return sessionPermissions(state.activeSession).map(r => r.requestId); },
    mode() { return state.activeSession.mode; },
    render: renderActionBanner, answer: answerPermission, event: handleLiveWsMessage,
    card() { return renderSessionCardHtml(state.activeSession); },
  })`, context) as {
    set(requests: Request[]): void; peer(id: string | null): void; pending(): string[]; mode(): string;
    render(): void; answer(id: string, approved: boolean, scope?: string): Promise<void>;
    event(message: object): void; card(): string;
  };
  return { ...ui, banner, calls, control, refreshes };
}

it("shows every permission with escaped details and one-time buttons without sending anything", () => {
  const ui = harness();
  ui.set([request("read"), request("shell")]);
  assert.match(ui.banner.innerHTML, /Permission required \(2\)/);
  assert.match(ui.banner.innerHTML, /&lt;script&gt;unsafe&lt;\/script&gt;/);
  assert.doesNotMatch(ui.banner.innerHTML, /<script>/);
  assert.match(ui.banner.innerHTML, /Full permission details/);
  assert.doesNotMatch(ui.banner.innerHTML, /Proposed file changes/);
  assert.equal(ui.banner.buttons.length, 4);
  assert.equal(ui.calls.length, 0);
  assert.match(ui.card(), /Permission/);
});

it("shows the write target and escaped diff separately from raw permission JSON", () => {
  const ui = harness();
  ui.set([{
    requestId: "write", kind: "write", toolName: "write",
    request: {
      intention: "Create file",
      fileName: "C:\\repo\\pyproject.toml",
      diff: "+ name = '<script>unsafe</script>'",
      newFileContents: "full file fallback",
    },
  }]);
  const preview = ui.banner.innerHTML.split("<summary>Full permission details</summary>")[0];
  assert.match(preview, /<pre class="permission-details">C:\\repo\\pyproject\.toml<\/pre>/);
  assert.match(preview, /<summary>Proposed file changes<\/summary>/);
  assert.match(preview, /\+ name = '&lt;script&gt;unsafe&lt;\/script&gt;'/);
  assert.doesNotMatch(preview, /<script>|full file fallback/);
  assert.equal(ui.banner.buttons.length, 2);
  assert.equal(ui.calls.length, 0);
});

it("shows proposed file contents when a write request publishes no diff", () => {
  const ui = harness();
  for (const contents of ["<img src=x onerror=alert(1)>", ""]) {
    ui.set([{
      requestId: "write", kind: "write", toolName: "write",
      request: { fileName: "C:\\repo\\new.txt", newFileContents: contents },
    }]);
    const preview = ui.banner.innerHTML.split("<summary>Full permission details</summary>")[0];
    assert.match(preview, /<summary>Proposed file changes<\/summary>/);
    assert.doesNotMatch(preview, /<img /);
    if (contents) assert.match(preview, /&lt;img src=x onerror=alert\(1\)&gt;/);
  }
  assert.equal(ui.calls.length, 0);
});

it("offers session writes only behind an explicit scope disclosure and server capability", async () => {
  const ui = harness();
  const write: Request = {
    requestId: "write", kind: "write", toolName: "write",
    request: { kind: "write", fileName: "C:\\repo\\new.txt", canOfferSessionApproval: true },
  };
  for (const flag of [undefined, false]) {
    ui.set([{ ...write, canApproveWritesForSession: flag }]);
    assert.doesNotMatch(ui.banner.innerHTML, /Session-wide file-write approval|Allow file writes for this session/);
    await ui.answer("write", true, "session");
    assert.match(ui.banner.innerHTML, /scope is not available/);
  }
  ui.set([{ ...write, canApproveWritesForSession: true }]);
  assert.match(ui.banner.innerHTML, /<details>\s*<summary>Session-wide file-write approval<\/summary>/);
  assert.match(ui.banner.innerHTML, /not limited to the displayed path or repository/);
  assert.match(ui.banner.innerHTML, /does not approve shell commands or MCP tools, persist for other sessions, or change the agent mode/);
  assert.equal(ui.banner.buttons.length, 3);
  assert.equal(ui.calls.length, 0);
  await ui.answer("write", false, "session");
  await ui.answer("write", true, "location");
  assert.equal(ui.calls.length, 0);

  await ui.banner.buttons[0].click();
  assert.deepEqual(ui.calls[0].body, { requestId: "write", approved: true });
});

it("sends only an explicit session scope, waits for its exact confirmation, and leaves other requests and mode alone", async () => {
  const ui = harness();
  ui.set([{ ...request("write"), kind: "write", canApproveWritesForSession: true }, request("other")]);
  let release!: (result: unknown) => void;
  ui.control.request = () => new Promise((resolve) => { release = resolve; });
  const pending = ui.banner.buttons.find((button) => button.scope === "session")!.click();
  ui.render();
  assert.ok(ui.banner.buttons.filter((button) => button.id === "write").every((button) => button.disabled));
  assert.deepEqual(ui.calls[0], { url: "/api/sessions/session/respond-permission", body: { requestId: "write", approved: true, scope: "session" } });
  await ui.answer("write", true, "session");
  assert.equal(ui.calls.length, 1);
  release({ ok: true, result: "approved" });
  await pending;
  assert.match(ui.banner.innerHTML, /did not confirm session-wide file-write approval/);
  assert.deepEqual(Array.from(ui.pending()), ["write", "other"]);
  ui.render();
  assert.equal(ui.calls.length, 1, "a mismatched response must not retry or fall back to a one-time decision");

  ui.control.request = async () => ({ ok: true, result: "approved-for-session" });
  await ui.banner.buttons.find((button) => button.scope === "session")!.click();
  assert.deepEqual(Array.from(ui.pending()), ["other"]);
  assert.equal(ui.mode(), "autopilot");
});

it("does not answer a stale session-scope button from another desktop or a resolved request", async () => {
  const ui = harness();
  const write = { ...request("write"), kind: "write", canApproveWritesForSession: true };
  ui.set([write]);
  const button = ui.banner.buttons.find((item) => item.scope === "session")!;
  ui.peer("different-desktop");
  ui.set([write]);
  await button.click();
  const resolved = ui.banner.buttons.find((item) => item.scope === "session")!;
  ui.set([]);
  await resolved.click();
  assert.equal(ui.calls.length, 0);
});

it("keeps controls disabled through refreshes and removes only the confirmed request", async () => {
  const ui = harness();
  ui.set([request("one"), request("two")]);
  let release!: (result: unknown) => void;
  ui.control.request = () => new Promise((resolve) => { release = resolve; });
  const answering = ui.banner.buttons[0].click();
  ui.render();
  assert.ok(ui.banner.buttons.filter((button) => button.id === "one").every((button) => button.disabled));
  assert.ok(ui.banner.buttons.filter((button) => button.id === "two").every((button) => !button.disabled));
  await ui.answer("one", false);
  assert.equal(ui.calls.length, 1);
  assert.deepEqual(ui.calls[0], { url: "/api/sessions/session/respond-permission", body: { requestId: "one", approved: true } });
  release({ ok: true, result: "approved" });
  await answering;
  assert.deepEqual(Array.from(ui.pending()), ["two"]);
});

it("retains failed requests, displays the reason, and never automatically retries", async () => {
  const ui = harness();
  ui.set([request("one")]);
  ui.control.request = async () => { throw new Error("Desktop disconnected before confirmation"); };
  await ui.banner.buttons[1].click();
  assert.equal(ui.calls[0].body.approved, false);
  assert.match(ui.banner.innerHTML, /role="alert".*Desktop disconnected/);
  assert.deepEqual(Array.from(ui.pending()), ["one"]);
  ui.render();
  assert.equal(ui.calls.length, 1);
  ui.control.request = async () => ({ ok: false });
  await ui.answer("one", true);
  assert.match(ui.banner.innerHTML, /did not confirm/);
  assert.deepEqual(Array.from(ui.pending()), ["one"]);
});

it("does not change another desktop's session when a response finishes and offers buttons for sub-agent requests", async () => {
  const ui = harness();
  ui.set([request("one")]);
  let release!: (result: unknown) => void;
  ui.control.request = () => new Promise((resolve) => { release = resolve; });
  const pending = ui.answer("one", true);
  ui.peer("another-desktop");
  ui.set([request("one")]);
  const before = ui.banner.innerHTML;
  release({ ok: true });
  await pending;
  assert.equal(ui.banner.innerHTML, before);
  assert.deepEqual(Array.from(ui.pending()), ["one"]);
  assert.equal(ui.refreshes.length, 0);
  ui.set([{ ...request("sub"), ownerSessionId: "child-execution", agentId: "sub-agent" }]);
  assert.match(ui.banner.innerHTML, /\(sub-agent\)/);
  assert.match(ui.banner.innerHTML, /data-request-id="sub" data-approved="true"/);
  assert.match(ui.banner.innerHTML, /data-request-id="sub" data-approved="false"/);
});

it("refreshes permissions for root or sub-agent events without treating message text as a request", () => {
  const ui = harness();
  ui.set([]);
  ui.event({ type: "session_event", sessionId: "session", event: { type: "permission.requested", agentId: "sub" } });
  ui.event({ type: "session_event", sessionId: "session", event: { type: "permission.completed" } });
  assert.deepEqual(ui.refreshes, ["list", "detail", "list", "detail"]);
  assert.equal(ui.calls.length, 0);
});
