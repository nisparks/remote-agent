import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { it } from "node:test";

const source = fs.readFileSync(new URL("../src/public/app.js", import.meta.url), "utf8");

function harness() {
  class Element {
    innerHTML = "";
    textContent = "";
    href = "";
    src = "";
    controls = false;
    preload = "";
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    children: Element[] = [];
    attributes = new Map<string, string>();
    events = new Map<string, () => void>();
    classes = new Set<string>();
    classList = {
      add: (s: string) => this.classes.add(s), remove: (s: string) => this.classes.delete(s),
      contains: (s: string) => this.classes.has(s),
    };
    paused = false;
    loads = 0;
    clicks = 0;
    hidden = false;
    download = "";
    constructor(readonly tag = "div") {}
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    getAttribute(key: string) { return this.attributes.get(key) ?? null; }
    removeAttribute(key: string) { if (key === "src") this.src = ""; this.attributes.delete(key); }
    addEventListener(key: string, callback: () => void) { this.events.set(key, callback); }
    append(...elements: Element[]) { this.children.push(...elements); }
    replaceChildren(...elements: Element[]) { this.children = elements; }
    querySelectorAll(selector: string) { return selector === "video, audio" ? this.children.filter((c) => ["video", "audio"].includes(c.tag)) : []; }
    pause() { this.paused = true; }
    load() { this.loads++; }
    click() { this.clicks++; }
    remove() {}
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const created: Element[] = [];
  const refreshes: number[] = [];
  let captureRequests = 0;
  const windowListeners = new Map<string, Array<() => void>>();
  const historyStack: unknown[] = [];
  const history = {
    get state() { return historyStack.at(-1) ?? null; },
    pushState(entry: unknown) { historyStack.push(entry); },
    back() { historyStack.pop(); queueMicrotask(() => windowListeners.get("popstate")?.forEach((listener) => listener())); },
  };
  const ctx = vm.createContext({
    URL, URLSearchParams, TextDecoder, console, AbortController, setTimeout, clearTimeout, Blob, btoa,
    fetch: async () => {
      captureRequests++;
      return { ok: false, json: async () => ({ error: "Copilot is minimized" }) };
    },
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      getElementById: element, addEventListener() {},
      createElement: (tag: string) => { const el = new Element(tag); created.push(el); return el; },
    },
    window: {
      location: { href: "https://phone.example/", host: "phone.example" }, history,
      addEventListener(type: string, listener: () => void) { windowListeners.set(type, [...(windowListeners.get(type) || []), listener]); },
    },
    refresh: (delay: number) => refreshes.push(delay),
  });
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, "") + `
    state.token = "private-token";
    state.activeSessionId = "current";
    scheduleActiveSessionRefresh = refresh;
  `, ctx);
  const ui = vm.runInContext(`({
    markdown: renderMarkdown, shared: renderSharedContent, url: withTokenUrl,
    open: openMediaViewer, release: releaseViewer, event: handleLiveWsMessage,
    desktop: openDesktopView,
    sendShortcut: isComposerSendShortcut,
    gallery(art) { state.artifacts = [art]; renderArtifactsGallery(); return document.getElementById("artifactsGrid").innerHTML; },
    signature: detailSignature,
    agents(chats, tasks) {
      state.activeSession = { id: "root" }; state.sessions = chats; state.subAgents = tasks;
      renderAgentHierarchyBar(); renderTodosAndMcps();
      return ["agentHierarchyLinks", "agentJumpSelect", "subAgentsContainer"].map(id => document.getElementById(id).innerHTML);
    },
    parseStl: parseStlBuffer,
    raster(mesh) {
      const pixels = new Uint32Array(128 * 128);
      drawStlMesh(mesh, { ...state, stlRotationX: 0, stlRotationZ: 0 }, 128, 128, 1, pixels, new Float32Array(pixels.length));
      return pixels;
    },
    drawer(sessions) { state.sessions = sessions; renderSessionsList(); return document.getElementById("sessionsList").innerHTML; },
    toggleGroup(id) { toggleCollapsedParent(id); return document.getElementById("sessionsList").innerHTML; },
    toggleAllGroups(collapse) { setChildSessionsCollapsed(collapse); return document.getElementById("sessionsList").innerHTML; },
    collapsedGroups() { return JSON.stringify(state.uiPrefs.collapsedParentIds); },
    desktopActive() { return state.desktopView !== null; },
    artifactOutsideGallery(art) { state.turns = [{ artifacts: [art] }]; return findArtifact(art.id); },
    press: {
      start: handleImagePressStart, move: handleImagePressMove, end: handleImagePressEnd,
      contextmenu: handleImageContextMenu, click: swallowLongPressClick,
    },
    imageSource: longPressImageSource,
    imageAction: runImageAction,
    closeImageMenu() { closeModalWithHistory("imageActionSheet"); },
    openOverlay(id) { document.getElementById(id).classList.add("open"); pushOverlayHistory(id); },
    setImageState(values) { Object.assign(state, values); },
    setNative(native) { window.AndroidNative = native; },
    setWindow(values) { Object.assign(window, values); },
    openImageMenu: openImageActionSheet,
    stubFetch(fn) { fetch = fn; },
  })`, ctx) as {
    markdown(text: string, artifact?: object): string;
    shared(item: object): string;
    url(url: string): string;
    open(artifact: object): void;
    release(id: string): void;
    event(message: object): void;
    desktop(): void;
    sendShortcut(event: object): boolean;
    gallery(art: object): string;
    signature(detail: object): string;
    agents(chats: object[], tasks: object[]): [string, string, string];
    parseStl(buffer: ArrayBuffer): { positions: Float32Array; dimensions: number[]; radius: number };
    raster(mesh: { positions: Float32Array; radius: number }): Uint32Array;
    drawer(sessions: object[]): string;
    toggleGroup(id: string): string;
    toggleAllGroups(collapse: boolean): string;
    collapsedGroups(): string;
    desktopActive(): boolean;
    artifactOutsideGallery(art: object): object;
    press: Record<"start" | "move" | "end" | "contextmenu" | "click", (event: object) => void>;
    imageSource(el: object): { url: string; name: string } | null;
    imageAction(action: "copy" | "save" | "share", source: object): Promise<void>;
    closeImageMenu(): void;
    openOverlay(id: string): void;
    setImageState(values: object): void;
    setNative(native: object | undefined): void;
    setWindow(values: object): void;
    openImageMenu(source: object): void;
    stubFetch(fn: (url: string) => Promise<object>): void;
  };
  return { ...ui, element, created, refreshes, captures: () => captureRequests };
}

