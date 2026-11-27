import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { classifyFile } from "./session-store.js";

/** Single byte ranges cover browser media seeking without buffering the whole file. */
export function byteRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const first = Number(match[1]), last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

export function serveArtifact(req: IncomingMessage, res: ServerResponse, filePath: string, download: boolean): void {
  const stat = fs.statSync(filePath);
  const { mimeType, category } = classifyFile(filePath);
  const headers: Record<string, string | number> = {
    "Content-Type": mimeType,
    "Content-Length": stat.size,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    // Artifacts are untrusted, including SVG/HTML and files opened in a new tab.
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
  };
  if (download || category === "other" || [".step", ".stp", ".f3d", ".3mf"].includes(path.extname(filePath).toLowerCase())) {
    headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath)).replace(/'/g, "%27")}`;
  }
  let range: { start: number; end: number } | undefined;
  if (req.headers.range) {
    const parsed = byteRange(req.headers.range, stat.size);
    if (!parsed) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${stat.size}`, "Content-Length": 0 });
      res.end();
      return;
    }
    range = parsed;
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    headers["Content-Length"] = range.end - range.start + 1;
  }
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD") { res.end(); return; }
  pipeline(fs.createReadStream(filePath, range), res, (error) => {
    if (error && !req.destroyed) console.error("Artifact stream failed:", error.message);
  });
}
