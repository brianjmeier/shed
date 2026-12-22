import * as fs from "node:fs";
import * as path from "node:path";
import { firstFile, hook, instructionItems, markdownItems, skillItems, type Draft, type Locations } from "../inventory.ts";
import { leanText, type McpDef } from "../lean.ts";
import { blockText, jsonl, TranscriptBuilder, type Transcript } from "../transcript.ts";
import { ancestors, home, isDir, isFile, isObject, listDir, readText, realpath, sameDir, writeFile, type Json } from "../util.ts";
import { firstLine, link, recentFiles, syncLinks } from "./files.ts";
import { keptItems, strippedItems, type Adapter, type Context, type Plan } from "./types.ts";

const codexHome = () => process.env.CODEX_HOME || path.join(home(), ".codex");

export function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  if (isObject(value)) return `{${Object.entries(value).map(([key, inner]) => `${JSON.stringify(key)} = ${toml(inner)}`).join(", ")}}`;
  return JSON.stringify(value);
}

const overlayHome = (ctx: Context) => path.join(ctx.workDir, "home");

const set = (key: string, value: unknown) => ["-c", `${key}=${toml(value)}`];

function serverFor(def: McpDef) {
  if (def.url) return { url: def.url };
  return { command: def.command, args: def.args ?? [], ...(def.env?.length && { env_vars: def.env }) };
}

const PRIVATE = new Set(["skills", "prompts", "agents", "hooks.json"]);
/** Codex reads the first of these it finds in a folder. */
const INSTRUCTIONS = ["AGENTS.override.md", "AGENTS.md"];

/**
 * Codex replaces some files by renaming over them, which turns our link into a real file. Those are newer
 * than the original (a refreshed login, a trusted project), so they move back.
 */
export function returnChanges(real: string, overlay: string, only?: string[]): void {
  for (const entry of listDir(overlay)) {
    if (only && !only.includes(entry.name)) continue;
    if (!entry.isFile() || INSTRUCTIONS.includes(entry.name) || PRIVATE.has(entry.name) || entry.name.endsWith(".tmp")) continue;
    const from = path.join(overlay, entry.name);
    const to = path.join(real, entry.name);
    const current = fs.statSync(to, { throwIfNoEntry: false });
    if (!current || fs.statSync(from).mtimeMs >= current.mtimeMs) {
      const target = current ? realpath(to) : to;
      const temp = `${target}.shed-${process.pid}`;
      fs.copyFileSync(from, temp);
      fs.chmodSync(temp, fs.statSync(from).mode & 0o777);
      fs.renameSync(temp, target);
    }
    fs.rmSync(from);
    link(to, from);
  }
}

/**
 * Codex always reads AGENTS.md from its home and has no switch to turn that off, so it gets a home of
 * symlinks into the real one with the stripped entries missing.
 */
function buildHome(ctx: Context): string {
  const real = codexHome();
  const overlay = overlayHome(ctx);
  fs.mkdirSync(path.join(real, "sessions"), { recursive: true });
  returnChanges(real, overlay);

  const links = new Map<string, string>();
  for (const entry of listDir(real)) {
    // SQLite keeps sidecar files next to its database, so those stay put through CODEX_SQLITE_HOME.
    if (/\.sqlite/.test(entry.name) || PRIVATE.has(entry.name)) continue;
    if (INSTRUCTIONS.includes(entry.name) && ctx.strip.has("instructions")) continue;
    links.set(entry.name, path.join(real, entry.name));
  }
  const parts = [["skill", "skills"], ["command", "prompts"], ["agent", "agents"]] as const;
  for (const [kind, folder] of parts) {
    for (const item of keptItems(ctx, kind)) {
      const inside = path.relative(path.join(real, folder), item.source);
      if (!inside.startsWith("..") && !path.isAbsolute(inside)) links.set(path.join(folder, inside), item.source);
    }
  }
  const system = path.join("skills", ".system");
  if (isDir(path.join(real, system))) links.set(system, path.join(real, system));
  if (!strippedItems(ctx, "hook").length && isFile(path.join(real, "hooks.json"))) links.set("hooks.json", path.join(real, "hooks.json"));
  for (const skill of ctx.lean.skills) links.set(path.join("skills", skill.name), skill.dir);
  syncLinks(overlay, links);
  return overlay;
}

