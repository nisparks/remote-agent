import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { it } from "node:test";
import { WebSocket } from "ws";
import { DesktopAppBridge } from "../src/desktop-bridge.js";
import { RemoteAgentServer } from "../src/server.js";

type Message = Record<string, any>;

async function connect(port: number, token: string, watch?: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const received: Message[] = [];
  ws.on("message", (data) => received.push(JSON.parse(String(data))));
  await once(ws, "open");
  if (watch !== undefined) ws.send(JSON.stringify({ type: "watch", sessionId: watch }));
  return { ws, received };
}

it("streams live progress only to phones viewing that session, without raw event floods", async (t) => {
  let bridge!: DesktopAppBridge;
  t.mock.method(DesktopAppBridge.prototype, "start", function (this: DesktopAppBridge) {
    bridge = this;
  });
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "isSessionBusy", () => true);
  const token = "live-stream-fixture";
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: token,
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());

  const viewer = await connect(port, token, "s1");
  const elsewhere = await connect(port, token, "s2");
  const legacy = await connect(port, token);
  t.after(() => [viewer, elsewhere, legacy].forEach((c) => c.ws.terminate()));
  await sleep(100);

  const emit = (event: Record<string, unknown>) => bridge.emit("session_event", { sessionId: "s1", event });
  emit({ type: "assistant.turn_start", data: { turnId: "1" } });
  emit({ type: "assistant.message_delta", data: { messageId: "m", deltaContent: "Hello" } });
  emit({ type: "assistant.message_delta", data: { messageId: "m", deltaContent: " world" } });
  for (let i = 0; i < 20; i++) {
    emit({ type: "assistant.fusion_phase_activity", data: { phaseKind: "draft", role: "writer", totalResponseSizeBytes: i * 100 } });
  }
  emit({ type: "assistant.message", agentId: "sub-1", data: { content: "sub-agent reply" } });
  emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "powershell", arguments: { command: "x".repeat(5000) } } });
  await sleep(900);

  const live = viewer.received.filter((m) => m.type === "session_live" && m.sessionId === "s1");
  assert.ok(live.length >= 1 && live.length <= 5, `throttled live updates, got ${live.length}`);
  const latestText = [...live].reverse().find((m) => m.live?.content !== undefined);
  assert.equal(latestText?.live.content, "Hello world");
  assert.equal(live.at(-1)?.live.phase.kind, "draft");

  const events = viewer.received.filter((m) => m.type === "session_event");
  assert.deepEqual(events.map((m) => m.event.type), ["assistant.turn_start", "assistant.message", "tool.execution_start"]);
  assert.equal(events[1].event.agentId, "sub-1");
  const toolStart = events[2].event;
  assert.equal(toolStart.data.toolName, "powershell");
  assert.equal(toolStart.data.arguments, undefined, "bulky fields stay on the desktop");

  assert.equal(elsewhere.received.filter((m) => m.sessionId === "s1").length, 0);
  assert.ok(legacy.received.some((m) => m.type === "session_event"), "phones that never said what they view still get events");
  for (const client of [viewer, legacy]) {
    assert.ok(!client.received.some((m) => m.event?.type?.endsWith("_delta") || m.event?.type?.startsWith("assistant.fusion")));
  }

  // A phone opening the session mid-reply is caught up straight away.
  const late = await connect(port, token, "s1");
  t.after(() => late.ws.terminate());
  await sleep(150);
  const catchUp = late.received.find((m) => m.type === "session_live");
  assert.equal(catchUp?.live.content, "Hello world");

  emit({ type: "session.idle", data: {} });
  await sleep(500);
  assert.equal(viewer.received.filter((m) => m.type === "session_live").at(-1)?.live, null);

  emit({ type: "permission.requested", agentId: "sub-1", data: {
    requestId: "permission-1", permissionRequest: { kind: "shell", fullCommandText: "private details" },
  } });
  emit({ type: "permission.completed", data: { requestId: "permission-1", result: { kind: "approved" } } });
  await sleep(200);
  const permissions = viewer.received.filter((m) => m.event?.type?.startsWith("permission."));
  assert.equal(permissions.length, 2);
  assert.equal(permissions[0].event.agentId, "sub-1");
  assert.equal(permissions[0].event.data.requestId, "permission-1");
  assert.equal(permissions[0].event.data.permissionRequest, undefined, "full permission details are fetched over the authenticated API");
  assert.equal(elsewhere.received.filter((m) => m.event?.type?.startsWith("permission.")).length, 0);

  emit({ type: "session.canvas.recorded", data: { instanceId: "editor", canvasId: "editor", input: { content: "large input".repeat(1000) } } });
  await sleep(100);
  const canvas = viewer.received.find((m) => m.event?.type === "session.canvas.recorded");
  assert.equal(canvas?.event.data.instanceId, "editor");
  assert.equal(canvas?.event.data.input, undefined);
  assert.ok(!elsewhere.received.some((m) => m.event?.type === "session.canvas.recorded"));
});
