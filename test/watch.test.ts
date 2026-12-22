// Apart from review.test.ts because these mostly sleep, and test files run side by side.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { until } from "./exit.ts";
import { sandbox } from "./sandbox.ts";

test("with the same CLI open twice in a folder, a closed one does not get the other's session reviewed early", async (t) => {
  const box = sandbox(t);
  box.shed("--no-review", "codex");
  const open = spawn("sleep", ["30"]);
  t.after(() => open.kill());
  const config = JSON.parse(box.shed("config").out);
  const run = { harness: "codex", cwd: box.repo, startedAt: 0, config };
  box.write(path.join(box.runs, "other.json"), JSON.stringify({ ...run, pid: open.pid }));
  const closed = path.join(box.runs, "closed.json");
  box.write(closed, JSON.stringify({ ...run, pid: 2 ** 30 }));
  box.start("_watch", closed);
  await sleep(3000);
  assert.match(box.shed("status").out, /none yet/);
  assert.ok(fs.existsSync(closed), "still waiting for it to go idle");
});

test("the watcher waits for an open session to go idle", async (t) => {
  const box = sandbox(t);
  box.shed("config", "idleMinutes", "0.02");
  box.shed("--no-review", "claude"); // Only to get a transcript.
  const projects = path.join(box.home, ".claude/projects");
  const file = path.join(projects, fs.readdirSync(projects)[0]!, "s1.jsonl");
  const answer = fs.readFileSync(file, "utf8").trim().split("\n");
  fs.writeFileSync(file, `${answer.slice(0, 3).join("\n")}\n`); // Ends on an unanswered tool call.
  const open = spawn("sleep", ["30"]);
  t.after(() => open.kill());
  const run = path.join(box.runs, "x.json");
  const config = JSON.parse(box.shed("config").out);
  box.write(run, JSON.stringify({ harness: "claude", cwd: box.repo, startedAt: 0, pid: open.pid, config }));
  box.start("_watch", run);
  await sleep(2500);
  assert.match(box.shed("status").out, /none yet/, "a running tool call is not idle");
  fs.writeFileSync(file, `${answer.join("\n")}\n`);
  await until(() => /minor-friction/.test(box.shed("status").out), "the review");
  assert.ok(fs.existsSync(run), "keeps watching while the session is open");
});
