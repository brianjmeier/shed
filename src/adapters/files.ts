import * as fs from "node:fs";
import * as path from "node:path";
import { leanText } from "../lean.ts";
import { sessionId } from "../transcript.ts";
import { listDir, writeFile } from "../util.ts";
import type { Context, SessionRef } from "./types.ts";

/** The accepted instructions as a file, for CLIs that take a path. */
export function writeInstructions(ctx: Context): string | undefined {
  const text = leanText(ctx.lean);
  if (!text) return undefined;
  const file = path.join(ctx.workDir, "instructions.md");
  writeFile(file, `${text}\n`);
  return file;
}

export function link(target: string, at: string): void {
  if (fs.lstatSync(at, { throwIfNoEntry: false })) return;
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at);
}

/**
 * Make the links under `dir` match `wanted` (relative path → target). Links that are already right are left
 * alone because another session may be using them, and real files are never touched.
 */
export function syncLinks(dir: string, wanted: Map<string, string>): void {
  const prune = (at: string) => {
    for (const entry of listDir(at)) {
      const file = path.join(at, entry.name);
      if (entry.isSymbolicLink()) {
        if (wanted.get(path.relative(dir, file)) !== fs.readlinkSync(file)) fs.rmSync(file);
      } else if (entry.isDirectory()) prune(file);
    }
  };
  prune(dir);
  for (const [name, target] of wanted) link(target, path.join(dir, name));
}

/** Session files under `dir` written since `since`, newest first. */
export function recentFiles(dir: string, since: number, depth: number): SessionRef[] {
  return listDir(dir)
    .flatMap((entry): SessionRef[] => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return depth > 0 ? recentFiles(file, since, depth - 1) : [];
      if (!entry.name.endsWith(".jsonl")) return [];
      const updated = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return updated >= since ? [{ id: sessionId(file), file, updated }] : [];
    })
    .sort((a, b) => b.updated - a.updated);
}

const CHUNK = 1 << 16;
const MAX_FIRST_LINE = 1 << 20;

/** First line only: these files grow large and are polled. */
export function firstLine(file: string): any {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, "r");
    const chunks: Buffer[] = [];
    for (let size = 0; size < MAX_FIRST_LINE; size += CHUNK) {
      const chunk = Buffer.alloc(CHUNK);
      const read = chunk.subarray(0, fs.readSync(handle, chunk));
      const end = read.indexOf(10);
      chunks.push(end < 0 ? read : read.subarray(0, end));
      if (end >= 0 || read.length < CHUNK) break;
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}
