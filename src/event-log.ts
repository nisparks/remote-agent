import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyPermissionEvent, PERMISSION_EVENT_TYPES, RUNTIME_LIFECYCLE_EVENT_TYPES } from "./permissions.js";
import { chatUpdate } from "./desktop-content.js";
import { readImageRecord } from "./transcript-images.js";
import type { PendingPermissionRequest } from "./types.js";

const HEAD_BYTES = 64;

/** Event types that the conversation parser understands; everything else is skipped before JSON.parse. */
export const DETAIL_EVENT_TYPES = new Set([
  "session.start",
  "assistant.turn_start",
  "assistant.turn_end",
  "user.message",
  "assistant.message",
  "subagent.started",
  "subagent.completed",
  "subagent.failed",
  "system.notification",
  "tool.execution_start",
  "tool.execution_complete",
  "session.canvas.recorded",
  "session.compaction_complete",
  ...PERMISSION_EVENT_TYPES,
  ...RUNTIME_LIFECYCLE_EVENT_TYPES,
]);

/** Small, rare events that must survive even when they are older than the bounded detail window. */
export const META_EVENT_TYPES = new Set([
  "session.start",
  "subagent.started",
  "subagent.completed",
  "subagent.failed",
  "system.notification",
  "session.canvas.recorded",
  "tool.execution_complete",
]);

export function extractEventType(head: Buffer): string {
  const text = head.toString("latin1");
  const match = /^\s*\{"type":"([^"]{1,60})"/.exec(text);
  return match ? match[1] : "";
}

/**
 * Streams JSONL bytes without decoding skipped lines. Copilot event logs contain multi-MB
 * base64 binary assets, so deciding from the first bytes of each line keeps memory and CPU bounded.
 */
export class JsonlLineScanner {
  private lineStart: number;
  private readonly head = Buffer.alloc(HEAD_BYTES);
  private headLen = 0;
  private decided = false;
  private keep = false;
  private isBinaryAsset = false;
  private parts: Buffer[] = [];
  private partsBytes = 0;
  private firstLineBoundary = -1;

  constructor(
    startOffset: number,
    private readonly accept: (type: string) => boolean,
    private readonly onLine: (line: string, offset: number, type: string) => void,
    private readonly maxLineBytes: number,
    startsMidLine = false,
    private readonly onBinaryAsset?: (start: number, end: number) => void
  ) {
    this.lineStart = startOffset;
    if (startsMidLine) {
      // The bytes before the first newline belong to a line that started before this region.
      this.decided = true;
      this.keep = false;
    }
  }

  /** Offset of the first byte that has not been consumed as part of a complete line. */
  get completedOffset(): number {
    return this.lineStart;
  }

  /** Offset immediately after the first newline seen, or -1 when the scanned bytes contain no newline. */
  get firstBoundary(): number {
    return this.firstLineBoundary;
  }

  push(chunk: Buffer, chunkOffset: number): void {
    let i = 0;
    while (i < chunk.length) {
      const nl = chunk.indexOf(10, i);
      const segEnd = nl === -1 ? chunk.length : nl;
      this.consume(chunk.subarray(i, segEnd), nl !== -1);
      if (nl === -1) break;
      if (this.isBinaryAsset) this.onBinaryAsset?.(this.lineStart, chunkOffset + nl);
      this.finishLine();
      this.lineStart = chunkOffset + nl + 1;
      if (this.firstLineBoundary < 0) this.firstLineBoundary = this.lineStart;
      i = nl + 1;
    }
  }

  private consume(seg: Buffer, lineEndsHere: boolean): void {
    if (!this.decided) {
      const need = HEAD_BYTES - this.headLen;
      if (need > 0 && seg.length > 0) {
        const n = Math.min(need, seg.length);
        seg.copy(this.head, this.headLen, 0, n);
        this.headLen += n;
      }
      if (this.headLen >= HEAD_BYTES || lineEndsHere) {
        this.decided = true;
        const type = extractEventType(this.head.subarray(0, this.headLen));
        this.isBinaryAsset = type === "session.binary_asset";
        this.keep = this.accept(type);
        if (!this.keep) {
          this.parts = [];
          this.partsBytes = 0;
          return;
        }
      } else {
        this.parts.push(Buffer.from(seg));
        this.partsBytes += seg.length;
        return;
      }
    }
    if (!this.keep || seg.length === 0) return;
    if (this.partsBytes + seg.length > this.maxLineBytes) {
      this.keep = false;
      this.parts = [];
      this.partsBytes = 0;
      return;
    }
    // Segments that continue into the next chunk must be copied because read buffers may be reused.
    this.parts.push(lineEndsHere ? seg : Buffer.from(seg));
    this.partsBytes += seg.length;
  }

  private finishLine(): void {
    if (this.keep && this.partsBytes > 0) {
      const buf = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partsBytes);
      let line = buf.toString("utf8");
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) {
        this.onLine(line, this.lineStart, extractEventType(this.head.subarray(0, this.headLen)));
      }
    }
    this.headLen = 0;
    this.isBinaryAsset = false;
    this.decided = false;
    this.keep = false;
    this.parts = [];
    this.partsBytes = 0;
  }
}

