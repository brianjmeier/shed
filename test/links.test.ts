import assert from "node:assert/strict";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULTS, type Harness } from "../src/config.ts";
import { locate } from "../src/inventory.ts";
import { linkedSessions } from "../src/links.ts";
import { projectFor } from "../src/paths.ts";
import { isDue, review } from "../src/review.ts";
import { adapterFor } from "../src/session.ts";
import { sandbox } from "./sandbox.ts";

const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const at = new Date().toISOString();
const lines = (rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

type Step = { user: string } | { said: string } | { call: string; input: unknown; result?: string };

function machine(t: TestContext) {
  const box = sandbox(t);
  box.enter();

  const claudeRows = (cwd: string, steps: Step[], sidechain = false) => steps.flatMap((step, i): object[] => {
    const row = (type: string, content: unknown) => ({ type, cwd, timestamp: at, isSidechain: sidechain, message: { role: type, content } });
    if ("user" in step) return [row("user", step.user)];
    if ("said" in step) return [row("assistant", [{ type: "text", text: step.said }])];
    return [row("assistant", [{ type: "tool_use", id: `t${i}`, name: step.call, input: step.input }]), row("user", [{ type: "tool_result", tool_use_id: `t${i}`, content: step.result ?? "ok" }])];
  });
  const folder = (cwd: string) => path.join(box.home, ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const here = locate(box.repo);
  const get = (harness: Harness, n: number) => {
    const adapter = adapterFor(harness);
    const ref = adapter.sessions(here, 0, true).find((entry) => entry.id === id(n));
    return adapter.transcript(ref ?? assert.fail(`no ${harness} ${n}`));
  };
  return {
    ...box, get,
    links: (harness: Harness, n: number) => linkedSessions(harness, here, get(harness, n)),
    claude: (n: number, steps: Step[], cwd = box.repo) => box.write(path.join(folder(cwd), `${id(n)}.jsonl`), lines(claudeRows(cwd, steps))),
    subagent: (n: number, name: string, steps: Step[]) => box.write(path.join(folder(box.repo), id(n), "subagents", `agent-${name}.jsonl`), lines(claudeRows(box.repo, steps, true))),
    codex: (n: number, steps: Step[], source: unknown = "cli") => box.write(path.join(box.home, `.codex/sessions/2026/12/22/rollout-2026-12-22T10-00-00-${id(n)}.jsonl`), lines([
      { timestamp: at, type: "session_meta", payload: { id: id(n), cwd: box.repo, source } },
      ...steps.flatMap((step, i): object[] => {
        const row = (payload: object) => ({ timestamp: at, type: "response_item", payload });
        if ("user" in step) return [row({ type: "message", role: "user", content: [{ type: "input_text", text: step.user }] })];
        if ("said" in step) return [row({ type: "message", role: "assistant", content: [{ type: "output_text", text: step.said }] })];
        return [row({ type: "function_call", name: step.call, arguments: JSON.stringify(step.input), call_id: `c${i}` }), row({ type: "function_call_output", call_id: `c${i}`, output: step.result ?? "ok" })];
      }),
    ])),
    pi: (n: number, steps: Step[], header: object = {}) => box.write(path.join(box.home, `.pi/agent/sessions/--x--/2026_${id(n)}.jsonl`), lines([
      { type: "session", version: 3, id: id(n), timestamp: at, cwd: box.repo, ...header },
      ...steps.map((step, i) => ({ type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : null, timestamp: at, message: "user" in step ? { role: "user", content: step.user } : { role: "assistant", content: [{ type: "text", text: (step as { said: string }).said }] } })),
    ])),
  };
}
const summary = (found: ReturnType<typeof linkedSessions>) => found.links.map((link) => `${link.harness} ${link.transcript.id.replace(/-0000-.*/, "")}: ${link.how}`).sort();

test("a prompt handed to another CLI links the two, in both directions", (t) => {
  const m = machine(t);
  const prompt = 'Review the "auth" module.\nList every unchecked token, then stop.';
  m.claude(1, [{ user: "Get a second opinion on the auth module please" }, { call: "Bash", input: { command: `codex exec ${JSON.stringify(prompt)}` } }, { said: "Done." }]);
  m.codex(2, [{ user: prompt }, { said: "Two tokens." }]);
  m.codex(3, [{ user: "Something else entirely, unrelated to this" }, { said: "ok" }]);
  assert.deepEqual(summary(m.links("claude", 1)), ["codex 22222222: prompted by this session"]);
  const back = m.links("codex", 2).links;
  assert.equal(back[0]!.how, "sent prompts to this session");
  assert.equal(back[0]!.startedIt, true);
});

test("text sent to another terminal pane counts, short replies do not", (t) => {
  const m = machine(t);
  m.claude(1, [{ user: "Split this across sessions for me" }, { call: "Bash", input: { command: 'session-tools.sh send "$PANE" "Port the date helpers to Temporal and report back."' } }, { call: "Bash", input: { command: "echo yes continue" } }, { said: "Sent." }]);
  m.pi(2, [{ user: "Port the date helpers to Temporal and report back." }, { said: "Ported." }]);
  m.pi(3, [{ user: "yes continue" }, { said: "Going on." }]);
  assert.deepEqual(summary(m.links("claude", 1)), ["pi 22222222: prompted by this session"]);
});

test("subagents are linked, and those of a linked session too", (t) => {
  const m = machine(t);
  const prompt = "Migrate the billing tables to the new schema";
  m.claude(1, [{ user: "Please migrate billing for me now" }, { call: "Bash", input: { command: `codex exec '${prompt}'` } }, { said: "ok" }]);
  m.subagent(1, "abc", [{ user: "Find the callers" }, { said: "Three callers." }]);
  m.codex(2, [{ user: prompt }, { said: "Done" }]);
  m.codex(3, [{ user: "Check constraints" }, { said: "Fine" }], { subagent: { thread_spawn: { parent_thread_id: id(2), depth: 1 } } });
  assert.deepEqual(summary(m.links("claude", 1)), [
    "claude agent-abc: a subagent of this session",
    "codex 22222222: prompted by this session",
    "codex 33333333: a subagent of the codex session 22222222",
  ]);
  assert.equal(m.get("codex", 3).subagent, true);
  assert.equal(m.links("claude", 1).links.find((link) => link.transcript.id === "agent-abc")!.transcript.turns.length, 2);
});

test("messages by name, ids in passing, and forks", (t) => {
  const m = machine(t);
  const elsewhere = path.join(m.top, "other-repo");
  m.claude(1, [
    { user: "Tell the api session the schema is ready" },
    { call: "SendMessage", input: { to: "api-worker", message: "done" } },
    { call: "Bash", input: { command: "claude -p hi --output-format json" }, result: `{"session_id":"${id(3)}"}` },
    { call: "Bash", input: { command: "ls sessions" }, result: [4, 5, 6, 7].map(id).join("\n") },
    { said: "Told it." },
  ]);
  m.claude(2, [{ user: "work on the api" }, { said: "ok" }], elsewhere);
  m.claude(3, [{ user: "hi" }, { said: "hello" }]);
  for (const n of [4, 5, 6, 7]) m.claude(n, [{ user: "unrelated" }, { said: "x" }]);
  m.write(path.join(m.home, ".claude/sessions/12.json"), JSON.stringify({ pid: 12, sessionId: id(2), name: "api-worker" }));
  m.write(path.join(m.home, ".claude/sessions/13.json"), "{half");
  assert.deepEqual(summary(m.links("claude", 1)), ["claude 22222222: messaged by this session", "claude 33333333: mentioned by this session"]);

  m.pi(8, [{ user: "start" }, { said: "x" }]);
  m.pi(9, [{ user: "start over" }, { said: "y" }], { parentSession: `/home/x/2026_${id(8)}.jsonl` });
  assert.deepEqual(summary(m.links("pi", 8)), ["pi 99999999: branched off from this session"]);
  assert.deepEqual(summary(m.links("pi", 9)), ["pi 88888888: the parent of this session"]);
});

test("a session another one started is reviewed with it, until the user joins in", async (t) => {
  const m = machine(t);
  const prompt = "Review the auth module and list unchecked tokens";
  m.claude(1, [{ user: "Get a second opinion on auth please" }, { call: "Bash", input: { command: `codex exec '${prompt}'` } }, { said: "Done." }]);
  m.codex(2, [{ user: prompt }, { said: "Two." }]);
  const project = projectFor(m.repo);
  const config = structuredClone(DEFAULTS);
  assert.equal(await review("codex", m.repo, m.get("codex", 2), config, { automatic: true }), undefined);
  assert.equal(isDue(project, m.get("codex", 2)), false);
  m.codex(2, [{ user: prompt }, { said: "Two." }, { user: "fix them then" }, { said: "Fixed." }]);
  assert.equal(isDue(project, m.get("codex", 2)), true);
  assert.equal((await review("codex", m.repo, m.get("codex", 2), config, { automatic: true }))?.sessionId, id(2));
});
