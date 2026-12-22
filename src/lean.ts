import * as fs from "node:fs";
import * as path from "node:path";
import { shedHome, type Project } from "./paths.ts";
import { isDir, isFile, listDir, readJson, readText, shellQuote, writeFile, writeJson, type Json } from "./util.ts";

export type Scope = "global" | "project";

/** Harness-neutral. `env` lists variable names only: values are read from your shell at launch. */
export interface McpDef {
  command?: string;
  args?: string[];
  url?: string;
  env?: string[];
}

/** How much of a model a tool needs. Lower rungs are for what the ones above cannot do. */
export const RUNGS = ["code", "decision", "llm"] as const;
export type Rung = (typeof RUNGS)[number];

export const LANGUAGES = {
  node: { extension: "mjs", shebang: "#!/usr/bin/env node" },
  python: { extension: "py", shebang: "#!/usr/bin/env python3" },
  bash: { extension: "sh", shebang: "#!/usr/bin/env bash" },
} as const;
export type Language = keyof typeof LANGUAGES;

export interface ToolDef {
  description: string;
  /** What follows the command, such as `<pr-number> [--json]`. */
  usage: string;
  language: Language;
  rung: Rung;
  /** Names of environment variables it needs. */
  env?: string[];
}

/** The harness you build up by accepting suggestions. Shared by every CLI shed launches. */
export interface Lean {
  instructions: { name: string; scope: Scope; file: string; text: string }[];
  skills: { name: string; scope: Scope; dir: string }[];
  mcp: { name: string; scope: Scope; def: McpDef }[];
  tools: { name: string; scope: Scope; dir: string; entry: string; def: ToolDef }[];
  /** Items left where they are instead of copied: commands, agents, plugins, hooks and your own MCP servers. */
  keep: { id: string; scope: Scope }[];
}

export const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function leanDir(scope: Scope, project: Project): string {
  return scope === "global" ? path.join(shedHome(), "global") : path.join(project.dir, "harness");
}

export const emptyLean = (): Lean => ({ instructions: [], skills: [], mcp: [], tools: [], keep: [] });

/** Project entries win over global ones with the same name. */
export function loadLean(project: Project): Lean {
  const lean = emptyLean();
  const add = <T extends { name: string }>(list: T[], entry: T) => {
    const at = list.findIndex((other) => other.name === entry.name);
    if (at < 0) list.push(entry);
    else list[at] = entry;
  };
  for (const scope of ["global", "project"] as const) {
    const dir = leanDir(scope, project);
    for (const entry of listDir(path.join(dir, "instructions"))) {
      const file = path.join(dir, "instructions", entry.name);
      const text = readText(file)?.trim();
      if (entry.name.endsWith(".md") && text) add(lean.instructions, { name: entry.name.slice(0, -3), scope, file, text });
    }
    for (const entry of listDir(path.join(dir, "skills"))) {
      const skill = path.join(dir, "skills", entry.name);
      if (isDir(skill)) add(lean.skills, { name: entry.name, scope, dir: skill });
    }
    for (const { name } of listDir(path.join(dir, "tools"))) {
      const at = path.join(dir, "tools", name);
      const def = readJson<ToolDef | null>(path.join(at, "tool.json"), null);
      const entry = def && path.join(at, toolEntry(name, def.language));
      if (entry && isFile(entry)) add(lean.tools, { name, scope, dir: at, entry, def });
    }
    for (const [name, def] of Object.entries(readJson<Record<string, McpDef>>(path.join(dir, "mcp.json"), {}))) {
      add(lean.mcp, { name, scope, def });
    }
    for (const id of readJson<string[]>(path.join(dir, "keep.json"), [])) lean.keep.push({ id, scope });
  }
  return lean;
}

export const toolEntry = (name: string, language: Language) => `${name}.${LANGUAGES[language].extension}`;

/** Every CLI can run a command, so naming the tools here is all it takes to add them to any of the four. */
function toolText(tools: Lean["tools"]): string[] {
  if (!tools.length) return [];
  const lines = tools.map(({ entry, def }) => {
    const env = def.env?.length ? ` Needs ${def.env.join(", ")} in the environment.` : "";
    return `- \`${[shellQuote(entry), def.usage].filter(Boolean).join(" ")}\`: ${def.description}${env}`;
  });
  return [`## Local tools\n\nRun these instead of working through the same steps by hand.\n\n${lines.join("\n")}`];
}

