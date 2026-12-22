import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { HARNESSES } from "../src/config.ts";
import { sandbox, value } from "./sandbox.ts";

const overrides = (args: string[]) => args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));

test("claude: strips instructions and skills, keeps MCP servers", (t) => {
  const box = sandbox(t);
  const before = box.snapshot();
  assert.equal(box.shed("--no-review", "claude", "--resume", "fix it").code, 0);
  const { args, env } = box.call("claude");
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
  assert.deepEqual(JSON.parse(value(args, "--settings")).skillOverrides, { deploy: "off", release: "off" });
  assert.ok(!args.includes("--strict-mcp-config") && !args.includes("--mcp-config"));
  assert.deepEqual(args.slice(-2), ["--resume", "fix it"]);
  assert.deepEqual(box.snapshot(), before);
});

test("claude: the user's own --settings survive", (t) => {
  const box = sandbox(t);
  box.shed("--no-review", "claude", "--settings", '{"model":"opus","skillOverrides":{"mine":"on"}}', "hi");
  const { args } = box.call("claude");
  assert.equal(args.filter((arg) => arg === "--settings").length, 1);
  const settings = JSON.parse(value(args, "--settings"));
  assert.equal(settings.model, "opus");
  assert.deepEqual(settings.skillOverrides, { mine: "on", deploy: "off", release: "off" });
  assert.equal(args.at(-1), "hi");
});

test("codex: runs from a home without AGENTS.md or skills, and disables the rest", (t) => {
  const box = sandbox(t);
  const before = box.snapshot();
  assert.equal(box.shed("--no-review", "codex", "exec", "hi").code, 0);
  const { args, env, codexHome } = box.call("codex");
  assert.ok(codexHome.includes("config.toml") && codexHome.includes("auth.json"));
  assert.ok(!codexHome.some((file) => /AGENTS|skills/.test(file)), codexHome.join());
  assert.equal(env.CODEX_SQLITE_HOME, path.join(box.home, ".codex"));
  const set = overrides(args);
  assert.ok(set.includes("project_doc_max_bytes=0"));
  const skills = set.find((entry) => entry.startsWith("skills.config="))!;
  for (const file of [path.join(box.home, ".agents/skills/shared/SKILL.md"), path.join(box.repo, ".agents/skills/audit/SKILL.md")]) {
    assert.ok(skills.includes(`{"path" = ${JSON.stringify(file)}, "enabled" = false}`), skills);
  }
  assert.ok(!set.some((entry) => entry.startsWith("mcp_servers")));
  assert.deepEqual(args.slice(-2), ["exec", "hi"]);
  assert.deepEqual(box.snapshot(), before);
  assert.ok(fs.existsSync(path.join(box.home, ".codex/sessions/2026/12/22/rollout-1.jsonl")), "sessions stay in the real home");
});

test("opencode: one merged config without instructions or skills", (t) => {
  const box = sandbox(t);
  const before = box.snapshot();
  assert.equal(box.shed("--no-review", "opencode").code, 0);
  const { args, env, opencodeHome, opencodeConfig: config } = box.call("opencode");
  assert.deepEqual(args, []);
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, "1");
  assert.ok(fs.existsSync(path.join(env.XDG_CONFIG_HOME!, "git/config")), "other tools still find their config");
  assert.ok(!opencodeHome.some((file) => /AGENTS|skills/.test(file)), opencodeHome.join());
  assert.ok(opencodeHome.includes("agents/helper.md"));
  assert.equal(config.model, "a/b");
  assert.deepEqual(Object.keys(config.mcp).sort(), ["docs", "linear"]);
  assert.equal(config.instructions, undefined);
  assert.deepEqual(config.permission.skill, { deploy: "deny", shared: "deny", release: "deny", audit: "deny" });
  assert.deepEqual(box.snapshot(), before);
});

test("opencode: plugins are stripped by name, and the ones you keep still resolve", (t) => {
  const box = sandbox(t);
  box.write(path.join(box.repo, "opencode.json"), JSON.stringify({ plugin: ["./a.js", "lib/a.js", ["./b.js", { x: 1 }], { path: "./c.js" }] }));
  const plugins = () => {
    assert.equal(box.shed("--no-review", "--strip", "plugins", "opencode").code, 0);
    return box.call("opencode").opencodeConfig.plugin;
  };
  assert.deepEqual(plugins(), []);
  for (const name of ["./b.js", "./c.js"]) assert.equal(box.shed("restore", "opencode", `plugin:${name}`).code, 0);
  assert.deepEqual(plugins(), [[path.join(box.repo, "b.js"), { x: 1 }], { path: path.join(box.repo, "c.js") }]);
});

test("opencode: an empty config file is fine, and restoring one of two same-named entries is enough", (t) => {
  const box = sandbox(t);
  box.write(path.join(box.repo, "opencode.jsonc"), "");
  box.write(path.join(box.repo, "opencode.json"), '{"plugin":["foo"]}');
  box.write(path.join(box.repo, ".opencode/opencode.json"), '{"plugin":["foo"]}');
  const ids = box.shed("--strip", "plugins", "plan", "opencode").out.match(/plugin:foo\S*/g)!;
  assert.equal(ids.length, 2);
  assert.equal(box.shed("restore", "opencode", ids[0]!).code, 0);
  assert.equal(box.shed("--no-review", "--strip", "plugins", "opencode").code, 0);
  assert.ok(box.call("opencode").opencodeConfig.plugin.includes("foo"));
});

