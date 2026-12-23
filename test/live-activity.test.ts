import assert from "node:assert/strict";
import { it } from "node:test";
import { LiveActivityTracker } from "../src/live-activity.js";

const modelMessage = (content: string, reasoning = "", role = "assistant") => ({
  type: "model.message",
  data: { kind: "message", turn: 1, modelCall: { model: "m" }, message: { role, content, reasoning_text: reasoning } },
});

it("streams root model output and ignores sub-agents and tool results", () => {
  const live = new LiveActivityTracker();
  assert.equal(live.apply("s", { ...modelMessage("from a sub-agent"), agentId: "sub-1" }), false);
  assert.equal(live.apply("s", modelMessage("tool output", "", "tool")), false);
  assert.equal(live.get("s"), null);

  assert.equal(live.apply("s", modelMessage("Working on it", "Thinking hard")), true);
  assert.equal(live.get("s")?.content, "Working on it");
  assert.equal(live.get("s")?.reasoning, "Thinking hard");
  assert.equal(live.apply("s", modelMessage("Working on it", "Thinking hard")), false, "repeats change nothing");
});

it("accumulates token deltas and starts over for a new message or reasoning block", () => {
  const live = new LiveActivityTracker();
  live.apply("s", { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "First " } });
  live.apply("s", { type: "assistant.reasoning_delta", data: { reasoningId: "r1", deltaContent: "thought" } });
  assert.equal(live.get("s")?.reasoning, "First thought");
  live.apply("s", { type: "assistant.reasoning_delta", data: { reasoningId: "r2", deltaContent: "Next" } });
  assert.equal(live.get("s")?.reasoning, "Next");

  live.apply("s", { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: "Hello" } });
  live.apply("s", { type: "assistant.message_delta", data: { messageId: "m1", deltaContent: " world" } });
  assert.equal(live.get("s")?.content, "Hello world");
  live.apply("s", { type: "assistant.message_start", data: { messageId: "m2" } });
  assert.equal(live.get("s")?.content, "");
});

it("clears text once the reply is persisted but keeps progress until the session goes idle", () => {
  const live = new LiveActivityTracker();
  live.apply("s", { type: "assistant.intent", data: { intent: "Fixing tests" } });
  live.apply("s", {
    type: "assistant.fusion_phase_activity",
    data: { phaseKind: "draft", role: "writer", activity: "model_output", totalResponseSizeBytes: 2048 },
  });
  live.apply("s", modelMessage("Done", "Because"));
  live.apply("s", { type: "assistant.message", data: { content: "Done", reasoningText: "Because" } });

  const after = live.get("s");
  assert.equal(after?.content, "");
  assert.equal(after?.reasoning, "");
  assert.equal(after?.intent, "Fixing tests");
  assert.equal(after?.phase?.kind, "draft");
  assert.equal(after?.phase?.bytes, 2048);

  assert.equal(live.apply("s", modelMessage("Done", "Because")), false, "a late copy of the final reply isn't live text");

  live.apply("s", { type: "session.idle" });
  assert.equal(live.get("s"), null);
});

it("orders snapshots and only bumps the text sequence for text changes", () => {
  const live = new LiveActivityTracker();
  live.apply("a", modelMessage("one"));
  const first = live.get("a")!;
  assert.equal(first.textSeq, first.seq);

  live.apply("a", { type: "assistant.intent", data: { intent: "Reading" } });
  const second = live.get("a")!;
  assert.ok(second.seq > first.seq);
  assert.equal(second.textSeq, first.textSeq, "an intent change leaves the text alone");

  live.apply("b", modelMessage("other session"));
  assert.ok(live.seqOf("b") > live.seqOf("a"));

  const beforeClear = live.seqOf("a");
  assert.deepEqual(live.clearAll().sort(), ["a", "b"]);
  assert.equal(live.get("a"), null);
  assert.ok(live.seqOf("a") > beforeClear, "a clear is itself a newer state");
});
