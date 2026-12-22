import * as path from "node:path";
import { firstFile, instructionItems, markdownItems, mcpItems, skillItems, type Draft, type Locations } from "../inventory.ts";
import { blockText, jsonl, sessionId, TranscriptBuilder, type Transcript } from "../transcript.ts";
import { ancestors, home, isFile, isObject, listDir, readJson, sameDir, writeJson, type Json } from "../util.ts";
import { firstLine, recentFiles, writeInstructions } from "./files.ts";
import { keptItems, strippedItems, type Adapter, type Context, type Plan } from "./types.ts";

const agentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(home(), ".pi", "agent");

const beside = (file: string) => path.join(import.meta.dirname, file);

/** Tool names replace everything outside [A-Za-z0-9_] in a server's name. */
const toolPrefix = (server: string) => `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__*`;

function base(ctx: Context): Plan {
  const args: string[] = [];
  const env: Plan["env"] = {};
  const notes: string[] = [];

  if (ctx.strip.has("instructions")) args.push("--no-context-files");
  if (ctx.strip.has("skills")) args.push("--no-skills");
  for (const skill of ctx.lean.skills) args.push("--skill", skill.dir);

  if (ctx.strip.has("commands")) {
    args.push("--no-prompt-templates");
    for (const item of keptItems(ctx, "command")) args.push("--prompt-template", item.source);
  }
  if (ctx.strip.has("plugins")) {
    args.push("--no-extensions", "--extension", "builtin:mcp");
    for (const item of keptItems(ctx, "plugin")) {
      if (path.isAbsolute(item.source) && !item.source.endsWith("settings.json")) args.push("--extension", item.source);
      else notes.push(`${item.name} is a Pi package and cannot be kept while other extensions are stripped.`);
    }
  }
  const servers = strippedItems(ctx, "mcp");
  if (servers.length && !keptItems(ctx, "mcp").length && !ctx.lean.mcp.length) args.push("--no-mcp");
  else if (servers.length) args.push("--exclude-tools", servers.map((item) => toolPrefix(item.name)).join(","));

  if (ctx.lean.mcp.length) {
    const file = path.join(ctx.workDir, "mcp.json");
    writeJson(file, ctx.lean.mcp);
    env.SHED_PI_MCP = file;
    args.push("--extension", beside("./pi-mcp-extension.ts"));
  }
  if (ctx.eventsFile) {
    env.SHED_ENDED = ctx.eventsFile;
    args.push("--extension", beside("./pi-ended-extension.ts"));
  }
  const instructions = writeInstructions(ctx);
  if (instructions) args.push("--append-system-prompt", instructions);
  return { args, env, notes };
}

function scan(at: Locations): Draft[] {
  const inProject = ancestors(at.cwd, at.root);
  const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
  const items: Draft[] = [agentDir(), ...ancestors(at.cwd).reverse()]
    .flatMap((dir) => firstFile(dir, names))
    .flatMap((file) => instructionItems(file));
  const bases = [path.join(agentDir(), "skills"), path.join(home(), ".agents/skills"), path.join(at.cwd, ".pi/skills"), ...inProject.map((dir) => path.join(dir, ".agents/skills"))];
  items.push(...bases.flatMap((base) => skillItems(base)));

  for (const dir of [agentDir(), path.join(at.cwd, ".pi")]) {
    items.push(...markdownItems("command", path.join(dir, "prompts")));
    for (const entry of listDir(path.join(dir, "extensions"))) {
      const file = path.join(dir, "extensions", entry.name);
      const loads = /\.[cm]?[jt]s$/.test(entry.name) || ["index.ts", "index.js", "package.json"].some((name) => isFile(path.join(file, name)));
      if (loads && entry.name !== "node_modules") items.push({ kind: "plugin", name: entry.name, source: file, description: "" });
    }
    const settings = path.join(dir, "settings.json");
    for (const entry of readJson(settings, {}).packages ?? []) {
      items.push({ kind: "plugin", name: isObject(entry) ? entry.source : entry, source: settings, description: "pi package" });
    }
    const mcp = path.join(dir, "mcp.json");
    items.push(...mcpItems(readJson(mcp, {}).mcpServers, mcp));
  }
  return items;
}

function parse(file: string, id: string): Transcript {
  const out = new TranscriptBuilder();
  const rows = jsonl(file);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // Sessions are trees. The branch ending at the newest entry is the one on screen.
  const branch: Json[] = [];
  const seen = new Set<Json>();
  for (let row = rows.at(-1); row && !seen.has(row); row = byId.get(row.parentId)) {
    seen.add(row);
    branch.unshift(row);
  }
  for (const row of branch) {
    if (row.type !== "message" || !isObject(row.message)) continue;
    const { role, content, toolCallId, isError } = row.message;
    out.touch(row.timestamp);
    if (role === "user") out.say("user", blockText(content));
    else if (role === "toolResult") out.result(toolCallId, content, isError === true);
    else if (role === "assistant") {
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === "text") out.say("assistant", block.text);
        else if (block.type === "toolCall") out.call(block.id, block.name, block.arguments);
      }
    }
  }
  const parent = rows[0]?.parentSession ? sessionId(rows[0].parentSession) : undefined;
  return out.done(id, { cwd: rows[0]?.cwd, ...(parent && { parent }) });
}

export const pi: Adapter = {
  passthrough: new Set(["auth", "config", "install", "list", "mcp", "remove", "uninstall", "update"]),
  pluginsSupplyModel: true,

  prepare(ctx, userArgs) {
    const { args, env, notes } = base(ctx);
    return { args: [...args, ...userArgs], env, notes };
  },

  review(ctx, { prompt, contextFile, tools, model }) {
    const { args, env } = base(ctx);
    return {
      args: [
        ...args,
        // Registered natively, so the reviewer works the same with or without Pi's MCP support.
        "--extension", beside("../reviewer/pi-extension.ts"),
        "--tools", tools.map((name) => `shed_${name}`).join(","),
        "--no-approve", // Skips the project's own extensions, which are code.
        "--no-session", "--print",
        ...(model ? ["--model", model] : []),
        prompt,
      ],
      env: { ...env, SHED_REVIEW: contextFile },
    };
  },

  scan,

  sessions(at, since, anywhere) {
    const dir = process.env.PI_CODING_AGENT_SESSION_DIR || readJson(path.join(agentDir(), "settings.json"), {}).sessionDir || path.join(agentDir(), "sessions");
    return recentFiles(dir, since, 1).filter((ref) => anywhere || sameDir(firstLine(ref.file!)?.cwd, at.cwd));
  },

  transcript: (ref) => parse(ref.file!, ref.id),
};
