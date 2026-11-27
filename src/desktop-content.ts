import path from "node:path";
import type { ArtifactItem, CanvasItem, SharedContentItem } from "./types.js";

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function safeWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Not a web URL. */ }
  return undefined;
}

export function chatUpdate(result: unknown): Record<string, unknown> | null {
  const content = object(result).content;
  if (typeof content !== "string" || !content.includes('"chat_update"')) return null;
  try {
    const parsed = object(JSON.parse(content));
    return parsed.kind === "chat_update" && typeof parsed.message === "string" ? parsed : null;
  } catch { return null; }
}

export function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

type AddFile = (fullPath: string) => ArtifactItem | null;
interface ContentContext {
  sessionId: string;
  filesDir: string;
  cwd?: string;
  addFile: AddFile;
}

function scopedPath(scope: unknown, filePath: unknown, context: ContentContext): string | null {
  if (typeof filePath !== "string" || !filePath || path.isAbsolute(filePath)) return null;
  const root = scope === "workspace" || scope === "session" ? context.filesDir : scope === "repo" ? context.cwd : undefined;
  if (!root) return null;
  const candidate = path.resolve(root, filePath);
  return pathInside(root, candidate) ? candidate : null;
}

function publishedFile(value: unknown, context: ContentContext): ArtifactItem | null {
  const file = object(value);
  const reference = object(file.reference);
  // Published cross-session attachments are captured into the receiving session's Library.
  // Never fall back to their original source session or an arbitrary absolute path.
  if (reference.sessionId && reference.sessionId !== context.sessionId) return null;
  const candidate = scopedPath(reference.scope, reference.path, context);
  if (candidate) return context.addFile(candidate);
  if (typeof file.absolutePath === "string" && pathInside(context.filesDir, file.absolutePath)) {
    return context.addFile(file.absolutePath);
  }
  return null;
}

export function sharedContent(value: unknown, id: string, context: ContentContext): SharedContentItem {
  const raw = object(value);
  const files: ArtifactItem[] = [];
  for (const key of ["file", "before", "after", "screenshot", "thumbnail"]) {
    const value = raw[key];
    if (!value) continue;
    const item = publishedFile(object(value).file || value, context);
    if (item && !files.some((f) => f.id === item.id)) files.push(item);
  }
  const url = safeWebUrl(raw.url);
  const kind = typeof raw.kind === "string" ? raw.kind : "attachment";
  return {
    id, kind,
    title: String(raw.title || raw.fileName || kind),
    description: typeof raw.description === "string" ? raw.description : undefined,
    files, url,
    unavailableReason: files.length || url ? undefined : "This attachment is not available on this host.",
  };
}

export function canvasContent(value: unknown, context: ContentContext): CanvasItem | null {
  const raw = object(value);
  if (typeof raw.instanceId !== "string" || typeof raw.canvasId !== "string") return null;
  const input = object(raw.input);
  const files: ArtifactItem[] = [];
  const candidate = scopedPath(input.scope, input.path, context);
  if (candidate) {
    const file = context.addFile(candidate);
    if (file) files.push(file);
  }
  const url = safeWebUrl(raw.url || input.url);
  const text = typeof input.text === "string" ? input.text.slice(0, 100_000)
    : typeof input.content === "string" ? input.content.slice(0, 100_000) : undefined;
  return {
    id: `canvas:${raw.instanceId}`, instanceId: raw.instanceId, canvasId: raw.canvasId,
    kind: "canvas", title: String(raw.title || input.title || raw.canvasId),
    files, url, text,
    unavailableReason: files.length || url || text ? undefined
      : raw.canvasId === "editor" ? "The canvas file is missing or not available on this host."
      : "This interactive canvas runs in Desktop. Its controls cannot be mirrored here; related files and tool output remain available in the Stream.",
  };
}
