import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { firstFile, instructionItems, markdownItems, mcpItems, skillItems, type Draft, type Kind, type Locations } from "../inventory.ts";
import type { McpDef } from "../lean.ts";
import { TranscriptBuilder, type Transcript } from "../transcript.ts";
import { ancestors, deepMerge, home, isFile, isObject, listDir, parseJsonc, readJson, readText, realpath, resolveFrom, sameDir, writeJson, type Json } from "../util.ts";
import { syncLinks, writeInstructions } from "./files.ts";
import { keptItems, strippedItems, type Adapter, type Context, type Plan, type ReviewRequest } from "./types.ts";

const xdgConfig = () => process.env.XDG_CONFIG_HOME || path.join(home(), ".config");
const configDir = () => path.join(xdgConfig(), "opencode");

/** Only to look things up, so without the project's config: its plugins are code, and would run. */
function run(...args: string[]): string {
  return execFileSync("opencode", args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, maxBuffer: 1 << 28,
    env: { ...process.env, OPENCODE_DISABLE_PROJECT_CONFIG: "1" },
  });
}

let major: number | undefined;
/** V2 runs a shared background server and moved `export` under `session`. V1 has neither. */
function version(): number {
  if (major !== undefined) return major;
  try {
    major = Number(/(\d+)\.\d+\.\d+/.exec(run("--version"))?.[1] ?? 2);
  } catch {
    major = 2;
  }
  return major;
}

/** Settings files can point at neighbours. Make those paths absolute before the file moves. */
function readConfig(file: string, strippedPlugins: Set<string>): Json {
  const dir = path.dirname(file);
  const absolute = (target: string) => resolveFrom(dir, target);
  const text = (readText(file)?.trim() || "{}").replace(/\{file:([^}]+)\}/g, (_all, target: string) => `{file:${absolute(target.trim())}}`);
  const data: Json = parseJsonc(text) ?? {};
  const local = (value: any): any => {
    if (Array.isArray(value)) return [local(value[0]), ...value.slice(1)]; // [plugin, options]
    if (isObject(value)) return { ...value, package: local(value.package), path: local(value.path) };
    return typeof value === "string" && /^\.\.?\//.test(value) ? absolute(value) : value;
  };
  // Before the paths change, because scan names plugins the way they were written.
  for (const key of ["plugin", "plugins"]) if (Array.isArray(data[key])) data[key] = data[key].filter((entry: unknown) => !strippedPlugins.has(pluginName(entry)));
  for (const key of ["plugin", "plugins", "skills"]) if (Array.isArray(data[key])) data[key] = data[key].map(local);
  if (Array.isArray(data.skills?.paths)) data.skills.paths = data.skills.paths.map(local);
  if (Array.isArray(data.instructions)) {
    data.instructions = data.instructions.map((entry: string) => (/^(https?:|~\/|\/)/.test(entry) ? entry : path.join(dir, entry)));
  }
  return data;
}

function serverFor(def: McpDef): Json {
  if (def.url) return { type: "remote", url: def.url };
  return {
    type: "local",
    command: [def.command, ...(def.args ?? [])],
    environment: Object.fromEntries((def.env ?? []).map((name) => [name, `{env:${name}}`])),
  };
}

/** Both versions accept V1 `permission`, but a V2 `permissions` list beats it when a config has one. */
function denySkills(config: Json, names: string[]): void {
  if (!names.length) return;
  if (Array.isArray(config.permissions)) {
    config.permissions.push(...names.map((name) => ({ action: "skill", resource: name, effect: "deny" })));
    return;
  }
  const permission = isObject(config.permission) ? config.permission : config.permission ? { "*": config.permission } : {};
  const skill = isObject(permission.skill) ? permission.skill : permission.skill ? { "*": permission.skill } : {};
  config.permission = { ...permission, skill: { ...skill, ...Object.fromEntries(names.map((name) => [name, "deny"])) } };
}

const CONTENT_DIRS = ["agent", "agents", "command", "commands", "mode", "modes", "plugin", "plugins", "theme", "themes", "tool", "tools"];
/** Folders whose entries may sit in subfolders, any of which can be stripped on its own. */
const NESTED = new Set(["agent", "agents", "command", "commands"]);