export function fileIdentity(stat: fs.Stats): string {
  return `${Math.round(stat.birthtimeMs)}:${stat.ino || 0}`;
}

export interface IndexedMetaLine {
  offset: number;
  line: string;
}

export interface SessionEventIndex {
  fileId: string;
  scannedOffset: number;
  fileSize: number;
  fileMtimeMs: number;
  subAgentsStarted: number;
  subAgentsCompleted: number;
  metaLines: IndexedMetaLine[];
  pendingPermissions: PendingPermissionRequest[];
  imageTimes?: Record<string, string>;
}

const INDEX_FILE_PATH = path.join(os.homedir(), ".copilot", "remote-agent-cache", "event-index-v4.json");
const INDEX_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_META_LINE_BYTES = 256 * 1024;
const MAX_META_LINES_PER_SESSION = 500;

/**
 * Background, persisted index of sub-agent metadata. It scans event logs asynchronously and
 * incrementally so multi-GB logs never block HTTP or WebSocket traffic.
 */
export class EventLogIndexer {
  private readonly indexes = new Map<string, SessionEventIndex>();
  private readonly queue: Array<{ sessionId: string; eventsPath: string; backfillImages: boolean }> = [];
  private readonly queued = new Set<string>();
  private readonly listeners = new Set<(sessionId: string) => void>();
  private draining = false;
  private stopped = false;
  private persistTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(private readonly persist: boolean, private readonly indexFile = INDEX_FILE_PATH) {
    if (persist) this.load();
  }

  get(sessionId: string): SessionEventIndex | undefined {
    return this.indexes.get(sessionId);
  }

  /** A response must be checked against an index that has read the log's current contents. */
  async refresh(sessionId: string, eventsPath: string): Promise<SessionEventIndex> {
    const stat = await fs.promises.stat(eventsPath);
    const identity = fileIdentity(stat);
    const previous = this.get(sessionId);
    const deadline = Date.now() + 8000;
    this.requestScan(sessionId, eventsPath, true);
    while (!this.stopped && Date.now() < deadline) {
      const index = this.get(sessionId);
      if (index?.fileId === identity && index.fileSize >= stat.size && index.fileMtimeMs >= stat.mtimeMs &&
          (index !== previous || index.fileSize === stat.size)) return index;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Permission history is still refreshing. Wait for the desktop to reconnect and try again.");
  }

  onIndexed(listener: (sessionId: string) => void): void {
    this.listeners.add(listener);
  }

  requestScan(sessionId: string, eventsPath: string, priority = false, backfillImages = false): void {
    if (this.stopped) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(eventsPath);
    } catch {
      return;
    }
    const existing = this.indexes.get(sessionId);
    if (existing && existing.fileId === fileIdentity(stat) && existing.fileSize === stat.size &&
        existing.fileMtimeMs === stat.mtimeMs && (!backfillImages || existing.imageTimes)) {
      return;
    }
    if (this.queued.has(sessionId)) {
      if (priority || backfillImages) {
        const idx = this.queue.findIndex((q) => q.sessionId === sessionId);
        if (idx >= 0) this.queue[idx].backfillImages ||= backfillImages;
        if (priority && idx > 0) this.queue.unshift(...this.queue.splice(idx, 1));
      }
      return;
    }
    this.queued.add(sessionId);
    if (priority) {
      this.queue.unshift({ sessionId, eventsPath, backfillImages });
    } else {
      this.queue.push({ sessionId, eventsPath, backfillImages });
    }
    void this.drain();
  }

