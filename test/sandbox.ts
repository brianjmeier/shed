import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { HARNESSES } from "../src/config.ts";
import { writeFile as write } from "../src/util.ts";

/** What follows a flag. */
export const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1]!;

const CLI = path.join(import.meta.dirname, "../src/cli.ts");
const FAKE = path.join(import.meta.dirname, "fake-cli.ts");

const INSTRUCTIONS = "# Rules\n\nBe kind.\n\n## Commands\n\nUse pnpm, never npm.\n\n## Style\n\nTabs.\n";
const skill = (name: string) => `---\nname: ${name}\ndescription: How to ${name}\n---\n\nSteps for ${name}.\n`;

/** A throwaway home and repo with config for all four CLIs. */
export function sandbox(t: TestContext, extraEnv: Record<string, string> = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shed-test-")));
  t.after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(top, "home");
  const repo = path.join(top, "repo");
  const bin = path.join(top, "bin");
  const log = path.join(top, "log");
  for (const name of HARNESSES) {
    write(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" ${name} "$@"\n`, 0o755);
  }
  fs.mkdirSync(repo, { recursive: true });
  spawnSync("git", ["init", "-q", repo]);

  write(path.join(home, ".claude/CLAUDE.md"), INSTRUCTIONS);
  write(path.join(home, ".codex/AGENTS.md"), INSTRUCTIONS);
  write(path.join(home, ".config/opencode/AGENTS.md"), INSTRUCTIONS);
  write(path.join(home, ".pi/agent/AGENTS.md"), INSTRUCTIONS);
  for (const dir of [".claude/skills", ".codex/skills", ".config/opencode/skills", ".pi/agent/skills"]) {
    write(path.join(home, dir, "deploy/SKILL.md"), skill("deploy"));
  }
  write(path.join(home, ".agents/skills/shared/SKILL.md"), skill("shared"));
  write(path.join(repo, ".claude/skills/release/SKILL.md"), skill("release"));
  write(path.join(repo, ".agents/skills/audit/SKILL.md"), skill("audit"));
  write(path.join(repo, "AGENTS.md"), "# Repo\n\nThis is the repo.\n");

  write(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { linear: { command: "linear-mcp", env: { KEY: "s3cret" } } } }));
  write(path.join(home, ".codex/config.toml"), 'model = "x"\n[mcp_servers.linear]\ncommand = "linear-mcp"\n[mcp_servers.linear.env]\nKEY = "s3cret"\n');
  write(path.join(home, ".codex/auth.json"), '{"token":"old"}', 0o600);
  write(path.join(home, ".config/git/config"), "[user]\n");
  write(path.join(home, ".config/opencode/opencode.jsonc"), '{\n // mine\n "model": "a/b",\n "instructions": ["extra.md"],\n "mcp": { "linear": { "type": "local", "command": ["linear-mcp"], "environment": { "KEY": "s3cret" } } },\n}\n');
  write(path.join(repo, "opencode.json"), '{"mcp":{"docs":{"type":"remote","url":"https://docs.example/mcp"}}}');
  write(path.join(repo, ".opencode/agents/helper.md"), "---\ndescription: helps\n---\nHelp.\n");
  write(path.join(home, ".pi/agent/mcp.json"), '{"mcpServers":{"linear":{"command":"linear-mcp","env":{"KEY":"s3cret"}}}}');

  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, FAKE_LOG: log, SHED_HOME: path.join(top, "shed"), ...extraEnv,
  };
  write(path.join(top, "shed/config.json"), JSON.stringify({ notify: false }));
  return {
    top, home, repo, write, env,
    runs: path.join(top, "shed/runs"),
    /** Point this process at the sandbox, for tests that call functions instead of the CLI. */
    enter() {
      const saved = process.env;
      t.after(() => { process.env = saved; });
      process.env = { ...env };
    },
    shed(...args: string[]) {
      const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: "utf8", timeout: 30_000 });
      return { code: result.status, out: result.stdout, err: result.stderr };
    },
    /** Like `shed`, without waiting for it. Stopped when the test ends. */
    start(...args: string[]) {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env, stdio: "ignore" });
      t.after(() => child.kill());
      return child;
    },
    call: (name: string) => JSON.parse(fs.readFileSync(path.join(log, `${name}.json`), "utf8")) as {
      args: string[]; cwd: string; env: Record<string, string>; stdin: string; codexHome: string[]; codexConfig: string; opencodeHome: string[]; opencodeConfig: any;
    },
    /** Everything the user owns, to prove shed did not change it. */
    snapshot() {
      const out: Record<string, string> = {};
      for (const base of [home, repo]) {
        for (const entry of fs.readdirSync(base, { recursive: true, withFileTypes: true })) {
          const file = path.join(entry.parentPath, entry.name);
          if (entry.isFile() && !/\/(\.git|sessions|projects)\/|opencode-session/.test(file)) out[file] = fs.readFileSync(file, "utf8");
        }
      }
      return out;
    },
  };
}

export type Sandbox = ReturnType<typeof sandbox>;