export const leanText = (lean: Lean) => [...lean.instructions.map((entry) => entry.text), ...toolText(lean.tools)].join("\n\n");

/** Everything copied into the lean harness, by the id `shed rm` takes. */
export function leanEntries(lean: Lean): { id: string; scope: Scope; description: string; text?: string; path?: string }[] {
  const accepted = "accepted in shed";
  return [
    ...lean.instructions.map(({ name, scope, file, text }) => ({ id: `instructions:${name}`, scope, description: accepted, text, path: file })),
    ...lean.skills.map(({ name, scope, dir }) => ({ id: `skill:${name}`, scope, description: accepted, text: readText(path.join(dir, "SKILL.md")), path: dir })),
    ...lean.tools.map(({ name, scope, def, dir, entry }) => ({ id: `tool:${name}`, scope, description: def.description, text: readText(entry), path: dir })),
    ...lean.mcp.map(({ name, scope, def }) => ({ id: `mcp:${name}`, scope, description: accepted, text: JSON.stringify(def) })),
  ];
}

export function slug(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "note";
}

export function addInstruction(dir: string, title: string, text: string): string {
  const base = slug(title);
  let name = base;
  for (let i = 2; fs.existsSync(path.join(dir, "instructions", `${name}.md`)); i++) {
    if (readText(path.join(dir, "instructions", `${name}.md`))?.trim() === text.trim()) return name;
    name = `${base}-${i}`;
  }
  writeFile(path.join(dir, "instructions", `${name}.md`), `${text.trim()}\n`);
  return name;
}

function newFolder(dir: string, kind: "skill" | "tool", name: string): string {
  const target = path.join(dir, `${kind}s`, name);
  if (fs.existsSync(target)) throw new Error(`A ${kind} named "${name}" is already in the lean harness. Remove it first: shed rm ${kind}:${name}`);
  return target;
}

/** Whether a file in a skill's folder comes along when the skill is copied. */
export const isCopied = (file: string) => !/(^|[\\/])(\.git|node_modules)([\\/]|$)/.test(file);

export function addSkill(dir: string, name: string, from: string): void {
  const target = newFolder(dir, "skill", name);
  fs.cpSync(from, target, { recursive: true, dereference: true, filter: (file) => isCopied(path.relative(from, file)) });
}

export function addTool(dir: string, name: string, def: ToolDef, from: string): void {
  const target = newFolder(dir, "tool", name);
  fs.cpSync(from, target, { recursive: true });
  fs.chmodSync(path.join(target, toolEntry(name, def.language)), 0o755);
  writeJson(path.join(target, "tool.json"), def);
}

export function addMcp(dir: string, name: string, def: McpDef): void {
  const file = path.join(dir, "mcp.json");
  writeJson(file, { ...readJson<Json>(file, {}), [name]: def });
}

export function addKeep(dir: string, id: string): void {
  const file = path.join(dir, "keep.json");
  writeJson(file, [...new Set([...readJson<string[]>(file, []), id])]);
}

/** `ref` is `instructions:x`, `skill:x`, `tool:x`, `mcp:x`, or the id of a kept item. */
export function removeLean(project: Project, ref: string): Scope | undefined {
  const lean = loadLean(project);
  const kept = lean.keep.find((entry) => entry.id === ref);
  if (kept) {
    const file = path.join(leanDir(kept.scope, project), "keep.json");
    writeJson(file, readJson<string[]>(file, []).filter((id) => id !== ref));
    return kept.scope;
  }
  const found = leanEntries(lean).find((entry) => entry.id === ref);
  if (found?.path) fs.rmSync(found.path, { recursive: true });
  else if (found) {
    const file = path.join(leanDir(found.scope, project), "mcp.json");
    const { [ref.slice("mcp:".length)]: _removed, ...rest } = readJson<Json>(file, {});
    writeJson(file, rest);
  }
  return found?.scope;
}