/** Skills in the real home are already absent from the overlay. The rest are found through $HOME and the repo. */
function withoutSkills(ctx: Context): string[] {
  const paths = strippedItems(ctx, "skill").map((item) => path.join(item.source, "SKILL.md"));
  const all = [...new Set(paths.flatMap((file) => [file, realpath(file)]))];
  return all.length ? set("skills.config", all.map((file) => ({ path: file, enabled: false }))) : [];
}

/** The login, and the keys a model provider may read from the environment file. */
const LOGIN = ["auth.json", ".env"];

/**
 * The parts of config.toml that choose and reach the model. Listing what may stay, instead of what must go,
 * means a server or permission written in a way shed does not recognise is left out and not let through.
 */
export function modelConfig(text: string): string {
  const wanted = /^\s*(model(?!_instructions)\w*|cli_auth_credentials_store|chatgpt_base_url|openai_base_url|service_tier)\s*[.=]/;
  let table: boolean | undefined; // Whether the table we are in stays. Undefined before the first one.
  return text.split("\n").filter((line) => {
    if (/^\s*\[/.test(line)) table = /^\s*\[\s*model_providers\s*\./.test(line);
    return table ?? wanted.test(line);
  }).join("\n");
}

/** A home with a login and a model, and none of the user's rules, servers or trusted projects. */
function buildReviewHome(ctx: Context): string {
  const real = codexHome();
  const overlay = overlayHome(ctx);
  returnChanges(real, overlay, LOGIN);
  syncLinks(overlay, new Map(LOGIN.map((name) => [name, path.join(real, name)] as const).filter(([, file]) => isFile(file))));
  writeFile(path.join(overlay, "config.toml"), `${modelConfig(readText(path.join(real, "config.toml")) ?? "")}\n`, 0o600);
  return overlay;
}

/** Everything that gives Codex a way to run, read or fetch something besides shed's tools. */
const REVIEW_OFF = ["shell_tool", "unified_exec", "view_image", "apps", "plugins", "hooks", "multi_agent", "browser_use", "computer_use", "image_generation"];

function base(ctx: Context): Plan {
  const notes: string[] = [];
  const args: string[] = [];
  const config = readText(path.join(codexHome(), "config.toml")) ?? "";
  const env: Plan["env"] = { CODEX_HOME: buildHome(ctx) };
  if (!process.env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = codexHome();

  if (ctx.strip.has("instructions")) args.push(...set("project_doc_max_bytes", 0));
  const text = leanText(ctx.lean);
  if (text) {
    args.push(...set("developer_instructions", text));
    if (/^\s*developer_instructions\s*=/m.test(config)) notes.push("Your lean instructions replace developer_instructions from config.toml.");
  }

  args.push(...withoutSkills(ctx));

  const plugins = strippedItems(ctx, "plugin");
  if (plugins.length && !keptItems(ctx, "plugin").length) args.push(...set("features.plugins", false));
  const named = [...plugins.map((item) => ["plugins", item.name]), ...strippedItems(ctx, "mcp").map((item) => ["mcp_servers", item.name])];
  for (const [table, name] of named) {
    if (/^[\w@-]+$/.test(name!)) args.push(...set(`${table}.${name}.enabled`, false));
    else notes.push(`Could not strip ${table} "${name}": its name cannot be used in a -c override.`);
  }
  if (strippedItems(ctx, "hook").length) args.push(...set("features.hooks", false));
  for (const { name, def } of ctx.lean.mcp) args.push(...set(`mcp_servers.${name}`, serverFor(def)));

  if (/^\s*cli_auth_credentials_store\s*=\s*"(keyring|auto)"/m.test(config)) {
    notes.push('Codex ties a login in the OS keyring to its home folder, and shed gives it other ones. If it asks you to log in, set cli_auth_credentials_store = "file" in config.toml and run codex login once.');
  }
  return { args, env, notes };
}

/** Server and plugin tables are all shed needs from config.toml, which is not worth a TOML dependency. */
function tomlTables(file: string, table: string): string[] {
  const names = new Set<string>();
  const pattern = new RegExp(`^\\s*\\[${table}\\.(?:"([^"]+)"|'([^']+)'|([\\w-]+))`, "gm");
  for (const match of (readText(file) ?? "").matchAll(pattern)) names.add((match[1] ?? match[2] ?? match[3])!);
  return [...names];
}

function scan(at: Locations): Draft[] {
  const inProject = ancestors(at.cwd, at.root);
  const items: Draft[] = [codexHome(), ...inProject.toReversed()]
    .flatMap((dir) => firstFile(dir, INSTRUCTIONS))
    .flatMap((file) => instructionItems(file));
  const bases = [path.join(codexHome(), "skills"), path.join(home(), ".agents/skills"), "/etc/codex/skills", ...inProject.map((dir) => path.join(dir, ".agents/skills"))];
  items.push(...bases.flatMap((base) => skillItems(base)));
  items.push(...markdownItems("command", path.join(codexHome(), "prompts")));
  items.push(...markdownItems("agent", path.join(codexHome(), "agents")));

  for (const file of [path.join(codexHome(), "config.toml"), ...inProject.map((dir) => path.join(dir, ".codex/config.toml"))]) {
    for (const name of tomlTables(file, "mcp_servers")) items.push({ kind: "mcp", name, source: file, description: "" });
    for (const name of tomlTables(file, "plugins")) items.push({ kind: "plugin", name, source: file, description: "" });
    if (/^\s*\[+hooks/m.test(readText(file) ?? "")) items.push(hook(file));
  }
  const hooks = path.join(codexHome(), "hooks.json");
  if (isFile(hooks)) items.push(hook(hooks));
  return items;
}

/** Context Codex injects under the user role. It is not something the user said. */
const CODEX_INJECTED = /^\s*(<(environment_context|user_instructions|permissions|skills?|turn_aborted)|# AGENTS\.md instructions)/;

function parse(file: string, id: string): Transcript {
  const out = new TranscriptBuilder();
  let meta: Json | undefined;
  for (const row of jsonl(file)) {
    const item = row.payload;
    if (row.type === "session_meta") meta ??= item; // A forked session can carry its parent's header after its own.
    if (row.type !== "response_item" || !isObject(item)) continue;
    out.touch(row.timestamp);
    if (item.type === "message") {
      const text = blockText(item.content);
      if (item.role === "assistant" || (item.role === "user" && !CODEX_INJECTED.test(text))) out.say(item.role, text);
    } else if (item.type === "function_call" || item.type === "custom_tool_call") {
      out.call(item.call_id, item.name, item.arguments ?? item.input);
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      out.result(item.call_id, item.output);
    }
  }
  const spawned = /"parent_thread_id":"([^"]+)"/.exec(JSON.stringify(meta?.source ?? null))?.[1];
  return out.done(id, { cwd: meta?.cwd, ...(spawned && { parent: spawned }), ...(isObject(meta?.source) && meta.source.subagent && { subagent: true }) });
}

export const codex: Adapter = {
  passthrough: new Set(["app", "app-server", "apply", "cloud", "completion", "debug", "doctor", "execpolicy", "features", "help", "login", "logout", "mcp", "mcp-server", "plugin", "remote-control", "sandbox", "update"]),

  prepare(ctx, userArgs) {
    const { args, env, notes } = base(ctx);
    return { args: [...args, ...userArgs], env, notes };
  },

  review(ctx, { prompt, server, model }) {
    return {
      args: [
        ...set("project_doc_max_bytes", 0),
        ...withoutSkills(ctx),
        ...REVIEW_OFF.flatMap((name) => set(`features.${name}`, false)),
        ...set("web_search", "disabled"),
        ...set("mcp_servers.shed", { ...server, default_tools_approval_mode: "approve" }),
        "exec", "--ephemeral", "--ignore-rules", "--skip-git-repo-check", "--sandbox", "read-only",
        ...(model ? ["--model", model] : []),
        "-",
      ],
      env: { CODEX_HOME: buildReviewHome(ctx) },
      stdin: prompt,
    };
  },

  scan,

  sessions(at, since, anywhere) {
    return recentFiles(path.join(codexHome(), "sessions"), since, 3).filter((ref) => anywhere || sameDir(firstLine(ref.file!)?.payload?.cwd, at.cwd));
  },

  transcript: (ref) => parse(ref.file!, ref.id),
  after: (ctx) => returnChanges(codexHome(), overlayHome(ctx), ctx.reviewing && LOGIN),
};
