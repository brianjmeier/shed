import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import { realpath } from "../util.ts";

const MAX_BYTES = 2_000_000;
/** Often committed by mistake, and never what a review is about. */
const PRIVATE = /(^|\/)\.env(?!\.(example|sample|template)$)[^/]*$/i;

/** `fsmonitor` names a program to run, and the repository's own config can set it. */
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15_000, maxBuffer: 1 << 27,
  });
}

/**
 * The repository as the reviewer may see it: files git tracks or would track. Ignored files are where secrets
 * live, and everything else on the machine is none of its business. The CLIs' own read tools cannot be held to
 * that, so the reviewer does not get them.
 */
function visibleFiles(root: string): Set<string> {
  try {
    return new Set(git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((file) => file && !PRIVATE.test(file)));
  } catch {
    throw new Error("This folder is not a git repository, so its files cannot be read. Work from the transcript.");
  }
}

export function readRepoFile(root: string, file: string): string {
  const base = realpath(root);
  const files = visibleFiles(base);
  const wanted = path.relative(base, path.resolve(base, file));
  // Checked again after following links: one inside the repository can point anywhere.
  const target = realpath(path.join(base, wanted));
  if (!files.has(wanted) || !files.has(path.relative(base, target))) throw new Error("No such file in the repository. Ignored and .env files are left out. Paths are relative to its top folder.");
  if (!statSync(target).isFile()) throw new Error("That is not a file.");
  if (statSync(target).size > MAX_BYTES) throw new Error("That file is too large to read here.");
  return readFileSync(target, "utf8");
}

export function searchRepo(root: string, pattern: string, glob?: string): string[] {
  const base = realpath(root);
  const files = visibleFiles(base);
  let out: string;
  try {
    out = git(base, "grep", "-znIE", "--untracked", "--exclude-standard", "--max-count=20", "-e", pattern, "--", glob ? `:(glob)${glob}` : ".");
  } catch (error) {
    const { status, stderr } = error as { status?: number; stderr?: string };
    if (status === 1) return [];
    throw new Error(`Could not search: ${String(stderr ?? "").trim() || "it took too long"}`);
  }
  return out.split("\n").flatMap((line) => {
    const [file, number, text] = line.split("\0");
    return file && files.has(file) ? [`${file}:${number}: ${(text ?? "").trim().slice(0, 300)}`] : [];
  });
}