  stop(): void {
    this.stopped = true;
    this.queue.length = 0;
    this.queued.clear();
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.dirty) this.save();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.stopped && this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.queued.delete(item.sessionId);
        try {
          const changed = await this.scan(item.sessionId, item.eventsPath, item.backfillImages);
          if (changed) {
            this.schedulePersist();
            for (const listener of this.listeners) listener(item.sessionId);
          }
        } catch {
          // A locked/rotated log is retried on the next request
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async scan(sessionId: string, eventsPath: string, backfillImages: boolean): Promise<boolean> {
    const stat = await fs.promises.stat(eventsPath);
    const fileId = fileIdentity(stat);
    let idx = this.indexes.get(sessionId);
    if (!idx || (backfillImages && !idx.imageTimes) || idx.fileId !== fileId || stat.size < idx.scannedOffset ||
        (stat.size === idx.fileSize && stat.mtimeMs !== idx.fileMtimeMs)) {
      idx = {
        fileId,
        scannedOffset: 0,
        fileSize: 0,
        fileMtimeMs: 0,
        subAgentsStarted: 0,
        subAgentsCompleted: 0,
        metaLines: [],
        pendingPermissions: [],
        imageTimes: {},
      };
    }
    if (stat.size === idx.fileSize && stat.mtimeMs === idx.fileMtimeMs && idx.scannedOffset > 0) return false;

    const imageTimes = idx.imageTimes ? { ...idx.imageTimes } : undefined;
    const working: SessionEventIndex = { ...idx, metaLines: [...idx.metaLines], imageTimes };
    const imageRanges: Array<[number, number]> = [];
    const pending = new Map(idx.pendingPermissions.map((request) => [request.requestId, request]));
    const scanner = new JsonlLineScanner(
      working.scannedOffset,
      (type) => META_EVENT_TYPES.has(type) || PERMISSION_EVENT_TYPES.has(type) || RUNTIME_LIFECYCLE_EVENT_TYPES.has(type),
      (line, offset, type) => {
        if (type === "tool.execution_complete") {
          let event: { data?: { success?: boolean; result?: unknown } };
          try { event = JSON.parse(line); } catch { return; }
          if (event.data?.success === false || !chatUpdate(event.data?.result)) return;
        }
        if (PERMISSION_EVENT_TYPES.has(type) || RUNTIME_LIFECYCLE_EVENT_TYPES.has(type)) {
          let event: Record<string, unknown>;
          try { event = JSON.parse(line); } catch { return; }
          applyPermissionEvent(pending, event);
          if (!META_EVENT_TYPES.has(type)) return;
        }
        if (type === "system.notification" && !line.includes('"agent_completed"')) return;
        if (type === "subagent.started") working.subAgentsStarted++;
        if (type === "subagent.completed" || type === "subagent.failed") working.subAgentsCompleted++;
        working.metaLines.push({ offset, line });
        if (working.metaLines.length > MAX_META_LINES_PER_SESSION) {
          // Keep session.start plus the newest sub-agent metadata
          const first = working.metaLines[0];
          working.metaLines = [first, ...working.metaLines.slice(-(MAX_META_LINES_PER_SESSION - 1))];
        }
      },
      MAX_META_LINE_BYTES, false, imageTimes ? (start, end) => imageRanges.push([start, end]) : undefined
    );

    const handle = await fs.promises.open(eventsPath, "r");
    try {
      let pos = working.scannedOffset;
      while (pos < stat.size && !this.stopped) {
        const len = Math.min(INDEX_CHUNK_BYTES, stat.size - pos);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await handle.read(buf, 0, len, pos);
        if (bytesRead <= 0) break;
        scanner.push(bytesRead === len ? buf : buf.subarray(0, bytesRead), pos);
        for (const [start, end] of imageRanges) {
          const record = await readImageRecord(handle, start, end);
          if (imageTimes && record && (!imageTimes[record.digest] || record.timestamp < imageTimes[record.digest])) {
            imageTimes[record.digest] = record.timestamp;
          }
        }
        imageRanges.length = 0;
        pos += bytesRead;
        // Yield and cap background I/O so the server stays responsive while indexing large logs.
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      await handle.close();
    }
    if (this.stopped) return false;

    working.scannedOffset = scanner.completedOffset;
    working.fileSize = stat.size;
    working.fileMtimeMs = stat.mtimeMs;
    working.pendingPermissions = [...pending.values()];
    this.indexes.set(sessionId, working);
    return true;
  }

  private schedulePersist(): void {
    if (!this.persist) return;
    this.dirty = true;
    if (this.persistTimer) return;
    // The index rewrites a multi-MB file synchronously; after a crash, unsaved progress is just rescanned.
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.save();
    }, 15_000);
    this.persistTimer.unref();
  }

  private load(): void {
    try {
      // Upgrade existing permission/sub-agent indexes without rescanning every multi-GB
      // transcript. Backfill image times when a session with cached images is actually opened.
      const source = this.indexFile === INDEX_FILE_PATH && !fs.existsSync(this.indexFile)
        ? path.join(path.dirname(this.indexFile), "event-index-v3.json") : this.indexFile;
      if (!fs.existsSync(source)) return;
      const raw = JSON.parse(fs.readFileSync(source, "utf8")) as {
        version?: number;
        sessions?: Record<string, SessionEventIndex>;
      };
      if (!raw.version || ![3, 4, 5, 6].includes(raw.version) || !raw.sessions) return;
      for (const [id, idx] of Object.entries(raw.sessions)) {
        if (idx && typeof idx.fileId === "string" && Array.isArray(idx.metaLines) && Array.isArray(idx.pendingPermissions)) {
          // Older indexes kept prompts whose runtime had since shut down; rescan just those sessions.
          if (raw.version < 5 && idx.pendingPermissions.length) continue;
          // Before v6, a failed task could stay active forever. Only rebuild affected logs.
          if (raw.version < 6 && idx.subAgentsStarted > idx.subAgentsCompleted) continue;
          this.indexes.set(id, idx);
        }
      }
    } catch {
      // Corrupt cache is rebuilt in the background
    }
  }

  private save(): void {
    if (!this.persist) return;
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
      const tmp = `${this.indexFile}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: 6, sessions: Object.fromEntries(this.indexes) }),
        "utf8"
      );
      fs.renameSync(tmp, this.indexFile);
    } catch {
      // Cache persistence is best-effort
    }
  }
}
