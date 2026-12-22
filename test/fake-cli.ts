// Stands in for claude, codex, opencode and pi. Records how it was called, writes a session in that CLI's
// own format, and when launched as the reviewer talks to shed's real MCP server.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const [name, ...args] = process.argv.slice(2) as [string, ...string[]];
const env = process.env;
const now = new Date().toISOString();
const save = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const store = path.join(env.HOME!, "opencode-session.json");
const claudeCwd = env.FAKE_WORKTREE ?? process.cwd();
const claudeSession = path.join(env.HOME!, ".claude/projects", claudeCwd.replace(/[^a-zA-Z0-9]/g, "-"), "s1.jsonl");
const piSession = path.join(env.HOME!, ".pi/agent/sessions/--x--/1_s1.jsonl");

if (name === "opencode") {
  if (args[0] === "--version") {
    console.log(env.FAKE_OPENCODE_VERSION ?? "1.19.6");
    process.exit();
  }
  const lookup = args.filter((arg) => arg !== "--standalone").join(" ");
  if (/^(session|export)/.test(lookup)) {
    fs.appendFileSync(path.join(env.HOME!, "opencode-session.log"), `${JSON.stringify({ args, noProject: env.OPENCODE_DISABLE_PROJECT_CONFIG })}\n`);
  }
  if (lookup === "run --help") {
    console.log(env.FAKE_OPENCODE_VERSION ? "  --archived   Create the session archived" : "  --title");
    process.exit();
  }
  if (lookup.startsWith("session list")) {
    console.log(fs.existsSync(store) ? JSON.stringify([{ id: "ses_1", directory: process.cwd(), updated: fs.statSync(store).mtimeMs }]) : "[]");
    process.exit();
  }
  if (lookup === "export ses_1" || lookup === "session export ses_1") {
    console.log(`Exporting session: ses_1\n${fs.readFileSync(store, "utf8")}`);
    process.exit();
  }
}

const reviewing = env.SHED_REVIEWER === "1";
const readable = (dir: string | undefined) => (dir && fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);
const opencodeConfig = name === "opencode" && env.XDG_CONFIG_HOME ? JSON.parse(fs.readFileSync(path.join(env.XDG_CONFIG_HOME, "opencode/opencode.json"), "utf8")) : undefined;
save(path.join(env.FAKE_LOG!, `${name}${reviewing ? "-review" : ""}.json`), JSON.stringify({
  args,
  cwd: process.cwd(),
  env: Object.fromEntries(Object.entries(env).filter(([key]) => /^(CLAUDE|CODEX|OPENCODE|PI_|SHED_|XDG)/.test(key))),
  stdin: reviewing && !process.stdin.isTTY ? fs.readFileSync(0, "utf8") : "",
  codexHome: readable(env.CODEX_HOME),
  codexConfig: name === "codex" && env.CODEX_HOME ? fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8") : undefined,
  opencodeConfig,
  opencodeHome: readable(env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, "opencode")),
}));

if (reviewing) await actAsReviewer();
else {
  const cwd = process.cwd();
  if (name === "claude") {
    const row = (type: string, content: unknown) => ({ type, cwd: claudeCwd, timestamp: now, message: { role: type, content } });
    save(claudeSession, lines(
      { type: "last-prompt" }, row("user", "run the tests"),
      row("assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }]),
      row("user", [{ type: "tool_result", tool_use_id: "t1", content: "use pnpm", is_error: true }]),
      row("assistant", [{ type: "text", text: "Done with pnpm." }]),
    ));
  } else if (name === "codex") {
    const row = (payload: object) => ({ timestamp: now, type: "response_item", payload });
    save(path.join(env.CODEX_HOME!, "sessions/2026/12/22/rollout-1.jsonl"), lines(
      { timestamp: now, type: "session_meta", payload: { id: "s1", cwd } },
      row({ type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] }),
      row({ type: "message", role: "user", content: [{ type: "input_text", text: "run the tests" }] }),
      row({ type: "function_call", name: "shell", arguments: '{"command":"npm test"}', call_id: "c1" }),
      row({ type: "function_call_output", call_id: "c1", output: "use pnpm" }),
      row({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done with pnpm." }] }),
    ));
  } else if (name === "pi") {
    const row = (id: string, parentId: string | null, message: object) => ({ type: "message", id, parentId, timestamp: now, message });
    save(piSession, lines(
      { type: "session", version: 3, id: "s1", timestamp: now, cwd },
      row("a", null, { role: "user", content: "run the tests" }),
      row("dead", "a", { role: "assistant", content: [{ type: "text", text: "abandoned branch" }] }),
      row("b", "a", { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "npm test" } }] }),
      row("c", "b", { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "use pnpm" }], isError: true }),
      row("d", "c", { role: "assistant", content: [{ type: "text", text: "Done with pnpm." }] }),
    ));
  } else {
    const at = Date.now();
    save(store, JSON.stringify({ info: { id: "ses_1", directory: cwd }, messages: [
      { info: { role: "user", time: { created: at } }, parts: [{ type: "text", text: "run the tests" }] },
      { info: { role: "assistant", time: { created: at, completed: at } }, parts: [
        { type: "tool", tool: "bash", callID: "t1", state: { status: "error", input: { command: "npm test" }, error: "use pnpm" } },
        { type: "text", text: "Done with pnpm." },
      ] },
    ] }));
  }
  await reportEnd();
  if (env.FAKE_LINGER) await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_LINGER)));
  process.exit(Number(env.FAKE_EXIT ?? 0));
}