const video = { id: "video", name: "Demo.mp4", category: "video", url: "/api/sessions/current/artifact?path=demo.mp4" };

it("orders task and child-chat links and cards by activity, with running agents first in the jump picker", () => {
  const ui = harness();
  const at = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
  const chats = [
    { parentSessionId: "root", id: "chat", title: "Child", isRunning: true, updatedAt: at(10) },
    { parentSessionId: "unrelated", id: "foreign", title: "Other", isRunning: true, updatedAt: at(18) },
  ];
  const agent = (id: string, extra: object) => ({ id, name: id, toolCallId: id, status: "running", ...extra });
  const task = agent("task", { startedAt: at(1), turns: [{ timestamp: at(3), toolCalls: [{ completedAt: at(11) }] }] });
  const done = agent("done", { status: "completed", startedAt: at(2), completedAt: at(12) });
  const unknown = agent("unknown", { status: "failed", startedAt: "invalid" });
  const [links, options, cards] = ui.agents(chats, [unknown, task, done]);
  const targetIds = (s: string) => [...s.matchAll(/data-(?:jump-session|select-subagent|target-session|subagent-id)="([^"]+)"/g)].map((m) => m[1]);
  const optionIds = (s: string) => [...s.matchAll(/data-kind="(?:session|task)" value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(targetIds(links), ["done", "task", "chat", "unknown"]);
  assert.deepEqual(targetIds(cards), targetIds(links));
  assert.match(options, /Active \(2\)/);
  assert.deepEqual(optionIds(options.split("</optgroup>")[0]), ["task", "chat"]);
  assert.deepEqual(optionIds(options), ["task", "chat", "done", "unknown"]);

  const updated = { ...task, turns: [{ timestamp: at(3), toolCalls: [{ completedAt: at(13) }] }] };
  assert.notEqual(ui.signature({ subAgents: [task] }), ui.signature({ subAgents: [updated] }));
  assert.deepEqual(targetIds(ui.agents(chats, [unknown, updated, done])[0]), ["task", "done", "chat", "unknown"]);
  const [, noneActive] = ui.agents([], [done]);
  assert.match(noneActive, /Jump to agent/);
  assert.doesNotMatch(noneActive, /optgroup label="Active/);
});

it("renders a dense, padded binary STL plate without dropping alternating facets", () => {
  const ui = harness();
  const n = 128, count = 2 * n * n, end = 84 + count * 50;
  const buffer = new ArrayBuffer(end + 2), view = new DataView(buffer);
  new Uint8Array(buffer).set(new TextEncoder().encode("solid binary header"));
  view.setUint32(80, count, true);
  view.setUint16(end, 0x0d0a);
  for (let i = 0; i < count; i++) {
    const x = (i >> 1) % n, y = Math.floor(i / (2 * n));
    const vertices = i % 2 ? [[x, y], [x + 1, y + 1], [x, y + 1]] : [[x, y], [x + 1, y], [x + 1, y + 1]];
    vertices.forEach(([a, b], j) => {
      const p = 96 + i * 50 + j * 12;
      view.setFloat32(p, a, true); view.setFloat32(p + 4, b, true);
    });
  }
  const mesh = ui.parseStl(buffer);
  assert.equal(mesh.positions.length / 9, count);
  assert.deepEqual(Array.from(mesh.dimensions), [n, n, 0]);
  const pixels = ui.raster(mesh);
  for (let y = 25; y < 103; y++) for (let x = 25; x < 103; x++) {
    assert.notEqual(pixels[y * 128 + x], pixels[0], `hole at ${x},${y}`);
  }
  assert.throws(() => ui.parseStl(buffer.slice(0, end - 1)), /complete/);
  view.setFloat32(96, NaN, true);
  assert.throws(() => ui.parseStl(buffer), /non-finite/);
});

it("resolves crossing ASCII STL faces per pixel regardless of facet order", () => {
  const ui = harness();
  const facet = (z1: number, z2: number) =>
    `facet normal 0 0 0\nouter loop\nvertex -1e0 -1 ${z1}\nvertex 1 -1 ${z2}\nvertex 0 1 0\nendloop\nendfacet`;
  const mesh = ui.parseStl(new TextEncoder().encode(`solid test\n${facet(-1, 1)}\n${facet(0, 0)}\nendsolid\n`).buffer);
  const ramp = mesh.positions.slice(0, 9), flat = mesh.positions.slice(9);
  const both = ui.raster(mesh);
  const left = 75 * 128 + 55, right = 75 * 128 + 73;
  assert.notEqual(both[left], both[right]);
  assert.equal(both[left], ui.raster({ ...mesh, positions: flat })[left]);
  assert.equal(both[right], ui.raster({ ...mesh, positions: ramp })[right]);
  mesh.positions.set(flat); mesh.positions.set(ramp, 9);
  assert.deepEqual(ui.raster(mesh), both);
  assert.throws(() => ui.parseStl(new TextEncoder().encode("solid broken\nfacet normal 0 0 1\nvertex 0 0 1").buffer), /incomplete/);
});

it("keeps grandchildren in the mobile drawer and counts running chat children on the parent", () => {
  const html = harness().drawer([
    { id: "leaf", title: "Nested job", parentSessionId: "child", sessionType: "general_chat" },
    { id: "root", title: "Coordinator", sessionType: "general_chat" },
    { id: "child", title: "Room survey", parentSessionId: "root", sessionType: "general_chat", isRunning: true },
  ]);
  assert.deepEqual([...html.matchAll(/class="session-card [^"]*"[^>]*data-session-id="([^"]+)"/g)].map((m) => m[1]),
    ["root", "child", "leaf"]);
  assert.match(html, /⚡ 1 agent</);
});

it("collapses drawer sub-session groups, summarizing waiting and open sessions hidden inside", () => {
  const ui = harness();
  const cards = (html: string) => [...html.matchAll(/class="session-card [^"]*"[^>]*data-session-id="([^"]+)"/g)].map((m) => m[1]);
  const groups = () => JSON.parse(ui.collapsedGroups()) as string[];
  const html = ui.drawer([
    { id: "root", title: "Coordinator", sessionType: "general_chat" },
    { id: "child", title: "Room survey", parentSessionId: "root", sessionType: "general_chat" },
    { id: "current", title: "Nested job", parentSessionId: "child", sessionType: "general_chat", awaitingUserInput: true },
    { id: "solo", title: "Solo chat", sessionType: "general_chat" },
  ]);
  assert.deepEqual(cards(html), ["root", "child", "current", "solo"]);
  assert.deepEqual([...html.matchAll(/collapse-children-btn" data-session-id="([^"]+)" aria-expanded="true"/g)].map((m) => m[1]),
    ["root", "child"]);
  assert.match(html, /data-collapse="1">▸ Collapse all sub-sessions/);

  const collapsed = ui.toggleGroup("root");
  assert.deepEqual(groups(), ["root"]);
  assert.deepEqual(cards(collapsed), ["root", "solo"]);
  assert.match(collapsed, /aria-expanded="false" title="Show 2 sub-sessions"[^>]*>▸<span class="collapse-children-count">2</);
  assert.match(collapsed, /title="Hidden sub-sessions waiting for you">⚠ 1</);
  assert.match(collapsed, /class="session-card[^"]*contains-active"[^>]*data-session-id="root"/);
  assert.deepEqual(cards(ui.toggleGroup("root")), ["root", "child", "current", "solo"]);

  const all = ui.toggleAllGroups(true);
  assert.deepEqual(groups().sort(), ["child", "root"]);
  assert.deepEqual(cards(all), ["root", "solo"]);
  assert.match(all, /data-collapse="0">▾ Expand all sub-sessions/);
  assert.deepEqual(cards(ui.toggleAllGroups(false)), ["root", "child", "current", "solo"]);
  assert.deepEqual(groups(), []);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("opens the image menu only for a held press, swallows the release click, and keeps the viewer under it open", async () => {
  const ui = harness();
  ui.setImageState({ artifacts: [{ id: "shot", name: "Floor plan.png", category: "image", url: "/api/sessions/current/artifact?path=shot.png" }] });
  const holder = { getAttribute: () => "shot" };
  const thumb = {
    src: "https://phone.example/api/sessions/current/artifact?path=shot.png&token=private-token",
    classList: { contains: () => false },
    getAttribute: () => null,
    closest: (selector: string) => (selector === "[data-artifact-id]" ? holder : selector.includes("img.inline-artifact-thumb") ? thumb : null),
  };
  const touch = (x: number) => ({ target: thumb, touches: [{ clientX: x, clientY: 0 }] });
  const lift = { touches: [] };
  const sheet = ui.element("imageActionSheet");
  ui.openOverlay("imageModal");

  ui.press.start(touch(0)); ui.press.move(touch(30)); await sleep(600);
  ui.press.start(touch(0)); ui.press.end(lift); await sleep(600);
  assert.equal(sheet.classes.has("open"), false, "scrolls and taps are not long presses");

  ui.press.start(touch(0)); ui.press.move(touch(4)); await sleep(600);
  assert.equal(sheet.classes.has("open"), true);
  assert.equal(ui.element("imageActionTitle").textContent, "Floor plan.png");
  const contextMenu = { target: thumb, prevented: false, preventDefault() { this.prevented = true; } };
  ui.press.contextmenu(contextMenu);
  assert.equal(contextMenu.prevented, true, "Android's own long-press menu stays hidden while the finger is down");
  const menuUnderFinger = { target: { closest: () => null }, prevented: false, preventDefault() { this.prevented = true; } };
  ui.press.contextmenu(menuUnderFinger);
  assert.equal(menuUnderFinger.prevented, true, "Android's long press landing on the just-opened menu doesn't select its text");
  ui.press.end(lift);
  const click = () => ({ prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } });
  const releaseClick = click();
  ui.press.click(releaseClick);
  assert.ok(releaseClick.prevented && releaseClick.stopped, "lifting the finger doesn't also open the image behind the menu");
  const nextClick = click();
  ui.press.click(nextClick);
  assert.equal(nextClick.prevented, false, "only the release click is swallowed");

  ui.closeImageMenu();
  await sleep(0);
  assert.equal(sheet.classes.has("open"), false);
  assert.equal(ui.element("imageModal").classes.has("open"), true, "closing the menu leaves the image viewer open");

  ui.press.start(touch(0)); await sleep(600); ui.press.end(lift); await sleep(450);
  const laterClick = click();
  ui.press.click(laterClick);
  assert.equal(laterClick.prevented, false, "a release that sent no click doesn't eat the next tap on the menu");

  ui.setImageState({ currentImageArtifact: { name: "Render.png" }, imageMode: "draw" });
  ui.element("downloadImageLink").href = "https://phone.example/api/sessions/current/artifact?path=render.png";
  assert.equal(ui.imageSource({ id: "annotationCanvas" }), null, "holding a finger to draw markup doesn't open the menu");
  ui.setImageState({ imageMode: "view" });
  assert.equal(ui.imageSource({ id: "annotationCanvas" })?.name, "Render.png");
});

it("saves and copies held images through the Android app, and older app versions fall back to the desktop download", async () => {
  const ui = harness();
  const bytes = new Uint8Array([137, 80, 78, 71, 0, 255, 7]);
  ui.stubFetch(async () => ({ ok: true, blob: async () => new Blob([bytes], { type: "image/png" }) }));
  const calls: string[][] = [];
  let saveResult = "ok:Pictures/Copilot Remote/Floor plan.png";
  ui.setNative({
    saveImage: (...args: string[]) => { calls.push(["save", ...args]); return saveResult; },
    copyImage: (...args: string[]) => { calls.push(["copy", ...args]); return "ok:system"; },
  });
  const source = { url: "https://phone.example/api/sessions/current/artifact?path=shot&token=private-token", name: "Floor plan" };
  const toast = ui.element("appToast");

  await ui.imageAction("save", source);
  assert.deepEqual(calls, [["save", Buffer.from(bytes).toString("base64"), "Floor plan.png", "image/png"]]);
  assert.equal(toast.textContent, "Saved to Pictures/Copilot Remote/Floor plan.png");
  toast.textContent = "";
  await ui.imageAction("copy", source);
  assert.equal(calls[1][0], "copy");
  assert.equal(toast.textContent, "", "Android 13+ shows its own copy confirmation");
  saveResult = "error:Storage is full";
  await ui.imageAction("save", source);
  assert.equal(toast.textContent, "Couldn't save the image: Storage is full");

  ui.setNative({ openConnectionSettings() {} });
  await ui.imageAction("save", source);
  const link = ui.created.at(-1)!;
  assert.equal(link.tag, "a");
  assert.equal(link.clicks, 1);
  assert.equal(link.download, "Floor plan.png");
  assert.equal(new URL(link.href).searchParams.get("download"), "1");
  await ui.imageAction("save", { url: "blob:https://phone.example/desktop", name: "copilot-desktop" });
  assert.match(toast.textContent, /update the Copilot Remote app/);

  let clipboardWrites = 0;
  ui.setWindow({ navigator: { clipboard: { write: async () => { clipboardWrites++; } } }, ClipboardItem: class {} });
  ui.openImageMenu(source);
  assert.equal(ui.element("imageAction-copy").hidden, true, "the WebView clipboard can't hold images, so older apps get no Copy");
  assert.equal(ui.element("imageAction-save").hidden, false);
  assert.equal(ui.element("imageActionUpdateNote").hidden, false);
  await ui.imageAction("copy", source);
  assert.equal(clipboardWrites, 0);
  assert.match(toast.textContent, /Update the Copilot Remote app to copy images/);
});

it("labels publication, recording and filesystem times in local time on gallery and inline cards", () => {
  const ui = harness();
  const updatedAt = "2024-01-03T02:05:00.000Z";
  const art = { ...video, updatedAt };
  const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(updatedAt));
  for (const render of [ui.gallery, (file: object) => ui.shared({ title: "Video", files: [file] })]) {
    assert.ok(render(art).includes(`datetime="${updatedAt}">Modified ${localTime}</time>`));
    for (const [field, label] of [["recordedAt", "Recorded"], ["publishedAt", "Published"]]) {
      assert.ok(render({ ...art, updatedAt: "2030-01-01", [field]: updatedAt })
        .includes(`datetime="${updatedAt}">${label} ${localTime}</time>`));
      assert.notEqual(ui.signature({ artifacts: [art] }), ui.signature({ artifacts: [{ ...art, [field]: updatedAt }] }));
    }
    assert.doesNotMatch(render(video), /<time\b/);
    assert.doesNotMatch(render({ ...art, updatedAt: "invalid" }), /<time\b/);
  }
  assert.notEqual(ui.signature({ artifacts: [art] }), ui.signature({ artifacts: [{ ...art, updatedAt: "2024-01-04T02:05:00.000Z" }] }));
});

it("keeps Enter for new lines and sends only with Ctrl/Cmd+Enter outside IME composition", () => {
  const ui = harness();
  assert.equal(ui.sendShortcut({ key: "Enter" }), false);
  assert.equal(ui.sendShortcut({ key: "Enter", shiftKey: true }), false);
  assert.equal(ui.sendShortcut({ key: "Enter", ctrlKey: true }), true);
  assert.equal(ui.sendShortcut({ key: "Enter", metaKey: true }), true);
  assert.equal(ui.sendShortcut({ key: "Enter", ctrlKey: true, isComposing: true }), false);
  assert.equal(ui.sendShortcut({ key: "Enter", ctrlKey: true, keyCode: 229 }), false);
});

it("shows published videos as playable cards with titles and keeps files outside the gallery cap clickable", () => {
  const ui = harness();
  const html = ui.shared({ title: 'Demo <unsafe>', kind: "video", files: [video] });
  assert.match(html, /Demo &lt;unsafe&gt;/);
  assert.match(html, /data-artifact-id="video"/);
  assert.match(html, /VIDEO \/ MP4/);
  assert.deepEqual(ui.artifactOutsideGallery(video), video);
});

it("uses native seekable media controls without autoplay, releases playback on close, and surfaces decode errors", () => {
  const ui = harness();
  ui.open(video);
  const media = ui.element("mediaModalContent").children[0];
  assert.equal(media.tag, "video");
  assert.equal(media.controls, true);
  assert.equal(media.preload, "metadata");
  assert.equal(media.attributes.has("playsinline"), true);
  assert.equal(media.attributes.has("autoplay"), false);
  assert.match(media.src, /token=private-token/);
  media.events.get("error")!();
  assert.match(ui.element("mediaModalContent").children[1].textContent, /Playback failed/);
  ui.release("mediaModal");
  assert.equal(media.paused, true);
  assert.equal(media.src, "");
  assert.equal(ui.element("mediaModalContent").children.length, 0);
});

it("renders Markdown images and local document assets without leaking auth to remote links or executing HTML", () => {
  const ui = harness();
  const art = { url: "/api/sessions/current/artifact?path=note.md" };
  const html = ui.markdown("# Title\n![view](image.png)\n[external](https://example.com/view)\n<script>alert(1)</script>", art);
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /relative=image.png&amp;token=private-token/);
  assert.match(html, /href="https:\/\/example.com\/view"/);
  assert.doesNotMatch(html, /example.com\/view\?token/);
  assert.doesNotMatch(html, /<script>/);
  assert.equal(ui.url("https://other.example/file.mp4"), "https://other.example/file.mp4");
  assert.doesNotMatch(ui.markdown("[bad](javascript:alert(1))"), /href=/);
});

it("makes unsupported panels explicit and does not send users to their phone's localhost", () => {
  const ui = harness();
  const html = ui.shared({ kind: "canvas", title: "Preview", url: "http://127.0.0.1:4173/", files: [] });
  assert.match(html, /on the desktop, not your phone/);
  assert.doesNotMatch(html, /href=/);
  assert.match(ui.shared({ title: "Custom", files: [], unavailableReason: "Desktop only" }), /Desktop only/);
  assert.doesNotMatch(ui.shared({ title: "Bad", files: [], url: "javascript:alert(1)" }), /href=/);
});

it("refreshes canvas lifecycle changes even without a new chat message", () => {
  const ui = harness();
  for (const type of ["session.canvas.opened", "session.canvas.recorded", "session.canvas.closed"]) {
    ui.event({ type: "session_event", sessionId: "current", event: { type } });
  }
  assert.deepEqual(ui.refreshes, [200, 200, 200]);
});

it("only captures Desktop after explicit opening, surfaces capture refusal, and stops on close", async () => {
  const ui = harness();
  assert.equal(ui.captures(), 0);
  ui.desktop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.captures(), 1);
  assert.equal(ui.desktopActive(), true);
  assert.ok(ui.element("mediaModalContent").children.some((e) => e.textContent.includes("Copilot is minimized")));
  ui.release("mediaModal");
  assert.equal(ui.desktopActive(), false);
  assert.equal(ui.element("mediaModalContent").children.length, 0);
});
