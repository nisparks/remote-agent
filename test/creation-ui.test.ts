import assert from "node:assert/strict";
import fs from "node:fs";
import { webcrypto } from "node:crypto";
import { it } from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/public/app.js", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../src/public/index.html", import.meta.url), "utf8");

class Element {
  value = "";
  textContent = "";
  innerHTML = "";
  disabled = false;
  hidden = false;
  required = false;
  style = {};
  classes = new Set<string>();
  classList = {
    add: (value: string) => this.classes.add(value),
    remove: (value: string) => this.classes.delete(value),
    contains: (value: string) => this.classes.has(value),
    toggle: (value: string, on: boolean) => on ? this.classes.add(value) : this.classes.delete(value),
  };
  focus() {}
}

const PERMISSION_KEY = "ra_new_session_permission_mode";

function harness(rememberedPermission: string | null = "allow-all") {
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => [m[1], new Element()]));
  const storage = new Map<string, string>(rememberedPermission ? [[PERMISSION_KEY, rememberedPermission]] : []);
  const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
  const selected: string[] = [];
  const control = {
    request: async (_url: string, _body?: Record<string, unknown>): Promise<unknown> => ({
      projects: [{ id: "p1", name: "<Example>", containerKind: "repository" }], storagePath: "Desktop projects", accounts: [],
    }),
  };
  const context = vm.createContext({
    crypto: webcrypto, Uint8Array, setTimeout: (callback: () => void) => setTimeout(callback, 0),
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    document: {
      getElementById: (id: string) => elements.get(id), querySelector: () => null,
      querySelectorAll: () => [], addEventListener() {},
    },
    window: { addEventListener() {}, history: { pushState() {}, back() {} } },
    testFetch: async (url: string, options: { body?: Record<string, unknown> } = {}) => {
      const body = options.body ? JSON.parse(JSON.stringify(options.body)) : undefined;
      calls.push({ url, body });
      return control.request(url, body);
    },
    testSelect: async (id: string) => selected.push(id),
  });
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, "") + `
    apiFetch = testFetch; selectSession = testSelect;
    loadSessionsList = async () => {}; showToast = () => {};
    state.hostStatus = { hostname: "Test desktop" };
  `, context);
  const ui = vm.runInContext(`({
    open: openNewSession, render: renderCreationFields,
    submit() { return submitNewSession({preventDefault() {}}); },
    peer(id) { state.activePeerId = id; },
    close() { document.getElementById("newSessionModal").classList.remove("open"); },
    busy() { return creationView?.busy; },
    request() { return creationView?.request; },
  })`, context) as {
    open(): Promise<void>; render(): void; submit(): Promise<void>; peer(id: string | null): void;
    close(): void; busy(): boolean; request(): Record<string, unknown> | null;
  };
  const el = (id: string) => elements.get(id)!;
  el("newSessionKind").value = "chat";
  el("newProjectSource").value = "blank";
  return { ...ui, el, storage, calls, selected, control };
}

it("offers chat and each project starting point, with clear desktop-local defaults", async () => {
  const ui = harness();
  await ui.open();
  assert.equal(ui.el("createSessionBtn").textContent, "Create chat");
  assert.equal(ui.el("newProjectFields").hidden, true);
  assert.match(ui.el("newProjectId").innerHTML, /&lt;Example&gt;/);
  ui.el("newSessionKind").value = "project";
  ui.render();
  assert.equal(ui.el("newSessionName").required, true);
  assert.match(ui.el("newSessionHelp").textContent, /Nothing is published/);
  for (const [source, id] of [
    ["existing", "newProjectExistingFields"], ["clone", "newProjectCloneFields"], ["folder", "newProjectFolderFields"],
  ]) {
    ui.el("newProjectSource").value = source;
    ui.render();
    assert.equal(ui.el(id).hidden, false);
    assert.equal(ui.el("newSessionName").required, false);
  }
});