/**
 * OpenCode can skip project config as a whole but not just its instructions. So: skip it, then hand back
 * one global config directory holding everything the user has, minus the stripped parts. With `server`, which
 * is the reviewer's, that is the only thing the agent can use.
 */
function base(ctx: Context, server?: ReviewRequest["server"]): { env: Plan["env"]; notes: string[] } {
  const configHome = path.join(ctx.workDir, "config");
  const stripped = new Set(strippedItems(ctx).map((item) => realpath(item.source)));
  /** Two config files can name the same thing. In the merged config that is one entry, so keeping either keeps it. */
  const strippedNames = (kind: Kind) => {
    const kept = new Set(keptItems(ctx, kind).map((item) => item.name));
    return new Set(strippedItems(ctx, kind).map((item) => item.name).filter((name) => !kept.has(name)));
  };
  // A repository can redefine agents and add plugins. None of that may reach the reviewer, so it only gets the user's own.
  const projectDirs = ctx.reviewing ? [] : ancestors(ctx.at.cwd, ctx.at.root).reverse();
  const folders = ctx.reviewing ? ["plugin", "plugins"] : CONTENT_DIRS;

  // Other tools the agent runs (git, gh) read XDG_CONFIG_HOME as well, so everything else is linked through.
  const links = new Map<string, string>();
  for (const entry of listDir(xdgConfig())) {
    if (entry.name !== "opencode") links.set(entry.name, path.join(xdgConfig(), entry.name));
  }
  const skip = new Set([...CONTENT_DIRS, "skills", "opencode.json", "opencode.jsonc", ...(ctx.strip.has("instructions") ? ["AGENTS.md"] : [])]);
  for (const entry of listDir(configDir())) {
    if (!skip.has(entry.name)) links.set(path.join("opencode", entry.name), path.join(configDir(), entry.name));
  }
  const addTree = (from: string, to: string, nested: boolean) => {
    for (const entry of listDir(from)) {
      const file = path.join(from, entry.name);
      if (stripped.has(realpath(file))) continue;
      if (nested && entry.isDirectory()) addTree(file, path.join(to, entry.name), true);
      else links.set(path.join(to, entry.name), file);
    }
  };
  for (const dir of [configDir(), ...projectDirs.map((project) => path.join(project, ".opencode"))]) {
    for (const folder of folders) addTree(path.join(dir, folder), path.join("opencode", folder), NESTED.has(folder));
  }
  for (const item of keptItems(ctx, "skill")) {
    if (/[\\/](\.opencode|opencode)[\\/]skills[\\/]/.test(item.source)) links.set(path.join("opencode/skills", item.name), item.source);
  }
  for (const skill of ctx.lean.skills) links.set(path.join("opencode/skills", skill.name), skill.dir);
  syncLinks(configHome, links);

  const sources = [configDir(), ...projectDirs, ...projectDirs.map((dir) => path.join(dir, ".opencode"))].flatMap(configFiles);
  const plugins = strippedNames("plugin");
  const config: Json = sources.map((file) => readConfig(file, plugins)).reduce(deepMerge, {});
  for (const kind of ["agent", "command"] as const) {
    for (const key of [kind, `${kind}s`]) for (const name of strippedNames(kind)) if (isObject(config[key])) delete config[key][name];
  }
  if (ctx.strip.has("skills")) delete config.skills;
  if (ctx.strip.has("instructions")) delete config.instructions;
  else {
    const files = projectDirs.flatMap((dir) => firstFile(dir, ["AGENTS.md", "CLAUDE.md"]));
    config.instructions = [...files, ...(config.instructions ?? [])];
  }
  const instructions = writeInstructions(ctx);
  if (instructions) config.instructions = [...(config.instructions ?? []), instructions];

  const dropped = strippedNames("mcp");
  for (const name of dropped) {
    delete config.mcp?.[name];
    delete config.mcp?.servers?.[name];
  }
  if (ctx.lean.mcp.length) addServers(config, Object.fromEntries(ctx.lean.mcp.map(({ name, def }) => [name, serverFor(def)])));

  const lean = new Set(ctx.lean.skills.map((skill) => skill.name));
  denySkills(config, [...strippedNames("skill")].filter((name) => !lean.has(name)));
  if (server) {
    for (const key of ["agent", "agents", "mode", "modes", "default_agent", "tools", "permissions", "mcp"]) delete config[key];
    config.permission = { "*": "deny", "shed_*": "allow" };
    addServers(config, { shed: { type: "local", command: [server.command, ...server.args] } });
  }
  writeJson(path.join(configHome, "opencode/opencode.json"), config, 0o600);

  const env: Plan["env"] = { XDG_CONFIG_HOME: configHome, OPENCODE_DISABLE_PROJECT_CONFIG: "1" };
  if (ctx.strip.has("instructions")) env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "1";
  if (ctx.strip.has("instructions") && ctx.strip.has("skills")) env.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  const notes = ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR"]
    .filter((name) => process.env[name])
    .map((name) => `${name} is set in your shell. shed does not look inside it, so that config still loads.`);
  return { env, notes };
}

