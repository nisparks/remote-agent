import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { DesktopAppBridge } from "../src/desktop-bridge.js";
import { CopilotSdkEngine } from "../src/sdk-engine.js";
import { RemoteAgentServer } from "../src/server.js";

type Reply = Record<string, unknown>;

it("confirms Stop only when the requested root session goes idle", async (t) => {
  const bridge = new DesktopAppBridge();
  const sent: Reply[] = [];
  t.mock.method(bridge, "sendRaw", (message: Reply) => { sent.push(message); return true; });
  let stopped = false;
  const stopping = bridge.abortSession("target").then(() => { stopped = true; });
  assert.equal(sent[0].type, "abort_session");
  assert.equal(sent[0].session_id, "target");
  const idle = (session_id: string, agentId?: string) =>
    bridge.emit("desktop_message", { type: "session_event", session_id, event: { type: "session.idle", agentId } });
  idle("other");
  idle("target", "child");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  idle("target");
  await stopping;
  assert.equal(stopped, true);
  assert.equal(sent.length, 1);
  const disconnected = bridge.abortSession("target");
  bridge.emit("disconnected");
  await assert.rejects(disconnected, /disconnected before confirmation/);
});

it("reconnects after a failed handshake and releases an unconfirmed model switch on disconnect", { timeout: 10_000 }, async (t) => {
  const http = createServer();
  const desktop = new WebSocketServer({ noServer: true });
  let attempts = 0;
  http.on("upgrade", (req, socket, head) => {
    if (++attempts === 1) return socket.destroy();
    desktop.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (raw) => {
        const request = JSON.parse(String(raw));
        if (request.type === "send_message") {
          ws.send(JSON.stringify({ type: "session_message_sent", request_id: request.request_id, message_id: "after-reconnect" }));
        }
        if (request.type === "set_session_model") ws.close();
      });
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address !== "string");
  const bridge = new DesktopAppBridge();
  t.mock.method(bridge as unknown as { readConnectionInfo(): unknown }, "readConnectionInfo",
    () => ({ port: address.port, pid: null, token: "fixture" }));
  t.after(() => {
    bridge.stop();
    for (const ws of desktop.clients) ws.terminate();
    desktop.close();
    http.close();
  });
  const connected = new Promise<void>((resolve) => bridge.on("status", (s) => { if (s.connected) resolve(); }));
  bridge.start();
  await connected;
  const result = await bridge.sendMessage({ sessionId: "s", prompt: "hi" });
  assert.equal(result.confirmed, true);
  assert.equal(result.messageId, "after-reconnect");
  assert.equal(attempts, 2);
  await assert.rejects(bridge.setSessionModel("s", { model: "other" }), /disconnected before confirming the model/);
});

it("reports whether the desktop app took a message", async (t) => {
  const bridge = new DesktopAppBridge();
  (bridge as unknown as { connected: boolean }).connected = true;
  let answer: () => Promise<Reply> = async () => ({ type: "session_message_sent", message_id: "m1" });
  let finalCheck: ((m: Reply) => boolean) | undefined;
  t.mock.method(bridge, "request", (_payload: Reply, _timeout: number, isFinal?: (m: Reply) => boolean) => {
    finalCheck = isFinal;
    return answer();
  });

  assert.deepEqual(await bridge.sendMessage({ sessionId: "s", prompt: "hi" }),
    { ok: true, method: "desktop-ws", confirmed: true, messageId: "m1" });
  assert.equal(finalCheck?.({ type: "pending_messages.modified" }), false, "progress updates aren't the answer");

  answer = async () => ({ type: "session_message_delivery_unknown", message_id: "m2" });
  assert.equal((await bridge.sendMessage({ sessionId: "s", prompt: "hi" })).confirmed, false);

  answer = async () => { throw new Error("Timed out waiting for Desktop response to send_message"); };
  assert.equal((await bridge.sendMessage({ sessionId: "s", prompt: "hi" })).confirmed, false);

  answer = async () => { throw new Error("Failed to send message: not found: session s"); };
  await assert.rejects(bridge.sendMessage({ sessionId: "s", prompt: "hi" }), { message: "not found: session s" });
});

