import * as path from "node:path";
import type { Item } from "./inventory.ts";
import { addInstruction, addKeep, addMcp, addSkill, addTool, leanDir, toolEntry, type McpDef, type Scope, type ToolDef } from "./lean.ts";
import type { Project } from "./paths.ts";
import { safePath, type SkillFile } from "./registry.ts";
import { hash, isDir, listDir, readJson, tildify, writeFile, writeJson } from "./util.ts";

export type Payload =
  /** Bring back something that was stripped. `text` is a snapshot, for instructions only. `definition` is what a server runs, masked. */
  | { type: "restore"; item: Pick<Item, "id" | "kind" | "name" | "source">; text?: string; definition?: string }
  | { type: "instructions"; text: string }
  /** Files sit beside the suggestion, so what you read is exactly what gets installed. */
  | { type: "skill"; name: string; origin?: string; why?: string }
  /** A script that takes over a flow. `why` says why it needs a model, when it does. */
  | { type: "tool"; name: string; def: ToolDef; why?: string }
  | { type: "mcp"; name: string; def: McpDef };

export interface Suggestion {
  id: string;
  createdAt: string;
  status: "pending" | "accepted" | "rejected";
  sessionId: string;
  title: string;
  rationale: string;
  /** Turn numbers with the text they pointed at. `session` is set for one linked to the reviewed session. */
  evidence: { turn: number; quote: string; session?: string }[];
  scope: Scope;
  payload: Payload;
  /** Why you turned it down. Later reviews see this. */
  reason?: string;
}

const root = (project: Project) => path.join(project.dir, "suggestions");

export const filesDir = (project: Project, id: string) => path.join(root(project), id, "files");

/** The file to read or edit when judging a skill or a tool. */
export const mainFile = (payload: Extract<Payload, { type: "skill" | "tool" }>) =>
  payload.type === "tool" ? toolEntry(payload.name, payload.def.language) : "SKILL.md";

/** Identifies the thing being proposed, so a rejected idea is not raised again under a new title. */
export function subject(payload: Payload): string {
  if (payload.type === "restore") return payload.item.kind === "skill" ? `skill:${payload.item.name}` : `restore:${payload.item.id}`;
  if (payload.type === "instructions") return `instructions:${hash(payload.text.toLowerCase().replace(/\W+/g, " ").trim())}`;
  return `${payload.type}:${payload.name}`;
}

export function loadSuggestions(project: Project): Suggestion[] {
  return listDir(root(project))
    .flatMap((entry) => readJson<Suggestion | null>(path.join(root(project), entry.name, "suggestion.json"), null) ?? [])
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const pendingSuggestions = (project: Project) => loadSuggestions(project).filter((entry) => entry.status === "pending");

export function saveSuggestion(project: Project, suggestion: Suggestion, files: SkillFile[] = []): void {
  for (const file of files) {
    if (!safePath(file.path)) throw new Error(`Unsafe file path: ${file.path}`);
    writeFile(path.join(filesDir(project, suggestion.id), file.path), file.contents);
  }
  writeJson(path.join(root(project), suggestion.id, "suggestion.json"), suggestion);
}

export function findSuggestion(project: Project, id: string): Suggestion {
  if (!id) throw new Error("Give a suggestion id. See: shed suggestions");
  const matches = loadSuggestions(project).filter((entry) => entry.id.startsWith(id));
  if (matches.length !== 1) throw new Error(matches.length ? `"${id}" matches more than one suggestion.` : `No suggestion "${id}" in this project.`);
  return matches[0]!;
}

/** Copy a stripped item into the lean harness, or, for kinds that only one CLI understands, stop stripping it. */
export function restoreItem(project: Project, item: Pick<Item, "id" | "kind" | "name" | "source">, scope: Scope, text?: string): string {
  const dir = leanDir(scope, project);
  if (item.kind === "instructions") {
    if (!text) throw new Error("There is no instruction text to restore.");
    const heading = item.name.slice(tildify(item.source).length + 1);
    return `instructions:${addInstruction(dir, heading || path.basename(item.source, ".md"), text)}`;
  }
  if (item.kind === "skill") {
    if (!isDir(item.source)) throw new Error(`${item.source} no longer exists.`);
    addSkill(dir, item.name, item.source);
    return `skill:${item.name}`;
  }
  addKeep(dir, item.id);
  return item.id;
}

export function accept(project: Project, suggestion: Suggestion, scope: Scope = suggestion.scope): string {
  if (suggestion.status === "accepted") throw new Error("Already accepted.");
  const { payload } = suggestion;
  const dir = leanDir(scope, project);
  let ref = subject(payload);
  if (payload.type === "restore") ref = restoreItem(project, payload.item, scope, payload.text);
  else if (payload.type === "instructions") ref = `instructions:${addInstruction(dir, suggestion.title, payload.text)}`;
  else if (payload.type === "mcp") addMcp(dir, payload.name, payload.def);
  else if (payload.type === "tool") addTool(dir, payload.name, payload.def, filesDir(project, suggestion.id));
  else addSkill(dir, payload.name, filesDir(project, suggestion.id));
  saveSuggestion(project, { ...suggestion, status: "accepted", scope });
  return ref;
}

export function reject(project: Project, suggestion: Suggestion, reason?: string): void {
  if (suggestion.status === "accepted") throw new Error("Already accepted. Use `shed rm` to take it back out.");
  saveSuggestion(project, { ...suggestion, status: "rejected", ...(reason && { reason }) });
}
