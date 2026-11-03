/**
 * Tracks what each session's root agent is doing right now, from the desktop's live events, so phones can
 * show progress before the finished message lands in events.jsonl. Newer desktop builds no longer push
 * token deltas; they push whole model outputs (`model.message`), reasoning blocks, intents, and Copilot
 * Fusion phase activity instead. Sub-agent events (which carry an agentId) never touch the root state.
 */

const MAX_CONTENT_CHARS = 24_000;
const MAX_REASONING_CHARS = 8_000;
const STALE_AFTER_MS = 10 * 60_000;

export interface LivePhase {
  kind?: string;
  role?: string;
  pattern?: string;
  activity?: string;
  bytes?: number;
  status?: string;
}

export interface LiveActivity {
  content: string;
  reasoning: string;
  intent?: string;
  phase?: LivePhase;
  /** Bumped on every change; lets clients drop out-of-order snapshots. */
  seq: number;
  /** Bumped only when content or reasoning change, so text can be left out of updates that don't touch it. */
  textSeq: number;
  updatedAt: number;
}

export interface LiveEvent {
  type?: unknown;
  agentId?: unknown;
  data?: unknown;
}

const tail = (text: string, max: number): string => (text.length > max ? `…${text.slice(-max)}` : text);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export class LiveActivityTracker {
  private readonly states = new Map<string, LiveActivity>();
  private readonly lastSeq = new Map<string, number>();
  private readonly reasoningIds = new Map<string, string>();
  /** The last persisted root reply per session, so a late model.message can't resurface it as live text. */
  private readonly finals = new Map<string, { content: string; reasoning: string }>();
  private seqCounter = 0;

  /** Applies one live event. Returns true when the session's live state changed. */
  apply(sessionId: string, ev: LiveEvent | null | undefined): boolean {
    if (!sessionId || !ev || ev.agentId) return false;
    const type = str(ev.type);
    const data = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;

    switch (type) {
      case "assistant.message_start": {
        const s = this.states.get(sessionId);
        if (!s?.content) return false;
        return this.update(sessionId, (st) => {
          st.content = "";
          return true;
        }, true);
      }
      case "assistant.message_delta": {
        const delta = str(data.deltaContent);
        if (!delta) return false;
        return this.update(sessionId, (s) => {
          s.content = tail(s.content + delta, MAX_CONTENT_CHARS);
          return true;
        }, true);
      }
      case "assistant.reasoning_delta": {
        const delta = str(data.deltaContent) || str(data.delta);
        if (!delta) return false;
        const reasoningId = str(data.reasoningId);
        const isNewBlock = Boolean(reasoningId) && this.reasoningIds.get(sessionId) !== reasoningId;
        if (reasoningId) this.reasoningIds.set(sessionId, reasoningId);
        return this.update(sessionId, (s) => {
          s.reasoning = tail((isNewBlock ? "" : s.reasoning) + delta, MAX_REASONING_CHARS);
          return true;
        }, true);
      }
      case "assistant.reasoning": {
        const content = str(data.content).trim();
        if (!content) return false;
        const reasoningId = str(data.reasoningId);
        if (reasoningId) this.reasoningIds.set(sessionId, reasoningId);
        return this.update(sessionId, (s) => {
          const next = tail(content, MAX_REASONING_CHARS);
          if (next === s.reasoning) return false;
          s.reasoning = next;
          return true;
        }, true);
      }
      case "model.message": {
        // Root model output only: sub-agents send none, and tool results arrive with role "tool".
        const message = (data.message && typeof data.message === "object" ? data.message : {}) as Record<string, unknown>;
        if (message.role !== undefined && message.role !== "assistant") return false;
        const final = this.finals.get(sessionId);
        let content = str(message.content).trim();
        let reasoning = (str(message.reasoning_text) || str(message.reasoningText)).trim();
        if (final && content && content === final.content) content = "";
        if (final && reasoning && reasoning === final.reasoning) reasoning = "";
        if (!content && !reasoning) return false;
        return this.update(sessionId, (s) => {
          let changed = false;
          if (content) {
            const next = tail(content, MAX_CONTENT_CHARS);
            if (next !== s.content) {
              s.content = next;
              changed = true;
            }
          }
          if (reasoning) {
            const next = tail(reasoning, MAX_REASONING_CHARS);
            if (next !== s.reasoning) {
              s.reasoning = next;
              changed = true;
            }
          }
          return changed;
        }, true);
      }
      case "assistant.intent": {
        const intent = str(data.intent).trim();
        if (!intent) return false;
        return this.update(sessionId, (s) => {
          if (s.intent === intent) return false;
          s.intent = intent;
          return true;
        });
      }
      case "assistant.fusion_phase_started":
      case "assistant.fusion_phase_activity":
      case "assistant.fusion_phase_completed":
      case "assistant.fusion_phase_failed": {
        const status = type.slice("assistant.fusion_phase_".length);
        const bytes = typeof data.totalResponseSizeBytes === "number" ? data.totalResponseSizeBytes : undefined;
        const phase: LivePhase = {
          kind: str(data.phaseKind) || undefined,
          role: str(data.role) || undefined,
          pattern: str(data.pattern) || undefined,
          activity: str(data.activity) || undefined,
          bytes,
          status,
        };
        return this.update(sessionId, (s) => {
          const prev = s.phase;
          if (
            prev &&
            prev.kind === phase.kind &&
            prev.role === phase.role &&
            prev.pattern === phase.pattern &&
            prev.activity === phase.activity &&
            prev.status === phase.status &&
            prev.bytes === (phase.bytes ?? prev.bytes)
          ) {
            return false;
          }
          s.phase = { ...phase, bytes: phase.bytes ?? (prev?.kind === phase.kind ? prev?.bytes : undefined) };
          return true;
        });
      }
      case "assistant.message":
      case "assistant.turn_end": {
        if (type === "assistant.message") {
          this.finals.set(sessionId, {
            content: str(data.content).trim(),
            reasoning: str(data.reasoningText).trim(),
          });
        }
        // The finished text is now in the event log; keep the intent and phase until the session goes idle.
        const s = this.states.get(sessionId);
        if (!s || (!s.content && !s.reasoning)) return false;
        return this.update(sessionId, (st) => {
          st.content = "";
          st.reasoning = "";
          return true;
        }, true);
      }
      case "user.message":
      case "session.idle":
      case "abort":
      case "session.error":
        this.reasoningIds.delete(sessionId);
        this.finals.delete(sessionId);
        return this.clear(sessionId);
      default:
        return false;
    }
  }

  /** The session's live state, or null when nothing is in flight. */
  get(sessionId: string): LiveActivity | null {
    const s = this.states.get(sessionId);
    if (!s) return null;
    if (Date.now() - s.updatedAt > STALE_AFTER_MS) {
      this.clear(sessionId);
      return null;
    }
    return { ...s, phase: s.phase ? { ...s.phase } : undefined };
  }

  /** Sequence number of the session's latest change (including a clear); 0 if it never changed. */
  seqOf(sessionId: string): number {
    return this.lastSeq.get(sessionId) || 0;
  }

  clear(sessionId: string): boolean {
    if (!this.states.delete(sessionId)) return false;
    this.lastSeq.set(sessionId, ++this.seqCounter);
    return true;
  }

  clearAll(): string[] {
    const ids = [...this.states.keys()];
    for (const id of ids) this.clear(id);
    return ids;
  }

  private update(sessionId: string, mutate: (s: LiveActivity) => boolean, textChange = false): boolean {
    const existing = this.states.get(sessionId);
    const s: LiveActivity = existing || { content: "", reasoning: "", seq: 0, textSeq: 0, updatedAt: Date.now() };
    if (!mutate(s)) return false;
    s.seq = ++this.seqCounter;
    if (textChange) s.textSeq = s.seq;
    s.updatedAt = Date.now();
    this.states.set(sessionId, s);
    this.lastSeq.set(sessionId, s.seq);
    return true;
  }
}
