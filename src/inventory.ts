import * as path from "node:path";
import type { Category } from "./config.ts";
import { projectFor } from "./paths.ts";
import {
  frontmatter, hash, isDir, isFile, isObject, listDir, readText, realpath, resolveFrom, tildify, type Json,
} from "./util.ts";

export type Kind = "instructions" | "skill" | "command" | "agent" | "plugin" | "hook" | "mcp";

export const CATEGORY_OF: Record<Kind, Category> = {
  instructions: "instructions",
  skill: "skills",
  command: "commands",
  agent: "agents",
  plugin: "plugins",
  hook: "hooks",
  mcp: "mcps",
};

/** One piece of the user's real setup, as a given harness would load it. */
export interface Item {
  id: string;
  kind: Kind;
  name: string;
  /** File or directory it came from. */
  source: string;
  description: string;
  /** Instruction text, or an MCP definition with its secrets masked. */
  content?: string;
  /** Unmasked MCP definition. Passed to harnesses, never shown to a model. */
  raw?: Json;
}

/** An item before it has an id, as an adapter's scan finds it. */
export type Draft = Omit<Item, "id">;

export interface Locations {
  cwd: string;
  root: string;
}

export const locate = (cwd: string): Locations => ({ cwd: realpath(cwd), root: projectFor(cwd).root });

/** What the item says, for kinds that are text. */
export function itemText({ kind, source, content }: Pick<Item, "kind" | "source" | "content">): string | undefined {
  if (content !== undefined) return content;
  if (kind === "skill") return readText(path.join(source, "SKILL.md"));
  // A command or agent can also be an entry in a config file, which may hold more than its own text.
  return (kind === "command" || kind === "agent") && /\.(md|toml)$/.test(source) ? readText(source) : undefined;
}

/** Split at level 1-2 headings, so one good section can come back without the 300 lines around it. */
export function splitSections(text: string): { heading: string; text: string }[] {
  const sections: { heading: string; lines: string[] }[] = [{ heading: "", lines: [] }];
  let fence = "";
  for (const line of text.split("\n")) {
    const mark = /^\s*(```+|~~~+)/.exec(line)?.[1]?.slice(0, 3);
    if (mark && (!fence || fence === mark)) fence = fence ? "" : mark;
    const heading = !fence && !mark ? /^#{1,2}\s+(.+?)\s*#*$/.exec(line)?.[1] : undefined;
    if (heading) sections.push({ heading, lines: [line] });
    else sections.at(-1)!.lines.push(line);
  }
  return sections
    .map(({ heading, lines }) => ({ heading, text: lines.join("\n").trim() }))
    .filter(({ heading, text }) => (heading ? text.includes("\n") : text));
}

export function instructionItems(file: string, seen = new Set<string>(), depth = 0): Draft[] {
  const real = realpath(file);
  if (seen.has(real) || depth > 4) return [];
  const text = readText(file);
  if (!text?.trim()) return [];
  seen.add(real);
  const items: Draft[] = splitSections(text).map((section) => ({
    kind: "instructions",
    name: section.heading ? `${tildify(file)}#${section.heading}` : tildify(file),
    source: file,
    description: section.heading || path.basename(file),
    content: section.text,
  }));
  // `@path` imports are how CLAUDE.md files usually pull in AGENTS.md.
  for (const [, target] of text.matchAll(/^\s*(?:[-*]\s+)?@([~\w./-]+)\s*$/gm)) {
    items.push(...instructionItems(resolveFrom(path.dirname(file), target!), seen, depth + 1));
  }
  return items;
}

export function firstFile(dir: string, names: string[]): string[] {
  const found = names.map((name) => path.join(dir, name)).find((file) => readText(file)?.trim());
  return found ? [found] : [];
}

export function skillDirs(base: string, depth = 4): string[] {
  if (isFile(path.join(base, "SKILL.md"))) return [base];
  if (depth === 0) return [];
  return listDir(base)
    .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
    .map((entry) => path.join(base, entry.name))
    .filter(isDir)
    .flatMap((dir) => skillDirs(dir, depth - 1));
}

export function skillItems(base: string): Draft[] {
  return skillDirs(base).map((dir) => {
    const { data } = frontmatter(readText(path.join(dir, "SKILL.md")) ?? "");
    return { kind: "skill", name: path.basename(dir), source: dir, description: data.description ?? "" };
  });
}

export function markdownItems(kind: "command" | "agent", base: string, prefix = ""): Draft[] {
  return listDir(base).flatMap((entry) => {
    const file = path.join(base, entry.name);
    if (isDir(file)) return markdownItems(kind, file, `${prefix}${entry.name}:`);
    if (!/\.(md|toml)$/.test(entry.name)) return [];
    const { data, body } = frontmatter(readText(file) ?? "");
    const name = kind === "agent" && data.name ? data.name : prefix + entry.name.replace(/\.(md|toml)$/, "");
    return [{ kind, name, source: file, description: data.description ?? body.trim().split("\n")[0]?.slice(0, 160) ?? "" }];
  });
}