it("tells phones when the desktop app refuses or can't confirm a message", async (t) => {
  let outcome: () => Promise<Awaited<ReturnType<DesktopAppBridge["sendMessage"]>>>;
  t.mock.method(DesktopAppBridge.prototype, "start", () => {});
  t.mock.method(DesktopAppBridge.prototype, "isConnected", () => true);
  t.mock.method(DesktopAppBridge.prototype, "sendMessage", () => outcome());
  const server = new RemoteAgentServer({
    port: 0, host: "127.0.0.1", customToken: "message-delivery-fixture",
    allowLocalhostBypass: false, enableWanAutoStart: false,
  });
  const { port } = await server.start();
  t.after(() => server.stop());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=message-delivery-fixture`);
  t.after(() => ws.terminate());
  await once(ws, "open");
  const broadcasts: Reply[] = [];
  ws.on("message", (data) => broadcasts.push(JSON.parse(String(data)) as Reply));
  const send = (prompt: string) => fetch(`http://127.0.0.1:${port}/api/sessions/delivery-session/message`, {
    method: "POST",
    headers: { Authorization: "Bearer message-delivery-fixture", "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  const broadcastFor = (type: string, id: unknown) => broadcasts.find((m) => m.type === type && m.steeringItemId === id);

  const stop = () => fetch(`http://127.0.0.1:${port}/api/sessions/delivery-session/abort`, {
    method: "POST", headers: { Authorization: "Bearer message-delivery-fixture" },
  });
  const disconnected = await stop();
  assert.equal(disconnected.status, 502);
  assert.match(await disconnected.text(), /not connected/);
  t.mock.method(DesktopAppBridge.prototype, "abortSession", async () => { throw new Error("Timed out waiting for Desktop response"); });
  const timeout = await stop();
  assert.equal(timeout.status, 504);
  assert.match(await timeout.text(), /hasn't confirmed/);

  outcome = async () => { throw new Error("not found: session delivery-session"); };
  const refused = await send("refused");
  assert.equal(refused.status, 502);
  assert.match((await refused.json() as { error: string }).error, /not found: session delivery-session/);
  const queued = broadcasts.find((m) => m.type === "steering_queued") as { steeringItem: { id: string } };
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(broadcastFor("steering_failed", queued.steeringItem.id), "phones drop the refused message");

  outcome = async () => ({ ok: true, method: "desktop-ws", confirmed: false });
  const unknown = await send("unknown");
  assert.equal(unknown.status, 200);
  const body = await unknown.json() as { confirmed: boolean; steeringItem: { id: string; unconfirmed?: boolean } };
  assert.equal(body.confirmed, false);
  assert.equal(body.steeringItem.unconfirmed, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(broadcastFor("steering_unconfirmed", body.steeringItem.id));

  outcome = async () => ({ ok: true, method: "desktop-ws", confirmed: true, messageId: "m3" });
  const delivered = await send("delivered");
  assert.equal(delivered.status, 200);
  assert.deepEqual(
    { ...(await delivered.json() as Reply), steeringItem: undefined, attachmentPaths: undefined },
    { ok: true, method: "desktop-ws", confirmed: true, messageId: "m3", steeringItem: undefined, attachmentPaths: undefined }
  );
});

it("names every attachment for the desktop app and the Copilot SDK", async (t) => {
  const file = "C:\\Users\\me\\.copilot\\remote-uploads\\markup.png";
  const expected = [{ type: "file", path: file, displayName: "markup.png" }];

  const bridge = new DesktopAppBridge();
  (bridge as unknown as { connected: boolean }).connected = true;
  let desktopPayload: Reply | undefined;
  t.mock.method(bridge, "request", async (payload: Reply) => {
    desktopPayload = payload;
    return { type: "session_message_sent", message_id: "m1" };
  });
  await bridge.sendMessage({ sessionId: "s", prompt: "see image", attachmentPaths: [file] });
  assert.deepEqual(desktopPayload?.attachments, expected);

  let sdkPayload: Reply | undefined;
  const engine = new CopilotSdkEngine();
  (engine as unknown as { sdkModule: Record<string, unknown> }).sdkModule = {
    CopilotClient: class {
      async start() {}
      async resumeSession() {
        return { send: async (payload: Reply) => { sdkPayload = payload; return "sdk-1"; } };
      }
    },
  };
  await engine.resumeAndSend({ sessionId: "s", prompt: "see image", attachmentPaths: [file] });
  assert.deepEqual(sdkPayload?.attachments, expected);
});
