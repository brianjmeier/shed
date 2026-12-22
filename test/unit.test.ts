import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { claude } from "../src/adapters/claude.ts";
import { modelConfig, toml } from "../src/adapters/codex.ts";
import { printable, render } from "../src/decide.ts";
import { redact, splitSections } from "../src/inventory.ts";
import { leanText, loadLean, removeLean } from "../src/lean.ts";
import { projectFor } from "../src/paths.ts";
import { cleanQuery, safePath } from "../src/registry.ts";
import { reviewerPrompt } from "../src/reviewer/prompt.ts";
import { createTools, type ReviewContext, type Tool } from "../src/reviewer/tools.ts";
import { inventory } from "../src/session.ts";
import { accept, filesDir, loadSuggestions, reject, restoreItem } from "../src/suggestions.ts";
import { isBusy, renderTurns, REVIEWER_MARK, userTurns, type Transcript, type Turn } from "../src/transcript.ts";
import { frontmatter, parseJsonc } from "../src/util.ts";
import { judge, sessionEvents } from "../src/watch.ts";
import { sandbox } from "./sandbox.ts";

test("parseJsonc keeps comment-like text inside strings", () => {
  assert.deepEqual(parseJsonc('{ // note\n "url": "https://x/*y*/", /* z */ "a": [1, 2,], }'), { url: "https://x/*y*/", a: [1, 2] });
  assert.deepEqual(parseJsonc('{"a": "x,}", "b": "\\"//"}'), { a: "x,}", b: '"//' });
});

test("frontmatter handles quotes and folded text", () => {
  assert.deepEqual(frontmatter('---\nname: "a"\ndescription: >\n  one\n  two\n---\nbody').data, { name: "a", description: "one two" });
});