const MASK = "<redacted>";
/** Flags that take no value, or one that only says what to run. */
const PLAIN_FLAG = /^(-y|--yes|-q|--quiet|-i|--interactive|-t|--rm|-m|--module|--package|--from|--stdio)$/;

/**
 * Arguments have no field names to go by, and a password looks like any other word. So keep what identifies
 * the server, which is the flags and the first plain word, and mask the rest.
 */
function redactArgs(args: unknown[]): unknown[] {
  let named = false;
  return args.map((arg, i) => {
    // An address or a scoped package says what the server is. An address has its own masking.
    if (typeof arg !== "string") return redact(arg);
    if (/^(https?:\/\/|@[\w.-]+\/[\w.@-]+$)/.test(arg)) {
      named = true;
      return redact(arg);
    }
    if (/^--?[A-Za-z][\w-]*$/.test(arg)) return arg;
    if (/^--?[A-Za-z][\w-]*=/.test(arg)) return `${arg.slice(0, arg.indexOf("="))}=${MASK}`;
    const before = args[i - 1];
    if (named || (typeof before === "string" && before.startsWith("-") && !PLAIN_FLAG.test(before))) return MASK;
    named = true;
    return redact(arg);
  });
}

/** Some services put the token in the path. Words such as `mcp` and `v1` stay. */
const redactPath = (url: string) => url.replace(/^(\w+:\/\/[^/?#]*)(\/[^?#]*)/, (_all, host: string, rest: string) =>
  host + rest.split("/").map((part) => (part.length >= 16 || (part.length >= 6 && /\d/.test(part)) ? MASK : part)).join("/"));

/** Keep the shape of a server definition, but not its credentials. */
export function redact(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) {
    if (key === "args") return redactArgs(value);
    if (key === "command") return [redact(value[0]), ...redactArgs(value.slice(1))];
    return value.map((entry) => redact(entry));
  }
  if (isObject(value)) {
    const mask = /^(env|environment|headers|http_headers|oauth)$/i.test(key);
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, mask ? MASK : redact(inner, name)]));
  }
  if (typeof value !== "string") return value;
  if (/(key|token|secret|password|authorization|credentials?|cookie|pat)$/i.test(key)) return MASK;
  // A command line in one string.
  if (key === "command" && /\s-/.test(value)) return (redact(value.split(/\s+/), key) as string[]).join(" ");
  return redactPath(value)
    .replace(/(\/\/)[^/@\s]+@/g, "$1<redacted>@")
    .replace(/([?&][^=&\s]+=)[^&\s]+/g, "$1<redacted>")
    .replace(/((?:key|token|secret|password)[\w-]*=)\S+/gi, "$1<redacted>")
    .replace(/\b(?:sk|pk|gh[opsur]|github_pat|glpat|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{12,}/g, "<redacted>");
}

export function mcpItems(servers: unknown, source: string): Draft[] {
  if (!isObject(servers)) return [];
  return Object.entries(servers).filter(([, raw]) => isObject(raw)).map(([name, raw]) => {
    const safe = redact(raw) as Json;
    const command = [safe.command, ...(Array.isArray(safe.args) ? safe.args : [])].flat().filter(Boolean).join(" ");
    return { kind: "mcp", name, source, raw, description: command || safe.url || "", content: JSON.stringify(safe, null, 2) };
  });
}

export const hook = (source: string): Draft => ({
  kind: "hook", name: "all", source, description: "Lifecycle hooks (kept or stripped as one unit)",
});

/** The same file can be found twice: through a symlink, or because the project is the home folder. */
const placeOf = ({ kind, source, name, content }: Draft) =>
  [kind, realpath(source), content, kind === "skill" || kind === "instructions" ? "" : name].join("\0");

export function withIds(found: Draft[]): Item[] {
  const seen = new Set<string>();
  const drafts = found.filter((draft) => seen.size < seen.add(placeOf(draft)).size);
  const counts = new Map<string, number>();
  const idOf = (draft: Draft) => `${draft.kind}:${draft.name}`;
  for (const draft of drafts) counts.set(idOf(draft), (counts.get(idOf(draft)) ?? 0) + 1);
  // A name that appears twice is qualified by where it lives, so ids stay stable as other items come and go.
  return drafts.map((draft) => ({
    id: counts.get(idOf(draft))! > 1 ? `${idOf(draft)}@${hash(draft.source + (draft.content ?? ""), 6)}` : idOf(draft),
    ...draft,
  }));
}