it("creates and selects the new session, preventing double submits", async () => {
  const ui = harness();
  await ui.open();
  let release!: () => void;
  ui.control.request = async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { operation: { status: "complete", sessionId: "new-chat", message: "Ready" } };
  };
  ui.el("newSessionName").value = "New idea";
  const pending = ui.submit();
  await ui.submit();
  assert.equal(ui.calls.filter((c) => c.body).length, 1);
  assert.match(String(ui.calls.at(-1)?.body?.requestId), /^[0-9a-f-]{36}$/);
  assert.equal(ui.calls.at(-1)?.body?.permissionMode, "allow-all");
  assert.equal(ui.el("newSessionFields").disabled, true);
  release();
  await pending;
  assert.deepEqual(ui.selected, ["new-chat"]);
  assert.equal(ui.storage.has("ra_creation_v1:local"), false);
});

it("requires an explicit tool-permission choice, then sends and remembers it", async () => {
  for (const remembered of [null, "assisted", "bogus"]) {
    const ui = harness(remembered);
    await ui.open();
    assert.equal(ui.el("newSessionPermissionMode").value, "", `nothing preselected for ${remembered}`);
    assert.match(ui.el("newSessionPermissionHelp").textContent, /sessions and agents it starts/);
    const before = ui.calls.length;
    await ui.submit();
    assert.equal(ui.calls.length, before, "nothing is created without a choice");
    assert.equal(ui.el("newSessionStatus").textContent, "Choose the new session's tool permissions.");
  }

  const ui = harness(null);
  await ui.open();
  ui.control.request = async () => ({ operation: { status: "complete", sessionId: "careful", message: "Ready" } });
  ui.el("newSessionPermissionMode").value = "manual";
  await ui.submit();
  assert.equal(ui.calls.at(-1)?.body?.permissionMode, "manual");
  assert.equal(ui.storage.get(PERMISSION_KEY), "manual");
  assert.deepEqual(ui.selected, ["careful"]);

  const remembered = harness("manual");
  await remembered.open();
  assert.equal(remembered.el("newSessionPermissionMode").value, "manual");
  assert.match(remembered.el("newSessionPermissionHelp").textContent, /Autopilot can't ask/);
});

it("reuses the same persisted request after an uncertain network failure", async () => {
  const ui = harness();
  await ui.open();
  ui.control.request = async () => { throw new Error("Connection lost"); };
  await ui.submit();
  const first = ui.calls.at(-1)?.body;
  assert.ok(ui.storage.has("ra_creation_v1:local"));
  assert.match(ui.el("newSessionStatus").textContent, /will not create a duplicate/);
  ui.control.request = async () => ({ operation: { status: "complete", sessionId: "recovered", message: "Ready" } });
  await ui.open();
  assert.deepEqual(ui.calls.at(-1)?.body, first);
  assert.deepEqual(ui.selected, ["recovered"]);
});

it("keeps the form editable after validation failure and shows native failures", async () => {
  const ui = harness();
  await ui.open();
  ui.control.request = async () => { throw Object.assign(new Error("Invalid name"), { status: 400 }); };
  await ui.submit();
  assert.equal(ui.el("newSessionFields").disabled, false);
  assert.equal(ui.request(), null);
  assert.equal(ui.storage.has("ra_creation_v1:local"), false);
  ui.control.request = async () => ({
    operation: { status: "failed", message: "Authentication failed", path: "Created folder" },
  });
  await ui.submit();
  assert.match(ui.el("newSessionStatus").textContent, /Authentication failed\nCreated folder/);
  assert.equal(ui.el("createSessionBtn").textContent, "Start another");
  assert.deepEqual(ui.selected, []);
});

it("never opens the new session on the wrong host or after closing the dialog", async () => {
  for (const close of [false, true]) {
    const ui = harness();
    await ui.open();
    let release!: () => void;
    ui.control.request = async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { operation: { status: "complete", sessionId: "belongs-to-local", message: "Ready" } };
    };
    const pending = ui.submit();
    if (close) ui.close(); else ui.peer("other-desktop");
    release();
    await pending;
    assert.deepEqual(ui.selected, []);
    assert.ok(ui.storage.has("ra_creation_v1:local"));
  }
});