/** What the real CLIs do when a session ends, whether or not the CLI itself closes. */
async function reportEnd(): Promise<void> {
  if (name === "claude") {
    const { hooks: all } = JSON.parse(args[args.indexOf("--settings") + 1]!);
    for (const event of ["SessionStart", "SessionEnd"]) {
      for (const { hooks } of all?.[event] ?? []) {
        for (const hook of hooks) spawnSync("sh", ["-c", hook.command], { input: JSON.stringify({ hook_event_name: event, session_id: "s1", transcript_path: claudeSession }) });
      }
    }
  }
  const extension = args.find((arg) => arg.endsWith("pi-ended-extension.ts"));
  if (extension) {
    (await import(extension)).default({
      on: (_event: string, handler: Function) => handler({ reason: "new" }, { sessionManager: { getSessionFile: () => piSession } }),
    });
  }
}

function serverCommand(): [string, string[]] {
  const after = (flag: string) => args[args.indexOf(flag) + 1]!;
  if (name === "claude") {
    const { command, args: rest } = JSON.parse(fs.readFileSync(after("--mcp-config"), "utf8")).mcpServers.shed;
    return [command, rest];
  }
  if (name === "codex") {
    const table = args.find((arg) => arg.startsWith("mcp_servers.shed="))!.slice("mcp_servers.shed=".length);
    const { command, args: rest } = JSON.parse(table.replaceAll('" = ', '": '));
    return [command, rest];
  }
  if (name === "opencode") {
    const [command, ...rest] = (opencodeConfig.mcp.shed ?? opencodeConfig.mcp.servers.shed).command;
    return [command, rest];
  }
  // Pi loads the tools in-process, so go through the same context file.
  return [process.execPath, [path.join(import.meta.dirname, "../src/cli.ts"), "_serve", env.SHED_REVIEW!]];
}

async function actAsReviewer(): Promise<void> {
  const [command, rest] = serverCommand();
  const server = spawn(command, rest, { stdio: ["pipe", "pipe", "inherit"] });
  const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params: object = {}) => {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    return JSON.parse((await replies.next()).value).result;
  };
  const call = async (tool: string, input: object = {}) => {
    const result = await request("tools/call", { name: tool, arguments: input });
    if (result.isError) throw new Error(`${tool}: ${result.content[0].text}`);
    return result.content[0].text as string;
  };
  await request("initialize", { protocolVersion: "2025-06-18" });
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  if (env.FAKE_REVIEW === "crash") process.exit(3);
  const transcript = await call("read_transcript");
  const turn = Number(/\[(\d+)\] tool (?:error|result): use pnpm/.exec(transcript)![1]);
  const common = { title: "Use pnpm here", rationale: "The agent ran npm first.", evidence: [turn], scope: "project" };
  const harness = await call("list_harness");
  const section = /^- (instructions:\S*#Commands)/m.exec(harness)?.[1];
  if (section) await call("suggest_restore", { item_id: section, ...common });
  await call("suggest_restore", { item_id: /^- (skill:deploy\S*)/m.exec(harness)![1], ...common, title: "Bring back deploy" });
  await call("finish_review", { verdict: "minor-friction", summary: "Tests ran after one wrong guess." });
  server.stdin.end();
}
