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
    constructor(readonly tag = "div") {}
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    removeAttribute(key: string) { if (key === "src") this.src = ""; this.attributes.delete(key); }
    addEventListener(key: string, callback: () => void) { this.events.set(key, callback); }
    append(...elements: Element[]) { this.children.push(...elements); }
    replaceChildren(...elements: Element[]) { this.children = elements; }
    querySelectorAll(selector: string) { return selector === "video, audio" ? this.children.filter((c) => ["video", "audio"].includes(c.tag)) : []; }
    pause() { this.paused = true; }
    load() { this.loads++; }
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const refreshes: number[] = [];
  let captureRequests = 0;
  const ctx = vm.createContext({
    URL, URLSearchParams, console, AbortController, setTimeout, clearTimeout,
    fetch: async () => {
      captureRequests++;
      return { ok: false, json: async () => ({ error: "Copilot is minimized" }) };
    },
    localStorage: { getItem: () => null },
    document: { getElementById: element, addEventListener() {}, createElement: (tag: string) => new Element(tag) },
    window: { location: { href: "https://phone.example/", host: "phone.example" }, addEventListener() {}, history: { pushState() {} } },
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
    drawer(sessions) { state.sessions = sessions; renderSessionsList(); return document.getElementById("sessionsList").innerHTML; },
    desktopActive() { return state.desktopView !== null; },
    artifactOutsideGallery(art) { state.turns = [{ artifacts: [art] }]; return findArtifact(art.id); },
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
    drawer(sessions: object[]): string;
    desktopActive(): boolean;
    artifactOutsideGallery(art: object): object;
  };
  return { ...ui, element, refreshes, captures: () => captureRequests };
}

const video = { id: "video", name: "Demo.mp4", category: "video", url: "/api/sessions/current/artifact?path=demo.mp4" };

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