test("opencode 2: uses a private server so the shared one is left alone", (t) => {
  const box = sandbox(t, { FAKE_OPENCODE_VERSION: "2.0.21" });
  box.shed("--no-review", "opencode", "run", "hi");
  assert.deepEqual(box.call("opencode").args, ["run", "--standalone", "hi"]);
});

test("pi: uses its own switches", (t) => {
  const box = sandbox(t);
  const before = box.snapshot();
  assert.equal(box.shed("--no-review", "pi", "hi").code, 0);
  assert.deepEqual(box.call("pi").args, ["--no-context-files", "--no-skills", "hi"]);
  assert.deepEqual(box.snapshot(), before);
});

test("mcps can be stripped too", (t) => {
  const box = sandbox(t);
  for (const name of HARNESSES) box.shed("--no-review", "--strip", "mcps", name);
  const claude = box.call("claude").args;
  assert.ok(claude.includes("--strict-mcp-config"));
  assert.deepEqual(JSON.parse(fs.readFileSync(value(claude, "--mcp-config"), "utf8")), { mcpServers: {} });
  assert.deepEqual(overrides(box.call("codex").args), ["mcp_servers.linear.enabled=false"]);
  assert.ok(box.call("codex").codexHome.includes("AGENTS.md") && box.call("codex").codexHome.includes("skills/deploy"));
  const config = box.call("opencode").opencodeConfig;
  assert.deepEqual(config.mcp, {});
  assert.deepEqual(config.instructions, [path.join(box.repo, "AGENTS.md"), path.join(box.home, ".config/opencode/extra.md")]);
  assert.ok(box.call("opencode").opencodeHome.includes("skills/deploy"));
  assert.deepEqual(box.call("pi").args, ["--no-mcp"]);
});

test("codex: files it replaces go back to the real home", (t) => {
  const box = sandbox(t);
  box.shed("--no-review", "codex");
  const { CODEX_HOME } = box.call("codex").env;
  fs.rmSync(path.join(CODEX_HOME!, "auth.json"));
  fs.writeFileSync(path.join(CODEX_HOME!, "auth.json"), '{"token":"refreshed"}', { mode: 0o600 });
  box.shed("--no-review", "codex");
  const real = path.join(box.home, ".codex/auth.json");
  assert.equal(fs.readFileSync(real, "utf8"), '{"token":"refreshed"}');
  assert.equal(fs.statSync(real).mode & 0o777, 0o600);
  assert.ok(fs.lstatSync(path.join(CODEX_HOME!, "auth.json")).isSymbolicLink());
});

test("claude: launching again leaves an open session's skills in place", (t) => {
  const box = sandbox(t);
  box.shed("restore", "claude", "skill:deploy");
  box.shed("restore", "claude", "skill:release");
  const folder = () => {
    box.shed("--no-review", "claude");
    return path.join(value(box.call("claude").args, "--plugin-dir"), "skills");
  };
  assert.deepEqual(fs.readdirSync(folder()), ["deploy", "release"]);
  const { ino } = fs.statSync(path.join(folder(), "deploy"));
  box.shed("rm", "skill:release");
  assert.deepEqual(fs.readdirSync(folder()), ["deploy"]);
  assert.equal(fs.statSync(path.join(folder(), "deploy")).ino, ino);
});

test("management subcommands reach the real config", (t) => {
  const box = sandbox(t);
  box.shed("claude", "mcp", "list");
  assert.deepEqual(box.call("claude").args, ["mcp", "list"]);
  box.shed("codex", "login");
  assert.equal(box.call("codex").env.CODEX_HOME, undefined);
});

test("passes the CLI's exit code through", (t) => {
  assert.equal(sandbox(t, { FAKE_EXIT: "7" }).shed("--no-review", "pi").code, 7);
});

test("restored items come back in every CLI", (t) => {
  const box = sandbox(t);
  assert.equal(box.shed("restore", "claude", "skill:deploy").code, 0);
  const section = `instructions:~/.claude/CLAUDE.md#Commands`;
  assert.match(box.shed("restore", "claude", section, "--global").out, /instructions:commands \(global\)/);
  for (const name of HARNESSES) box.shed("--no-review", name);

  const claude = box.call("claude").args;
  assert.match(fs.readFileSync(value(claude, "--append-system-prompt-file"), "utf8"), /^## Commands\n\nUse pnpm, never npm\.\n$/);
  assert.ok(fs.existsSync(path.join(value(claude, "--plugin-dir"), "skills/deploy/SKILL.md")));
  assert.ok(box.call("codex").codexHome.includes("skills/deploy"));
  assert.ok(overrides(box.call("codex").args).some((entry) => entry.startsWith("developer_instructions=")));
  const { opencodeHome, opencodeConfig: config } = box.call("opencode");
  assert.ok(opencodeHome.includes("skills/deploy"));
  assert.equal(config.permission.skill.deploy, undefined);
  assert.equal(config.instructions.length, 1);
  const pi = box.call("pi").args;
  assert.match(value(pi, "--skill"), /skills\/deploy$/);
  assert.ok(pi.includes("--append-system-prompt"));

  assert.equal(box.shed("rm", "skill:deploy").code, 0);
  assert.doesNotMatch(box.shed("harness").out, /skill:deploy/);
  assert.ok(fs.existsSync(path.join(box.home, ".claude/skills/deploy/SKILL.md")), "the original is untouched");
});
