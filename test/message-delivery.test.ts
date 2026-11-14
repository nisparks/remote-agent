import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import { WebSocket } from "ws";
import { DesktopAppBridge } from "../src/desktop-bridge.js";
import { CopilotSdkEngine } from "../src/sdk-engine.js";
import { RemoteAgentServer } from "../src/server.js";

type Reply = Record<string, unknown>;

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