function addServers(config: Json, servers: Json): void {
  const nested = version() >= 2 || isObject(config.mcp?.servers);
  if (nested) config.mcp = { ...config.mcp, servers: { ...serversIn(config.mcp), ...servers } };
  else config.mcp = { ...config.mcp, ...servers };
}

/** Without a private server, V2 answers from a shared one that started with the full config. */
function standalone(args: string[]): string[] {
  if (version() < 2 || args.some((arg) => arg === "--standalone" || arg.startsWith("--server"))) return args;
  return args[0] === "run" || args[0] === "mini" ? [args[0], "--standalone", ...args.slice(1)] : ["--standalone", ...args];
}

function configFiles(dir: string): string[] {
  return ["opencode.json", "opencode.jsonc"].map((name) => path.join(dir, name)).filter(isFile);
}

/** V2 nests servers under `mcp.servers`; V1 puts them directly under `mcp`. */
function serversIn(mcp: unknown): Json {
  if (!isObject(mcp)) return {};
  const { servers, timeout: _timeout, ...rest } = mcp;
  const direct = Object.entries(rest).filter(([, value]) => isObject(value) && ("type" in value || "enabled" in value));
  return { ...Object.fromEntries(direct), ...(isObject(servers) ? servers : {}) };
}

function scan(at: Locations): Draft[] {
  const inProject = ancestors(at.cwd, at.root);
  const global = firstFile(configDir(), ["AGENTS.md"]);
  const items: Draft[] = (global.length ? global : firstFile(path.join(home(), ".claude"), ["CLAUDE.md"]))
    .flatMap((file) => instructionItems(file));
  for (const dir of inProject) {
    for (const file of firstFile(dir, ["AGENTS.md", "CLAUDE.md"])) items.push(...instructionItems(file));
  }
  for (const base of [path.join(configDir(), "skills"), path.join(home(), ".claude/skills"), path.join(home(), ".agents/skills")]) {
    items.push(...skillItems(base));
  }
  for (const dir of inProject) {
    for (const folder of [".opencode", ".claude", ".agents"]) items.push(...skillItems(path.join(dir, folder, "skills")));
  }
  for (const dir of [configDir(), ...inProject.map((dir) => path.join(dir, ".opencode"))]) {
    for (const folder of ["command", "commands"]) items.push(...markdownItems("command", path.join(dir, folder)));
    for (const folder of ["agent", "agents"]) items.push(...markdownItems("agent", path.join(dir, folder)));
    for (const folder of ["plugin", "plugins"]) {
      for (const entry of listDir(path.join(dir, folder))) {
        items.push({ kind: "plugin", name: entry.name, source: path.join(dir, folder, entry.name), description: "" });
      }
    }
  }
  for (const file of [configDir(), ...inProject.flatMap((dir) => [dir, path.join(dir, ".opencode")])].flatMap(configFiles)) {
    const data = readJson(file, {});
    items.push(...mcpItems(serversIn(data.mcp), file));
    for (const entry of [...(data.plugin ?? []), ...(data.plugins ?? [])]) {
      items.push({ kind: "plugin", name: pluginName(entry), source: file, description: "" });
    }
    for (const kind of ["command", "agent"] as const) {
      for (const [name, entry] of Object.entries({ ...data[kind], ...data[`${kind}s`] })) {
        items.push({ kind, name, source: file, description: isObject(entry) ? entry.description ?? "" : "" });
      }
    }
  }
  return items;
}