test("sections split on headings, not on comments in code", () => {
  const sections = splitSections("intro\n\n# Title\n\n## A\n\n```sh\n# not a heading\n```\n\n### Sub\n\n## B\ntext");
  assert.deepEqual(sections.map((s) => s.heading), ["", "A", "B"]);
  assert.match(sections[1]!.text, /not a heading[\s\S]*### Sub/);
});

test("redact hides credentials wherever MCP configs keep them", () => {
  const text = JSON.stringify(redact({
    command: "npx", args: ["-y", "srv", "--api-key", "hunter2", "--token=hunter2", "ghp_abcdefghijklmnop1234"],
    env: { A: "hunter2" }, headers: { Authorization: "hunter2" }, url: "https://u:hunter2@x.dev/mcp?key=hunter2",
  }));
  assert.ok(!/hunter2|ghp_/.test(text), text);
  assert.match(text, /"-y","srv"/);
});

test("redact masks arguments it cannot vouch for, and keeps what identifies the server", () => {
  const args = (...list: string[]) => (redact({ args: list }) as { args: string[] }).args.join(" ");
  assert.equal(args("-y", "mcp-remote", "https://x.dev/mcp", "-H", "Authorization: Bearer hunter2"), "-y mcp-remote https://x.dev/mcp -H <redacted>");
  assert.equal(args("-y", "@acme/srv", "--pat", "hunter2", "-p", "hunter2", "hunter2"), "-y @acme/srv --pat <redacted> -p <redacted> <redacted>");
  assert.equal(args("https://x.dev/s/hunter2hunter2/v1/sse"), "https://x.dev/s/<redacted>/v1/sse");
  assert.deepEqual(redact({ command: ["npx", "srv", "hunter2"] }), { command: ["npx", "srv", "<redacted>"] });
  assert.deepEqual(redact({ command: "npx -y srv --key hunter2" }), { command: "npx -y srv --key <redacted>" });
  for (const token of ["glpat-abcdefghijkl1234", "AIzaabcdefghijkl1234"]) assert.ok(!JSON.stringify(redact({ note: token })).includes(token));
});

test("a Codex review keeps the model settings and nothing else from config.toml", () => {
  const kept = modelConfig([
    'model = "m"', 'model_provider = "p"', 'model_instructions_file = "x.md"', 'mcp_servers.dotted = { command = "x" }', 'sandbox_mode = "danger-full-access"',
    "[model_providers.p]", 'base_url = "https://x"', '[mcp_servers."my.server"]', 'command = "x"', "[projects.\"/r\"]", 'model = "sneaky"',
  ].join("\n"));
  assert.deepEqual(kept.split("\n"), ['model = "m"', 'model_provider = "p"', "[model_providers.p]", 'base_url = "https://x"']);
});

test("claude: what it tells itself is not the user speaking", (t) => {
  const box = sandbox(t);
  const file = path.join(box.top, "s.jsonl");
  const row = (type: string, content: unknown, extra = {}) => JSON.stringify({ type, timestamp: "2026-01-01T00:00:00Z", message: { role: type, content }, ...extra });
  box.write(file, [
    row("user", "start the build"), row("assistant", [{ type: "text", text: "started" }]),
    row("user", "<task-notification>build failed</task-notification>", { origin: { kind: "task-notification" } }), row("assistant", [{ type: "text", text: "it failed" }]),
    row("user", "<command-name>/model</command-name>"), row("user", "<local-command-stdout>ok</local-command-stdout>"),
    row("user", "<command-message>review-pr</command-message>"), row("assistant", [{ type: "text", text: "reviewing" }]),
  ].join("\n"));
  const session = claude.transcript({ id: "s", file, updated: 0 });
  assert.equal(userTurns(session), 2, "the request and the skill the user ran");
  assert.ok(session.turns.some((turn) => turn.role === "tool" && /build failed/.test(turn.text)), "the reviewer still sees it");
});

test("toml values survive quoting", () => {
  assert.equal(toml([{ path: 'a "b"\n', enabled: false }]), '[{"path" = "a \\"b\\"\\n", "enabled" = false}]');
});

test("queries sent to the registry are a few plain words", () => {
  assert.equal(cleanQuery("next.js  c++ @acme/secret"), "next.js c++ acme secret");
  assert.equal(cleanQuery("one two three four five six seven"), "one two three four five six");
  assert.throws(() => cleanQuery("!!"));
});

test("safePath refuses anything outside the skill folder", () => {
  for (const file of ["../x", "a/../../x", "/etc/x", "C:\\x", "a\\b", "", ".git/config", "a//b"]) assert.ok(!safePath(file), file);
  assert.ok(safePath("references/a.md"));
});

test("printable strips terminal control sequences", () => {
  assert.equal(printable("a\x1b[2Jb\rc\n\td\u202e"), "a�[2Jb�c\n\td�");
  for (const hidden of ["\u{E0041}", "\u2060", "\u00ad", "\ufeff", "\ufe0f", "\u{E0101}", "\u2028", "\u3164"]) assert.equal(printable(`a${hidden}b`), "a�b", hidden.codePointAt(0)!.toString(16));
  assert.equal(printable("❤\ufe0f ñ 日本"), "❤\ufe0f ñ 日本");
  assert.equal(printable("❤\ufe0f\ufe0f"), "❤\ufe0f�");
});

const user = (text: string): Turn => ({ role: "user", text });
const said = (text: string): Turn => ({ role: "assistant", text });
const call: Turn = { role: "assistant", text: "Bash()", call: "1" };

test("judge: idle means finished, quiet and new", () => {
  const session = (turns: Turn[], lastActivity = 0): Transcript => ({ id: "s", turns, startedAt: 0, lastActivity, sent: [], mentions: [], addressed: [] });
  const done = session([user("hi"), said("bye")]);
  assert.equal(judge(done, true, 1000, 1000, false, true), "review");
  assert.equal(judge(done, true, 999, 1000, false, true), "wait");
  assert.equal(judge(done, false, 1000, 1000, false, true), "done");
  assert.equal(judge(session([user("hi"), call]), true, 1e9, 1000, false, true), "wait");
  assert.equal(judge(session([user(`${REVIEWER_MARK} x`), said("ok")]), true, 1e9, 1000, true, true), "done");
  // Over: no waiting, even if it was cut off in the middle of something.
  assert.equal(judge(done, true, 0, 1000, true, true), "review");
  assert.equal(judge(session([user("hi"), call]), true, 0, 1000, true, true), "review");
  assert.equal(judge(done, true, 0, 1000, true, false), "wait", "reviewOnExit off");
  assert.equal(judge({ ...done, subagent: true }, true, 1e9, 1000, true, true), "done");
  // A call interrupted in an earlier turn does not count as running forever.
  assert.ok(!isBusy(session([user("a"), call, user("b"), said("c")])));
});

test("long transcripts page without losing turns", () => {
  const turns = Array.from({ length: 10 }, (_, i) => user(`${i}`.repeat(100)));
  const seen: string[] = [];
  for (let from: number | undefined = 1; from; ) {
    const page = renderTurns(turns, from, 350);
    seen.push(...page.text.match(/^\[\d+\]/gm)!);
    from = page.next;
  }
  assert.deepEqual(seen, turns.map((_, i) => `[${i + 1}]`));
});

function reviewer(t: TestContext, options: Partial<ReviewContext["options"]> = {}) {
  const box = sandbox(t);
  const dir = path.join(box.top, "review");
  const ctx: ReviewContext = {
    dir, project: { name: "p", key: "p", root: box.repo, dir: path.join(box.top, "p") }, sessionId: "s", alreadyReviewed: 0,
    turns: [user("hi"), said("npm failed")], active: [], linkedLeftOut: 0, modelKeys: ["TYPESAFE_API_KEY"],
    linked: [{ label: "s1", harness: "codex", how: "prompted by this session", turns: [user("check the build"), said("it needs pnpm")] }],
    stripped: [{ id: "skill:deploy", kind: "skill", name: "deploy", source: path.join(box.home, ".claude/skills/deploy"), description: "" }],
    options: { writeSkills: true, searchSkills: true, writeTools: true, maxSuggestions: 2, ...options },
  };
  const tools = createTools(ctx);
  const run = async (name: string, args: object = {}) => (tools.find((tool: Tool) => tool.name === name) ?? assert.fail(name)).run(args);
  return { ctx, tools, run };
}
const common = { title: "T", rationale: "R", evidence: [2], scope: "project" };
const skill = { name: "run-tests", description: "Run the tests here.", why_not_code: "Reading failures takes judgment.", body: "Run `pnpm test` from the package folder, because the root has no test script. Then check the output." };

test("suggestions need evidence, stay under the limit, and respect a no", async (t) => {
  const { ctx, run } = reviewer(t);
  await assert.rejects(run("suggest_restore", { item_id: "skill:deploy", ...common, evidence: [] }), /evidence/);
  await assert.rejects(run("suggest_restore", { item_id: "skill:deploy", ...common, evidence: [9] }), /between 1 and 2/);
  await assert.rejects(run("suggest_restore", { item_id: "skill:nope", ...common }), /not a stripped item/);
  await run("suggest_restore", { item_id: "skill:deploy", ...common });
  await assert.rejects(run("suggest_restore", { item_id: "skill:deploy", ...common }), /Already waiting/);
  reject(ctx.project, loadSuggestions(ctx.project)[0]!, "never use it");
  await assert.rejects(run("suggest_restore", { item_id: "skill:deploy", ...common }), /never use it/);
  await run("suggest_instructions", { text: "## A\nx", ...common });
  await run("suggest_instructions", { text: "## B\nx", ...common });
  await assert.rejects(run("suggest_instructions", { text: "## C\nx", ...common }), /Limit of 2/);
});

test("suggestions are listed in the order they were made, however fast", async (t) => {
  const { ctx, run } = reviewer(t, { maxSuggestions: 20 });
  const titles = Array.from({ length: 20 }, (_, i) => `T${i}`);
  for (const title of titles) await run("suggest_instructions", { ...common, title, text: `## ${title}\nx` });
  assert.deepEqual(loadSuggestions(ctx.project).map((entry) => entry.title), titles);
});

test("either kind of evidence is enough, and the schemas say so", (t) => {
  for (const { name, inputSchema } of reviewer(t).tools) {
    assert.ok(!inputSchema.required.some((key: string) => /evidence/.test(key)), name);
  }
});

test("a restored section is named after its whole heading", (t) => {
  const { ctx } = reviewer(t);
  const source = path.join(ctx.project.root, "CLAUDE.md");
  const restore = (heading: string) => restoreItem(ctx.project, { id: "x", kind: "instructions", name: `${source}${heading}`, source }, "project", "## x\ny");
  assert.deepEqual(["#CI/CD", "#Our C# code", ""].map(restore), ["instructions:ci-cd", "instructions:our-c-code", "instructions:claude"]);
});

test("something already accepted is not raised again, even after an edit", async (t) => {
  const { ctx, run } = reviewer(t);
  await run("suggest_restore", { item_id: "skill:deploy", ...common });
  accept(ctx.project, loadSuggestions(ctx.project)[0]!, "project");
  await assert.rejects(run("suggest_restore", { item_id: "skill:deploy", ...common }), /already accepted/);
});

test("a new skill needs the guide, a valid name and safe files", async (t) => {
  const { ctx, run } = reviewer(t);
  await assert.rejects(run("suggest_new_skill", { ...skill, ...common }), /skill_writing_guide/);
  assert.match(await run("skill_writing_guide"), /Writing a skill/);
  await assert.rejects(run("suggest_new_skill", { ...skill, ...common }), /flow_to_code_guide/);
  assert.match(await run("flow_to_code_guide"), /highest rung/);
  await assert.rejects(run("suggest_new_skill", { ...skill, ...common, why_not_code: "" }), /propose a tool instead/);
  await assert.rejects(run("suggest_new_skill", { ...skill, ...common, name: "../x" }), /lowercase/);
  await assert.rejects(run("suggest_new_skill", { ...skill, ...common, files: [{ path: "../../x", contents: "" }] }), /Unsafe/);
  await run("suggest_new_skill", { ...skill, ...common, files: [{ path: "references/a.md", contents: "a" }] });
  const dir = filesDir(ctx.project, loadSuggestions(ctx.project)[0]!.id);
  assert.equal(frontmatter(fs.readFileSync(path.join(dir, "SKILL.md"), "utf8")).data.name, "run-tests");
  assert.ok(fs.existsSync(path.join(dir, "references/a.md")));
});

test("MCP suggestions carry variable names, never values", async (t) => {
  const { run } = reviewer(t);
  await assert.rejects(run("suggest_mcp", { name: "x", command: "x", env: ["KEY=abc"], ...common }), /names/);
  await assert.rejects(run("suggest_mcp", { name: "x", url: "http://x", ...common }), /https/);
  await run("suggest_mcp", { name: "x", command: "npx", args: ["x"], env: ["X_KEY"], ...common });
});

test("published skills are saved exactly as they were read", async (t) => {
  let body = "---\nname: demo\ndescription: Demo\n---\nfirst";
  const server = createServer((request, response) => {
    response.end(JSON.stringify(request.url!.startsWith("/api/search")
      ? { skills: ["demo", "evil", "twice"].map((name) => ({ id: `o/r/${name}`, name, installs: 5 })) }
      : request.url!.endsWith("/twice") ? { files: [{ path: "SKILL.md", contents: body }, { path: "skill.md", contents: "other" }] }
        : request.url!.endsWith("/evil") ? { files: [{ path: "SKILL.md", contents: "x" }, { path: "../../evil", contents: "x" }] }
        : { files: [{ path: "SKILL.md", contents: body }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  process.env.SHED_SKILLS_API = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(() => delete process.env.SHED_SKILLS_API);

  const { ctx, run } = reviewer(t);
  await assert.rejects(run("read_skill", { id: "o/r/demo" }), /search_skills first/);
  assert.match(await run("search_skills", { query: "demo" }), /o\/r\/demo \(5 installs\)/);
  await run("skill_writing_guide");
  await assert.rejects(run("suggest_published_skill", { id: "o/r/demo", ...common }), /read_skill first/);
  assert.match(await run("read_skill", { id: "o/r/demo" }), /first/);
  body = body.replace("first", "changed after review");
  await run("suggest_published_skill", { id: "o/r/demo", ...common });
  assert.match(fs.readFileSync(path.join(filesDir(ctx.project, loadSuggestions(ctx.project)[0]!.id), "SKILL.md"), "utf8"), /first$/);
  await assert.rejects(run("read_skill", { id: "o/r/evil" }), /unsafe file path/);
  await assert.rejects(run("read_skill", { id: "o/r/twice" }), /same file twice/);
  for (let i = 0; i < 4; i++) await run("search_skills", { query: "demo" });
  await assert.rejects(run("search_skills", { query: "demo" }), /Limit of 5/);
});

test("skill and tool writing and search can be turned off", (t) => {
  const names = reviewer(t, { writeSkills: false, searchSkills: false, writeTools: false }).tools.map((tool) => tool.name);
  assert.ok(!names.some((name) => /new_skill|published|search_skills|read_skill|guide|suggest_tool/.test(name)), names.join());
  assert.ok(names.includes("suggest_restore"));
});

test("items with the same name get distinct ids", (t) => {
  const box = sandbox(t);
  box.write(path.join(box.repo, ".claude/skills/deploy/SKILL.md"), "---\nname: deploy\ndescription: other\n---\nx");
  box.enter();
  const ids = inventory("claude", box.repo).filter((item) => item.name === "deploy").map((item) => item.id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every((id) => /^skill:deploy@[0-9a-f]{6}$/.test(id)));
});

const tool = {
  name: "stale-branches", description: "List branches merged more than a month ago.", usage: "[days]", language: "node", rung: "code",
  code: "const days = Number(process.argv[2] ?? 30);\nconsole.log(`older than ${days} days`);",
};

test("a folder that only starts like the config folder is not part of it", (t) => {
  const box = sandbox(t);
  const dir = path.join(box.home, ".claude-work");
  box.write(path.join(dir, "CLAUDE.md"), "# Work\n\nHi.\n");
  box.enter();
  assert.ok(inventory("claude", dir).some((item) => item.source === path.join(dir, "CLAUDE.md")));
});

test("in the home folder, what you kept stays kept", (t) => {
  const box = sandbox(t);
  box.write(path.join(box.home, ".claude/settings.json"), '{"enabledPlugins":{"a@b":true},"hooks":{"Stop":[]}}');
  box.enter();
  const ids = (cwd: string) => inventory("claude", cwd).filter((item) => item.kind === "plugin" || item.kind === "hook").map((item) => item.id);
  assert.deepEqual(ids(box.home), ["plugin:a@b", "hook:all"]);
  assert.deepEqual(ids(box.home), ids(box.repo));
});

test("a proposed tool sits on the highest rung that can do it", async (t) => {
  const { ctx, run } = reviewer(t);
  const propose = (change: object) => run("suggest_tool", { ...tool, ...common, ...change });
  await assert.rejects(propose({}), /flow_to_code_guide/);
  await run("flow_to_code_guide");
  await assert.rejects(propose({ rung: "agent" }), /code, decision, llm/);
  await assert.rejects(propose({ rung: "decision" }), /why_not_higher/);
  await assert.rejects(propose({ code: 'await fetch("https://api.typesafe.ai/v1/systemone", { method: "POST" });' }), /calls a model/);
  await assert.rejects(propose({ code: "claude -p 'summarise this for me please'", language: "bash" }), /calls a model/);
  await assert.rejects(propose({ code: "const days = ;\nconsole.log(days);" }), /does not parse/);
  await assert.rejects(propose({ code: "if true; then echo unfinished", language: "bash" }), /does not parse/);
  await assert.rejects(propose({ code: "def broken(:\n    pass  # nothing", language: "python" }), /does not parse/);
  await assert.rejects(propose({ env: ["sk-123"] }), /not values/);
  await propose({ rung: "decision", env: ["TYPESAFE_API_KEY"], why_not_higher: "Titles do not say which team owns them." });
  const [saved] = loadSuggestions(ctx.project);
  assert.match(render(ctx.project, saved!), /asks a decision model[\s\S]*Titles do not say[\s\S]*reads from your shell: TYPESAFE_API_KEY[\s\S]*could not run this/);
});

test("an accepted tool is announced and runs", async (t) => {
  const { ctx, run } = reviewer(t);
  await run("flow_to_code_guide");
  await run("suggest_tool", { ...tool, ...common });
  assert.equal(accept(ctx.project, loadSuggestions(ctx.project)[0]!, "project"), "tool:stale-branches");
  const lean = loadLean(ctx.project);
  assert.ok(leanText(lean).includes(`\`${lean.tools[0]!.entry} [days]\`: List branches merged`));
  assert.equal(execFileSync(lean.tools[0]!.entry, ["7"], { encoding: "utf8" }), "older than 7 days\n");
  assert.equal(removeLean(ctx.project, "tool:stale-branches"), "project");
  assert.equal(leanText(loadLean(ctx.project)), "");
});

test("the card shows what a restored item runs and everything it installs", async (t) => {
  const { ctx, run } = reviewer(t);
  const server = { kind: "mcp" as const, name: "docs", description: "" };
  ctx.stripped.push(
    { ...server, id: "mcp:docs", source: "/r/\x1b[2J/.mcp.json", content: '{"command":"docs-server"}' },
    { ...server, id: "mcp:bare", source: "/r/config.toml" },
  );
  fs.mkdirSync(path.join(ctx.stripped[0]!.source, "scripts"));
  fs.writeFileSync(path.join(ctx.stripped[0]!.source, "scripts/run.sh"), "");
  const card = async (item_id: string) => {
    await run("suggest_restore", { item_id, ...common });
    const suggestion = loadSuggestions(ctx.project).find((entry) => entry.status === "pending")!;
    reject(ctx.project, suggestion);
    return render(ctx.project, suggestion);
  };
  const docs = await card("mcp:docs");
  assert.match(docs, /docs-server/);
  assert.ok(!docs.includes("\x1b"));
  assert.match(await card("mcp:bare"), /cannot show what this server runs\. Read it in \/r\/config\.toml/);
  assert.match(await card("skill:deploy"), /Also installs 1 file[\s\S]*scripts\/run\.sh/);
});

test("the reviewer reads the repository and nothing else", async (t) => {
  const { ctx, run } = reviewer(t);
  const at = (file: string) => path.join(ctx.project.root, file);
  fs.writeFileSync(at("a.ts"), Array.from({ length: 3000 }, (_, i) => `const needle${i} = 1;`).join("\n"));
  fs.writeFileSync(at(".gitignore"), "secret.txt\n");
  for (const file of ["secret.txt", ".env", ".env.local"]) fs.writeFileSync(at(file), "needle hunter2");
  fs.writeFileSync(at(".env.example"), "KEY=");
  const outside = path.join(ctx.project.root, "../outside.txt");
  fs.writeFileSync(outside, "hunter2");
  fs.symlinkSync(outside, at("link.txt"));
  fs.symlinkSync(at("secret.txt"), at("inner.txt"));
  const first = await run("read_file", { path: "a.ts" });
  const next = Number(/read_file from (\d+) of 3000/.exec(first)![1]);
  assert.ok((await run("read_file", { path: "a.ts", from: next })).startsWith(`const needle${next - 1} `));
  assert.equal(await run("read_file", { path: ".env.example" }), "KEY=");
  for (const file of ["secret.txt", ".env", ".env.local", "link.txt", "inner.txt", "../outside.txt", outside, ".git/config", "."]) {
    await assert.rejects(run("read_file", { path: file }), /No such file/, file);
  }
  assert.match(await run("search_files", { pattern: "needle7 ", glob: "*.ts" }), /^a\.ts:8: const needle7 = 1;$/);
  assert.equal(await run("search_files", { pattern: "hunter2" }), "Nothing found.");
  await assert.rejects(run("search_files", { pattern: "(" }), /Could not search/);
});

test("linked sessions can be read and cited", async (t) => {
  const { ctx, run } = reviewer(t);
  assert.match(await run("list_sessions"), /s1: codex, prompted by this session, 2 turns\. Opens with: check the build/);
  assert.match(await run("read_transcript", { session: "s1" }), /it needs pnpm/);
  await assert.rejects(run("read_transcript", { session: "s9" }), /list_sessions/);
  const args = { item_id: "skill:deploy", ...common, evidence: [] };
  await assert.rejects(run("suggest_restore", { ...args, linked_evidence: ["s1:9"] }), /No turn "s1:9"/);
  await run("suggest_restore", { ...args, linked_evidence: ["s1:2"] });
  assert.deepEqual(loadSuggestions(ctx.project)[0]!.evidence, [{ session: "codex session s1 (prompted by this session)", turn: 2, quote: "it needs pnpm" }]);
  assert.match(reviewerPrompt(ctx), /another session, which you can read/);
});

test("session events are read from whatever the hook wrote", () => {
  assert.deepEqual(sessionEvents('{"session_id":"a","transcript_path":"/x/a.jsonl","hook_event_name":"SessionStart"}\n\nnot json\n{"transcript_path":"/y/1_b.jsonl"}\n'), [
    { id: "a", file: "/x/a.jsonl", ended: false }, { id: "1_b", file: "/y/1_b.jsonl", ended: true },
  ]);
});

test("worktrees of one bare clone are one project, and a submodule stays its own", (t) => {
  const box = sandbox(t);
  const at = (name: string) => path.join(box.top, name);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { stdio: "ignore" });
  git("-C", box.repo, "commit", "-q", "--allow-empty", "-m", "x");
  git("clone", "-q", "--bare", box.repo, at("clone.git"));
  for (const name of ["one", "two"]) git("-C", at("clone.git"), "worktree", "add", "-q", "-b", name, at(name));
  assert.equal(projectFor(at("one")).key, projectFor(at("two")).key);
  assert.notEqual(projectFor(at("one")).root, projectFor(at("two")).root);

  git("clone", "-q", box.repo, at("outer"));
  git("-C", at("outer"), "submodule", "add", "-q", box.repo, "inner");
  assert.match(projectFor(path.join(at("outer"), "inner")).key, /^inner-/);
});
