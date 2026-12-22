import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, home, readJson, realpath } from "./util.ts";

export const shedHome = () => process.env.SHED_HOME || path.join(home(), ".shed");

/** It holds quotes from your conversations. */
export function makeShedHome(): void {
  fs.mkdirSync(shedHome(), { recursive: true, mode: 0o700 });
  fs.chmodSync(shedHome(), 0o700); // It may exist already.
}

export const version = (): string => readJson(path.join(import.meta.dirname, "../package.json"), {}).version;

export interface Project {
  /** Folder name, for people. */
  name: string;
  key: string;
  /** Top of the checkout containing cwd, or cwd itself outside git. */
  root: string;
  /** shed's own state for this project. Nothing is written into the repository. */
  dir: string;
}

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Of a linked worktree. A submodule keeps its git folder elsewhere too, and is a checkout of its own. */
const bareCloneOf = (dir: string, common: string | undefined) =>
  common && git(dir, "--path-format=absolute", "--git-dir") !== common ? realpath(common) : undefined;

const checkouts = new Map<string, { root: string; identity: string }>();

/** Remembered, because one launch asks several times and each answer takes two git processes. */
function checkoutOf(dir: string): { root: string; identity: string } {
  const known = checkouts.get(dir);
  if (known) return known;
  const root = realpath(git(dir, "--show-toplevel") || dir);
  const common = git(dir, "--path-format=absolute", "--git-common-dir");
  const found = { root, identity: common && path.basename(common) === ".git" ? path.dirname(common) : bareCloneOf(dir, common) ?? root };
  checkouts.set(dir, found);
  return found;
}

/** Linked worktrees share a key, their main checkout's or their bare clone's, so an accepted skill follows you between them. */
export function projectFor(cwd: string): Project {
  const { root, identity } = checkoutOf(realpath(cwd));
  const name = path.basename(identity).replace(/[^\w.-]/g, "-") || "root";
  const key = `${name}-${hash(identity)}`;
  return { name, key, root, dir: path.join(shedHome(), "projects", key) };
}
