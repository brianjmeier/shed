import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type Json = Record<string, any>;

export const home = () => process.env.HOME || os.homedir();

export function hash(text: string, length = 8): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

export function shortId(): string {
  return randomBytes(3).toString("hex");
}

export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Missing file → fallback. Malformed file → throws, so we never overwrite something we failed to parse. */
export function readJson(file: string, fallback: Json): Json;
export function readJson<T>(file: string, fallback: T): T;
export function readJson(file: string, fallback: unknown): unknown {
  const text = readText(file);
  if (text === undefined || !text.trim()) return fallback;
  try {
    return JSON.parse(text); // Far faster than the tolerant parser, and almost always enough.
  } catch {
    // Comments or trailing commas, or really broken. The parser below tells which.
  }
  try {
    return parseJsonc(text);
  } catch (error) {
    throw new Error(`Could not parse ${tildify(file)}: ${(error as Error).message}`);
  }
}

/** Write-then-rename, so a concurrent reader never sees half a file. */
export function writeFile(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${shortId()}.tmp`;
  fs.writeFileSync(temp, text, mode === undefined ? undefined : { mode });
  fs.renameSync(temp, file);
}

export function writeJson(file: string, value: unknown, mode?: number): void {
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

export function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

export function isDir(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function realpath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

export function tildify(file: string): string {
  const root = home();
  return file === root || file.startsWith(root + path.sep) ? `~${file.slice(root.length)}` : file;
}

/** Where a config file in `dir` points when it names `target`. */
export const resolveFrom = (dir: string, target: string) => (target.startsWith("~/") ? path.join(home(), target.slice(2)) : path.resolve(dir, target));

export const sameDir = (a: unknown, b: string) => typeof a === "string" && realpath(a) === realpath(b);

/** `start` and each parent, nearest first, stopping at `stop` (inclusive) or the filesystem root. */
export function ancestors(start: string, stop?: string): string[] {
  const out: string[] = [];
  let dir = path.resolve(start);
  for (;;) {
    out.push(dir);
    const parent = path.dirname(dir);
    if (dir === stop || parent === dir) return out;
    dir = parent;
  }
}

/** JSON with comments and trailing commas, which OpenCode and Claude settings files both use. */
export function parseJsonc(text: string): any {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === '"') {
      const start = i++;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (char === "}" || char === "]") {
      out = out.replace(/,\s*$/, "") + char;
      i++;
    } else {
      out += char;
      i++;
    }
  }
  return JSON.parse(out);
}

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Objects merge, arrays concatenate, everything else is last-wins. */
export function deepMerge(base: any, over: any): any {
  if (Array.isArray(base) && Array.isArray(over)) return [...base, ...over];
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) out[key] = deepMerge(out[key], value);
  return out;
}

export function frontmatter(text: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text };
  const data: Record<string, string> = {};
  let key: string | undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (pair) {
      key = pair[1]!;
      const raw = pair[2]!.trim();
      data[key] = /^[>|][+-]?$/.test(raw) ? "" : raw.replace(/^(["'])(.*)\1$/, "$2");
    } else if (key && /^\s+\S/.test(line)) {
      data[key] = `${data[key]} ${line.trim()}`.trim();
    }
  }
  return { data, body: text.slice(match[0].length) };
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters]`;
}

export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
