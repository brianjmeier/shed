import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { hook, instructionItems, markdownItems, mcpItems, skillItems, type Draft, type Locations } from "../inventory.ts";
import type { McpDef } from "../lean.ts";
import { jsonl, TranscriptBuilder, type Transcript } from "../transcript.ts";
import { ancestors, deepMerge, home, isObject, listDir, parseJsonc, readJson, readText, shellQuote, writeJson, type Json } from "../util.ts";
import { recentFiles, writeInstructions } from "./files.ts";
import { strippedItems, keptItems, type Adapter, type Context, type Launch, type Plan } from "./types.ts";

const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(home(), ".claude");

function serverFor(def: McpDef): Json {
  if (def.url) return { type: "http", url: def.url };
  return { command: def.command, args: def.args ?? [], env: Object.fromEntries((def.env ?? []).map((name) => [name, `\${${name}}`])) };
}

function settingsFor(ctx: Context): Json {
  const settings: Json = {};
  const off: Record<string, "off"> = {};
  for (const item of [...strippedItems(ctx, "skill"), ...strippedItems(ctx, "command")]) off[item.name] = "off";
  // Skills synced from claude.ai answer to a prefixed name.
  for (const item of strippedItems(ctx, "skill")) if (item.source.includes("/skills/synced/")) off[`anthropic-skills:${item.name}`] = "off";
  if (Object.keys(off).length) settings.skillOverrides = off;
  if (ctx.strip.has("instructions")) {
    settings.autoMemoryEnabled = false;
    settings.claudeMdExcludes = ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/AGENTS.md", "**/.claude/rules/**"];
  }
  const plugins = strippedItems(ctx, "plugin");
  if (plugins.length) settings.enabledPlugins = Object.fromEntries(plugins.map((item) => [item.name, false]));
  const agents = strippedItems(ctx, "agent");
  if (agents.length) settings.permissions = { deny: agents.map((item) => `Agent(${item.name})`) };
  if (strippedItems(ctx, "hook").length) settings.disableAllHooks = true;
  else if (ctx.eventsFile) {
    // No Node here: Claude gives this hook a second or so before it exits.
    const command = `{ cat; echo; } >> ${shellQuote(ctx.eventsFile)}`;
    const report = [{ hooks: [{ type: "command", command, timeout: 5 }] }];
    settings.hooks = { SessionStart: report, SessionEnd: report };
  }
  return settings;
}

/** Claude reads one --settings value, so fold the user's own into ours. */
function takeSettings(args: string[]): { settings: Json; rest: string[] } {
  const rest = [...args];
  const at = rest.findIndex((arg) => arg === "--settings" || arg.startsWith("--settings="));
  if (at < 0 || (rest.includes("--") && rest.indexOf("--") < at)) return { settings: {}, rest };
  const inline = rest[at]!.startsWith("--settings=");
  const value = inline ? rest[at]!.slice("--settings=".length) : rest[at + 1] ?? "{}";
  rest.splice(at, inline ? 1 : 2);
  return { settings: parseJsonc(value.trim().startsWith("{") ? value : readText(value) ?? "{}"), rest };
}

const envFor = (ctx: Context): Launch["env"] =>
  ctx.strip.has("instructions") ? { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {};

function prepare(ctx: Context, userArgs: string[]): Plan {
  const { settings, rest } = takeSettings(userArgs);
  const args: string[] = [];
  const notes: string[] = [];

  const servers: Json = Object.fromEntries(ctx.lean.mcp.map(({ name, def }) => [name, serverFor(def)]));
  if (ctx.strip.has("mcps")) {
    for (const item of keptItems(ctx, "mcp")) servers[item.name] = item.raw;
    args.push("--strict-mcp-config");
  }
  if (Object.keys(servers).length || ctx.strip.has("mcps")) {
    const file = path.join(ctx.workDir, "mcp.json");
    writeJson(file, { mcpServers: servers }, 0o600);
    args.push("--mcp-config", file); // Takes several values, so another flag has to follow it.
  }

  if (ctx.lean.skills.length) {
    const plugin = path.join(ctx.workDir, "plugin");
    const skills = path.join(plugin, "skills");
    writeJson(path.join(plugin, ".claude-plugin", "plugin.json"), { name: "shed", description: "Skills accepted in shed", version: "1.0.0" });
    // An open session may be using this folder, so update it in place.
    for (const { name } of listDir(skills)) if (!ctx.lean.skills.some((skill) => skill.name === name)) fs.rmSync(path.join(skills, name), { recursive: true });
    // Copied, not linked: plugins treat symlinks that leave their folder differently from skill folders.
    for (const skill of ctx.lean.skills) fs.cpSync(skill.dir, path.join(skills, skill.name), { recursive: true, dereference: true });
    args.push("--plugin-dir", plugin);
  }

  const instructions = writeInstructions(ctx);
  if (instructions) args.push("--append-system-prompt-file", instructions);
  if (ctx.strip.has("skills") && keptItems(ctx, "plugin").length) {
    notes.push("Skills bundled in your enabled plugins still load. Strip plugins as well to remove them.");
  }
  args.push("--settings", JSON.stringify(deepMerge(settings, settingsFor(ctx))), ...rest);
  return { args, env: envFor(ctx), notes };
}

/** Skills below cwd load once the agent touches files beside them, so strip those too. */
function nestedSkillBases(root: string): string[] {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z", "--", ":(glob)**/.claude/skills/*/SKILL.md"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 1 << 24,
    });
    return [...new Set(out.split("\0").filter(Boolean).map((file) => path.dirname(path.dirname(path.join(root, file)))))];
  } catch {
    return [];
  }
}

function scan(at: Locations): Draft[] {
  const up = ancestors(at.cwd);
  const inProject = ancestors(at.cwd, at.root);
  const items: Draft[] = [...instructionItems(path.join(configDir(), "CLAUDE.md"))];
  const rules = (dir: string) =>
    listDir(dir).filter((e) => e.name.endsWith(".md")).flatMap((e) => instructionItems(path.join(dir, e.name)));
  items.push(...rules(path.join(configDir(), "rules")));
  const names = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
  // Claude falls back to AGENTS.md only when no CLAUDE.md exists at or above cwd.
  const own = up.flatMap((dir) => names.map((name) => path.join(dir, name))).filter((file) => readText(file)?.trim() && !file.startsWith(configDir() + path.sep));
  const used = own.length ? own : up.flatMap((dir) => ["AGENTS.md", ".claude/AGENTS.md"].map((name) => path.join(dir, name)));
  for (const file of used) items.push(...instructionItems(file));
  for (const dir of inProject) items.push(...rules(path.join(dir, ".claude/rules")));

  items.push(...skillItems(path.join(configDir(), "skills")));
  const bases = [...inProject.map((dir) => path.join(dir, ".claude/skills")), ...nestedSkillBases(at.root)];
  for (const base of bases) items.push(...skillItems(base));

  for (const kind of ["command", "agent"] as const) {
    items.push(...markdownItems(kind, path.join(configDir(), `${kind}s`)));
    for (const dir of inProject) items.push(...markdownItems(kind, path.join(dir, ".claude", `${kind}s`)));
  }

  const settings = [path.join(configDir(), "settings.json"), ...["settings.json", "settings.local.json"].map((name) => path.join(at.root, ".claude", name))];
  for (const file of settings) {
    const data = readJson(file, {});
    for (const [name, on] of Object.entries(data.enabledPlugins ?? {})) {
      if (on) items.push({ kind: "plugin", name, source: file, description: "" });
    }
    if (isObject(data.hooks) && Object.keys(data.hooks).length) items.push(hook(file));
  }

  const state = process.env.CLAUDE_CONFIG_DIR ? path.join(configDir(), ".claude.json") : path.join(home(), ".claude.json");
  const global = readJson(state, {});
  items.push(...mcpItems(global.mcpServers, state), ...mcpItems(global.projects?.[at.root]?.mcpServers, state));
  for (const dir of inProject) {
    const file = path.join(dir, ".mcp.json");
    items.push(...mcpItems(readJson(file, {}).mcpServers, file));
  }
  return items;
}

/** Claude files what it tells itself, and commands it handles alone, under the user role too. */
const NOTICE = /^\s*<(task-notification|ci-monitor-event)\b/;
const LOCAL_COMMAND = /^\s*<(command-name|local-command-stdout|bash-input|bash-stdout)\b/;

/** Subagent files mark every row as a sidechain. In a main session those rows belong to someone else. */
function parse(file: string, id: string, subagent = false): Transcript {
  const out = new TranscriptBuilder();
  let cwd: string | undefined;
  for (const row of jsonl(file)) {
    if ((row.type !== "user" && row.type !== "assistant") || (row.isSidechain && !subagent)) continue;
    cwd ??= row.cwd;
    out.touch(row.timestamp);
    if (row.isMeta || row.isCompactSummary) continue;
    const content = row.message?.content;
    const blocks: any[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
    for (const block of blocks) {
      if (block.type === "text") {
        const text = String(block.text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "");
        if (row.type === "user" && LOCAL_COMMAND.test(text)) continue;
        if (row.type === "user" && (NOTICE.test(text) || row.origin?.kind === "task-notification")) out.result("", text);
        else out.say(row.type, text);
      }
      else if (block.type === "tool_use") out.call(block.id, block.name, block.input);
      else if (block.type === "tool_result") out.result(block.tool_use_id, block.content, block.is_error === true);
    }
  }
  return out.done(id, { cwd, file, ...(subagent && { subagent }) });
}

export const claude: Adapter = {
  passthrough: new Set(["agents", "auth", "auto-mode", "config", "doctor", "install", "mcp", "migrate-installer", "plugin", "plugins", "project", "remote-control", "setup-token", "update", "upgrade"]),

  prepare,

  review(ctx, { prompt, server, contextFile, model }) {
    const file = path.join(path.dirname(contextFile), "mcp.json");
    writeJson(file, { mcpServers: { shed: server } });
    return {
      args: [
        "--print", "--no-session-persistence",
        "--strict-mcp-config", "--mcp-config", file,
        "--tools", "", // Built-in ones. What shed serves over MCP stays.
        "--allowedTools", "mcp__shed",
        "--permission-mode", "dontAsk",
        ...(model ? ["--model", model] : []),
        "--settings", JSON.stringify(settingsFor(ctx)),
      ],
      env: envFor(ctx),
      stdin: prompt,
    };
  },

  scan,

  sessions(at, since, anywhere) {
    const projects = path.join(configDir(), "projects");
    if (anywhere) return recentFiles(projects, since, 1);
    const name = at.cwd.replace(/[^a-zA-Z0-9]/g, "-");
    // Names over 200 characters are cut and given a hash suffix.
    const dirs = listDir(projects).filter((e) => (name.length > 200 ? e.name.startsWith(name.slice(0, 200)) : e.name === name));
    return dirs.flatMap((dir) => recentFiles(path.join(projects, dir.name), since, 0));
  },

  transcript: (ref) => parse(ref.file!, ref.id),

  subagents({ file, id }) {
    if (!file) return [];
    return recentFiles(path.join(path.dirname(file), id, "subagents"), 0, 3).map((ref) => parse(ref.file!, ref.id, true));
  },

  names() {
    const dir = path.join(configDir(), "sessions");
    const live = listDir(dir).filter((entry) => entry.name.endsWith(".json")).map((entry) => {
      try {
        return readJson(path.join(dir, entry.name), {});
      } catch {
        return {}; // Being rewritten by its session.
      }
    });
    return new Map(live.flatMap(({ sessionId, name }) => (sessionId && name ? [[String(sessionId), String(name)] as const] : [])));
  },
};
