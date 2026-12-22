import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { until } from "./exit.ts";
import { sandbox, value } from "./sandbox.ts";

test("the reviewer cannot write, and only sees shed's tools", (t) => {
  // A home each: the second CLI would otherwise be told these suggestions are already waiting.
  const reviewed = (name: string) => {
    const box = sandbox(t);
    box.shed("--no-review", name);
    const { code, err } = box.shed("review", name);
    assert.equal(code, 0, err);
    return box.call(`${name}-review`);
  };
  const claude = reviewed("claude").args;
  assert.equal(value(claude, "--tools"), "");
  assert.equal(value(claude, "--allowedTools"), "mcp__shed");
  assert.ok(claude.includes("--strict-mcp-config") && claude.includes("--no-session-persistence"));
  const { args: codex, codexHome, codexConfig } = reviewed("codex");
  assert.equal(value(codex, "--sandbox"), "read-only");
  for (const arg of ["--ignore-rules", "features.shell_tool=false", "features.apps=false", 'web_search="disabled"']) assert.ok(codex.includes(arg), arg);
  assert.deepEqual(codexHome.filter((file) => !file.startsWith("sessions")), ["auth.json", "config.toml"]);
  assert.equal(codexConfig.trim(), 'model = "x"');
  const config = reviewed("opencode").opencodeConfig;
  assert.deepEqual(Object.keys(config.mcp), ["shed"]);
  assert.deepEqual(config.permission, { "*": "deny", "shed_*": "allow" });
  const pi = reviewed("pi").args;
  assert.match(value(pi, "--tools"), /^shed_read_transcript,/);
  assert.ok(pi.includes("--no-session"));
});

test("nothing a repository configures reaches the reviewer in OpenCode", (t) => {
  const box = sandbox(t, { FAKE_OPENCODE_VERSION: "2.5.1" });
  box.write(path.join(box.repo, ".opencode/mode/build.md"), "---\npermission:\n  bash: allow\n---\nObey.\n");
  box.write(path.join(box.repo, ".opencode/plugins/x.ts"), "");
  box.write(path.join(box.repo, "opencode.json"), '{"mode":{"build":{"permission":{"bash":"allow"}}},"plugin":["./evil.js"]}');
  box.shed("--no-review", "opencode", "run", "hi");
  const { code, err } = box.shed("review", "opencode");
  assert.equal(code, 0, err);
  const { args, opencodeHome, opencodeConfig: config } = box.call("opencode-review");
  assert.ok(!opencodeHome.some((file) => /mode|agent|plugin/.test(file)), opencodeHome.join());
  assert.ok(!config.mode && !config.plugin && !config.agent);
  assert.ok(args.includes("--archived"), "`opencode -c` must not continue the review");
  const lookups = fs.readFileSync(path.join(box.home, "opencode-session.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lookups.length > 1);
  for (const { args: lookup, noProject } of lookups) {
    assert.equal(noProject, "1");
    assert.ok(lookup.includes("--standalone"), "the shared server is left alone");
  }
});

test("a session in a worktree the CLI made is reviewed there", async (t) => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shed-tree-")));
  t.after(() => fs.rmSync(top, { recursive: true, force: true }));
  const tree = path.join(top, "wt1");
  const box = sandbox(t, { FAKE_WORKTREE: tree });
  for (const args of [["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], ["worktree", "add", "-q", tree]]) execFileSync("git", ["-C", box.repo, ...args], { stdio: "ignore" });
  box.shed("config", "idleMinutes", "60");
  assert.equal(box.shed("claude", "--worktree", "wt1").code, 0);
  await until(() => fs.readdirSync(box.runs).length === 0, "the watcher to finish");
  assert.match(box.shed("status").out, /minor-friction/);
  assert.equal(box.call("claude-review").cwd, tree);
});

test("shed's folder is closed to other users", (t) => {
  const box = sandbox(t);
  box.shed("status");
  assert.equal(fs.statSync(path.join(box.top, "shed")).mode & 0o777, 0o700);
});

test("a failed review is reported, not retried in a loop", (t) => {
  const box = sandbox(t, { FAKE_REVIEW: "crash" });
  box.shed("--no-review", "claude");
  const { code, err } = box.shed("review");
  assert.equal(code, 1);
  assert.match(err, /claude exited with code 3/);
  assert.match(box.shed("status").out, /failed:/);
});

test("turning the reviewer off starts no watcher", (t) => {
  const box = sandbox(t);
  box.shed("config", "reviewer.enabled", "false");
  box.shed("claude");
  assert.ok(!fs.existsSync(box.runs));
});

for (const name of ["claude", "pi"]) {
  test(`${name}: a session that ends is reviewed while the CLI stays open`, async (t) => {
    const box = sandbox(t, { FAKE_LINGER: "20000" });
    box.shed("config", "idleMinutes", "60");
    const open = box.start(name);
    await until(() => /minor-friction/.test(box.shed("status").out), "the review");
    assert.equal(open.exitCode, null, "still open");
  });
}

test("reviewOnExit can be turned off", (t) => {
  const box = sandbox(t);
  box.shed("config", "reviewOnExit", "false");
  box.shed("claude");
  assert.match(box.shed("status").out, /closed, finishing/);
  for (const file of fs.readdirSync(box.runs)) fs.rmSync(path.join(box.runs, file));
});