/** Plugin entries are "name", ["name", options] or { package/path: … } depending on version. */
function pluginName(entry: unknown): string {
  if (Array.isArray(entry)) return pluginName(entry[0]);
  if (isObject(entry)) return String(entry.package ?? entry.path ?? entry.name ?? JSON.stringify(entry));
  return String(entry);
}

/** `opencode export` output: { info, messages: [{ info: { role }, parts: [...] }] }, with some slack for V2. */
function parse(data: Json, id: string): Transcript {
  const out = new TranscriptBuilder();
  const info = data.info ?? data.session ?? {};
  for (const message of Array.isArray(data.messages) ? data.messages : []) {
    const meta = message.info ?? message;
    const role = meta.role ?? meta.type;
    for (const stamp of [meta.time?.created, meta.time?.completed]) if (stamp) out.touch(stamp);
    if (role !== "user" && role !== "assistant") continue;
    const parts = message.parts ?? message.content ?? (message.text ? [{ type: "text", text: message.text }] : []);
    for (const part of Array.isArray(parts) ? parts : [{ type: "text", text: String(parts) }]) {
      if (part.type === "text" && !part.synthetic) out.say(role, part.text ?? "");
      if (part.type !== "tool") continue;
      const state = part.state ?? {};
      const callId = part.callID ?? part.id;
      out.call(callId, part.tool ?? part.name, state.input);
      const status = state.status ?? state.type;
      if (status === "completed" || status === "error") {
        out.result(callId, state.output ?? state.content ?? state.error, status === "error");
      }
    }
  }
  return out.done(id, { cwd: info.directory ?? info.location?.directory, ...(info.parentID && { parent: info.parentID, subagent: true }) });
}

export const opencode: Adapter = {
  passthrough: new Set(["acp", "agent", "api", "attach", "auth", "console", "db", "debug", "export", "github", "import", "mcp", "models", "pair", "plugin", "pr", "providers", "reload", "serve", "service", "session", "stats", "uninstall", "update", "upgrade", "web"]),
  slowReads: true,
  pluginsSupplyModel: true,

  prepare(ctx, userArgs) {
    const { env, notes } = base(ctx);
    return { args: standalone(userArgs), env, notes };
  },

  review(ctx, { prompt, server, contextFile, model }) {
    // The config names this review's own context, and another review may start in the same project.
    const { env } = base({ ...ctx, workDir: path.dirname(contextFile) }, server);
    // Archived, or `opencode run -c` would pick up the review and not the user's last session. Older versions cannot.
    const archived = /--archived\b/.test(run("run", "--help")) ? ["--archived"] : [];
    return { args: standalone(["run", ...archived, ...(model ? ["--model", model] : []), prompt]), env };
  },

  scan,

  // Through a private server on V2: one that is already up may load the project's plugins, and one started here would be left running.
  sessions(at, since, anywhere) {
    const rows = JSON.parse(run(...standalone(["session", "list", "--format", "json"])) || "[]");
    return (Array.isArray(rows) ? rows : rows.sessions ?? rows.data ?? [])
      .filter((row: Json) => anywhere || sameDir(row.directory ?? row.location?.directory, at.cwd))
      .map((row: Json) => ({ id: row.id, updated: Number(row.updated ?? row.time?.updated ?? 0) }))
      .filter((ref: { updated: number }) => ref.updated >= since);
  },

  transcript(ref) {
    const text = version() >= 2 ? run(...standalone(["session", "export", ref.id])) : run("export", ref.id);
    return parse(JSON.parse(text.slice(text.indexOf("{"))), ref.id);
  },
};
