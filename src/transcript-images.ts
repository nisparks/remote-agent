import crypto from "node:crypto";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

// Desktop writes the asset ID before the base64 body and the event timestamp after it.
// Read the envelope, not the image, even for an event spanning many read chunks.
export async function readImageRecord(handle: FileHandle, start: number, end: number) {
  const head = Buffer.alloc(Math.min(1024, end - start));
  const { bytesRead } = await handle.read(head, 0, head.length, start);
  const marker = ',"data":"';
  const pos = head.subarray(0, bytesRead).indexOf(marker);
  if (pos < 0) return;
  const prefix = head.toString("utf8", 0, pos);
  try {
    const meta = JSON.parse(prefix + "}}").data;
    if (meta?.type !== "image" || !/^sha256:[a-f0-9]{64}$/.test(meta.assetId) ||
        !Number.isSafeInteger(meta.byteLength) || meta.byteLength < 0) return;
    const tailStart = start + pos + marker.length + 4 * Math.ceil(meta.byteLength / 3);
    if (end <= tailStart || end - tailStart > 64 * 1024) return;
    const tail = Buffer.alloc(end - tailStart);
    if ((await handle.read(tail, 0, tail.length, tailStart)).bytesRead !== tail.length || tail[0] !== 34) return;
    const time = JSON.parse(prefix + marker + tail.toString("utf8")).timestamp;
    if (typeof time !== "string" || !Number.isFinite(Date.parse(time))) return;
    return { digest: String(meta.assetId).slice(7), timestamp: new Date(time).toISOString() };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export interface CachedImageFile { digest: string; size: number; mtimeMs: number }
export const transcriptImageName = /^[a-f0-9]{64}\.(?:png|jpe?g|gif|webp|bmp)$/i;

// Filenames identify materializations, not contents. Join on the hash of the bytes;
// restorations can produce several differently named copies of the very same asset.
export async function indexImageFiles(dir: string, previous: Map<string, CachedImageFile>, signal: AbortSignal) {
  const files = new Map<string, CachedImageFile>();
  // Linked entries are not regular files, so resolving the folder once rejects every linked path.
  if (path.relative(dir, await fs.promises.realpath(dir)) !== "") return files;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    signal.throwIfAborted();
    if (!entry.isFile() || !transcriptImageName.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const { size, mtimeMs } = await fs.promises.stat(file);
      let info = previous.get(entry.name);
      if (!info || info.size !== size || info.mtimeMs !== mtimeMs) {
        const hash = crypto.createHash("sha256");
        for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
        info = { digest: hash.digest("hex"), size, mtimeMs };
      }
      files.set(entry.name, info);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY") throw error;
      console.warn("Could not read transcript image:", file, code);
    }
  }
  return files;
}
