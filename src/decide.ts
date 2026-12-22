import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Interface } from "node:readline/promises";
import { itemText } from "./inventory.ts";
import { isCopied, type Rung } from "./lean.ts";
import type { Project } from "./paths.ts";
import { accept, filesDir, mainFile, pendingSuggestions, reject, saveSuggestion, type Suggestion } from "./suggestions.ts";
import { listDir, plural, readText, tildify } from "./util.ts";

/**
 * Suggestions can quote third-party text, so it must not be able to drive the terminal, or to say something to
 * the agent that you cannot see. An emoji may keep the selector that gives it its colour.
 */
export const printable = (text: string) => text.replace(/\r\n/g, "\n")
  .replace(/(?!(?<=\p{Extended_Pictographic})\ufe0f)[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "�");

const bold = (text: string) => (process.stdout.isTTY ? `\x1b[1m${text}\x1b[0m` : text);
const dim = (text: string) => (process.stdout.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const indent = (text: string) => text.split("\n").map((line) => `  │ ${line}`).join("\n");

function allFiles(dir: string, prefix = ""): string[] {
  return listDir(dir).flatMap((entry) => (entry.isDirectory() ? allFiles(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [prefix + entry.name]));
}

function alsoInstalls(dir: string, main: string): string[] {
  const others = allFiles(dir).filter((file) => file !== main && isCopied(file));
  return others.length ? ["", `  Also installs ${plural(others.length, "file")} (read them in ${printable(tildify(dir))}):`, ...others.map((file) => `    ${printable(file)}`)] : [];
}

const RUNG_LABEL: Record<Rung, string> = { code: "plain code", decision: "asks a decision model", llm: "makes one LLM call" };

export function headline({ payload }: Suggestion): string {
  if (payload.type === "restore") return `Restore your ${payload.item.kind}: ${payload.item.kind === "hook" ? "all hooks" : payload.item.name}`;
  if (payload.type === "instructions") return "Add instructions";
  if (payload.type === "mcp") return `Add MCP server: ${payload.name}`;
  if (payload.type === "tool") return `Add tool: ${payload.name}, ${RUNG_LABEL[payload.def.rung]}`;
  return payload.origin ? `Install published skill: ${payload.origin}` : `Add new skill: ${payload.name}`;
}

export function render(project: Project, suggestion: Suggestion): string {
  const { payload } = suggestion;
  const out = [
    `${bold(printable(suggestion.title))}  ${dim(`${suggestion.id} · ${suggestion.status}`)}`,
    `${printable(headline(suggestion))} · ${suggestion.scope === "global" ? "every project" : "this project"}`,
    "",
    printable(suggestion.rationale),
    "",
    ...suggestion.evidence.map(({ turn, quote, session }) => dim(`  ${session ? `${printable(session)}, ` : ""}turn ${turn}: ${printable(quote)}`)),
    "",
  ];
  if (payload.type === "instructions") out.push(indent(printable(payload.text)));
  else if (payload.type === "restore") {
    const { kind, source } = payload.item;
    const body = itemText({ kind, source, content: payload.text ?? payload.definition });
    const from = printable(tildify(source));
    out.push(dim(`  from ${from}`));
    if (body) out.push(indent(printable(body.trim())));
    else out.push(`  shed cannot show what this ${kind === "mcp" ? "server" : kind} runs. Read it in ${from} first.`);
    if (kind === "skill") out.push(...alsoInstalls(source, "SKILL.md"));
  } else if (payload.type === "mcp") {
    out.push(indent(printable(payload.def.url ?? [payload.def.command, ...(payload.def.args ?? [])].join(" "))));
    if (payload.def.env?.length) out.push(dim(`  reads from your shell: ${payload.def.env.join(", ")}`));
  } else {
    const dir = filesDir(project, suggestion.id);
    const main = mainFile(payload);
    if (payload.why) out.push(`Why this needs more than plain code: ${printable(payload.why)}`, "");
    if (payload.type === "tool") {
      out.push(`  ${printable([main, payload.def.usage].filter(Boolean).join(" "))}`, `  ${printable(payload.def.description)}`);
      if (payload.def.env?.length) out.push(dim(`  reads from your shell: ${payload.def.env.join(", ")}`));
      out.push("  The reviewer could not run this. At most, its syntax was checked.", "");
    }
    out.push(indent(printable((readText(path.join(dir, main)) ?? "").trim())));
    out.push(...alsoInstalls(dir, main));
  }
  return out.join("\n");
}

function edit(project: Project, suggestion: Suggestion): Suggestion {
  const { payload } = suggestion;
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  // Through a shell, because EDITOR often carries flags ("code --wait").
  const open = (file: string) => spawnSync("sh", ["-c", `${editor} "$1"`, "sh", file], { stdio: "inherit" });
  if (payload.type === "skill" || payload.type === "tool") {
    open(path.join(filesDir(project, suggestion.id), mainFile(payload)));
    return suggestion;
  }
  if (payload.type === "mcp" || (payload.type === "restore" && payload.text === undefined)) {
    console.log("There is nothing to edit here.");
    return suggestion;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shed-"));
  try {
    const file = path.join(dir, "instructions.md");
    fs.writeFileSync(file, `${payload.text}\n`);
    open(file);
    const text = readText(file)?.trim();
    if (!text) return suggestion;
    const next = { ...suggestion, payload: { ...payload, text } };
    saveSuggestion(project, next);
    return next;
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

export async function decide(project: Project, rl: Interface): Promise<void> {
  const pending = pendingSuggestions(project);
  if (!pending.length) return console.log("Nothing to decide.");
  for (const [index, entry] of pending.entries()) {
    let suggestion = entry;
    console.log(`\n${dim(`${index + 1} of ${pending.length}`)}\n${render(project, suggestion)}\n`);
    for (;;) {
      const other = suggestion.scope === "global" ? "[p] accept for this project only" : "[g] accept for every project";
      const answer = (await rl.question(`[a] accept  ${other}  [e] edit  [r] reject  [s] skip  [q] quit > `)).trim().toLowerCase();
      if (answer === "q") return;
      if (answer === "s" || answer === "") break;
      if (answer === "r") {
        reject(project, suggestion, (await rl.question("Why? (optional, later reviews will see it) > ")).trim() || undefined);
        break;
      }
      if (answer === "e") {
        suggestion = edit(project, suggestion);
        console.log(`\n${render(project, suggestion)}\n`);
        continue;
      }
      if (answer === "a" || answer === "g" || answer === "p") {
        try {
          const ref = accept(project, suggestion, answer === "a" ? suggestion.scope : answer === "g" ? "global" : "project");
          console.log(`Added ${printable(ref)}. It loads from your next session.`);
          break;
        } catch (error) {
          console.log(printable((error as Error).message));
        }
      }
    }
  }
}
