import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

// session-store resolves ~/.copilot at import time, so point the home dir at a sandbox first.
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "remote-agent-attr-"));
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;

type Turn = { role: string; content: string; parentToolCallId?: string };
type Store = {
  getSessionConversationAndArtifacts(id: string): {
    turns: Turn[];
    subAgents: Array<{ toolCallId: string; turns: Turn[] }>;
  };
  stopBackgroundWork(): void;
};

let store: Store;

function writeSession(id: string, events: Array<Record<string, unknown>>): void {
  const dir = path.join(fakeHome, ".copilot", "session-state", id);
  fs.mkdirSync(dir, { recursive: true });
  let t = Date.parse("2026-11-03T05:00:00Z");
  const lines = events.map((ev, i) => {
    const { type, ...rest } = ev;
    return JSON.stringify({ type, id: `ev-${i}`, timestamp: new Date((t += 1000)).toISOString(), parentId: null, ...rest });
  });
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${lines.join("\n")}\n`);
}

describe("turn attribution with interleaved sub-agents", () => {
  before(async () => {
    const mod = await import("../src/session-store.js");
    store = new mod.SessionStateStore({ persistEventIndex: false }) as unknown as Store;
  });

  after(() => {
    store?.stopBackgroundWork();
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  it("keeps root replies in the main conversation while a sub-agent turn is open", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    writeSession(id, [
      { type: "session.start", data: { selectedModel: "auto", context: { cwd: fakeHome } } },
      { type: "user.message", data: { content: "build it", interactionId: "i1" } },
      { type: "assistant.turn_start", data: { turnId: "0", interactionId: "i1" } },
      {
        type: "assistant.message",
        data: {
          messageId: "m-root-0",
          content: "",
          interactionId: "i1",
          turnId: "0",
          toolRequests: [{ toolCallId: "call-task", name: "task", arguments: { prompt: "explore" } }],
        },
      },
      { type: "assistant.turn_end", data: { turnId: "0" } },
      // Sub-agent turn opens and stays open while the root agent continues.
      { type: "assistant.turn_start", agentId: "agent-a", data: { turnId: "0", interactionId: "i1", parentToolCallId: "call-task" } },
      { type: "assistant.turn_start", data: { turnId: "1", interactionId: "i1" } },
      { type: "assistant.message", agentId: "agent-a", data: { messageId: "m-sub-0", content: "sub progress", interactionId: "i1", turnId: "0", parentToolCallId: "call-task" } },
      { type: "assistant.message", data: { messageId: "m-root-1", content: "root reply while sub runs", interactionId: "i1", turnId: "1" } },
      { type: "assistant.turn_end", data: { turnId: "1" } },
      // Root turn id collides with the sub-agent's turn id; it must still be attributed to root.
      { type: "assistant.turn_start", data: { turnId: "0", interactionId: "i1" } },
      { type: "assistant.message", data: { messageId: "m-root-2", content: "root reply with colliding turn id", interactionId: "i1", turnId: "0" } },
      { type: "assistant.turn_end", agentId: "agent-a", data: { turnId: "0" } },
      { type: "assistant.turn_end", data: { turnId: "0" } },
    ]);

    const result = store.getSessionConversationAndArtifacts(id);
    const rootAssistant = result.turns.filter((t) => t.role === "assistant" && !t.parentToolCallId).map((t) => t.content);
    assert.ok(rootAssistant.includes("root reply while sub runs"), JSON.stringify(rootAssistant));
    assert.ok(rootAssistant.includes("root reply with colliding turn id"), JSON.stringify(rootAssistant));
    assert.ok(!rootAssistant.includes("sub progress"));
    const sub = result.subAgents.find((sa) => sa.toolCallId === "call-task");
    assert.deepEqual(sub?.turns.map((t) => t.content), ["sub progress"]);
  });

  it("still attributes legacy sub-agent messages that only carry turn ids", () => {
    const id = "66666666-7777-8888-9999-000000000000";
    writeSession(id, [
      { type: "session.start", data: { selectedModel: "auto", context: { cwd: fakeHome } } },
      { type: "user.message", data: { content: "go", interactionId: "i1" } },
      { type: "assistant.turn_start", data: { turnId: "4", interactionId: "i1" } },
      {
        type: "assistant.message",
        data: {
          messageId: "m-legacy-task",
          content: "",
          interactionId: "i1",
          turnId: "4",
          toolRequests: [{ toolCallId: "call-legacy", name: "task", arguments: { prompt: "legacy" } }],
        },
      },
      { type: "assistant.turn_end", data: { turnId: "4" } },
      { type: "assistant.turn_start", data: { turnId: "5", interactionId: "i1", parentToolCallId: "call-legacy" } },
      { type: "assistant.message", data: { messageId: "m-legacy-sub", content: "legacy sub text", interactionId: "i1", turnId: "5" } },
      { type: "assistant.turn_end", data: { turnId: "5" } },
      { type: "assistant.turn_start", data: { turnId: "6", interactionId: "i1" } },
      { type: "assistant.message", data: { messageId: "m-legacy-root", content: "legacy root text", interactionId: "i1", turnId: "6" } },
      { type: "assistant.turn_end", data: { turnId: "6" } },
    ]);

    const result = store.getSessionConversationAndArtifacts(id);
    const sub = result.subAgents.find((sa) => sa.toolCallId === "call-legacy");
    assert.deepEqual(sub?.turns.map((t) => t.content), ["legacy sub text"]);
    const root = result.turns.find((t) => t.content === "legacy root text");
    assert.ok(root);
    assert.equal(root.parentToolCallId, undefined);
    assert.ok(!result.turns.some((t) => t.content === "legacy sub text"));
  });
});
