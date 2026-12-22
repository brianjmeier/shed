import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Launch } from "./adapters/types.ts";
import type { Config, Harness } from "./config.ts";
import { shedHome, projectFor } from "./paths.ts";
import { adapterFor, contextFor, describe } from "./session.ts";
import { pendingSuggestions } from "./suggestions.ts";
import { plural, shortId, writeJson } from "./util.ts";
import { eventsFile, type Run, runsDir } from "./watch.ts";

const say = (text: string) => {
  if (process.stderr.isTTY) process.stderr.write(`\x1b[2mshed: ${text}\x1b[0m\n`);
};

function runInherited(command: string, launch: Launch, onStart?: (pid: number) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, launch.args, { env: { ...process.env, ...launch.env }, stdio: "inherit" });
    // The terminal already sends Ctrl-C to the whole group. shed only has to survive it.
    const ignore = () => {};
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    for (const signal of ["SIGINT", "SIGQUIT"] as const) process.on(signal, ignore);
    for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, forward);
    child.on("spawn", () => onStart?.(child.pid!));
    child.on("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new Error(`${command} is not installed or not on your PATH.`) : error));
    child.on("exit", (code, signal) => resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 0)));
  });
}

function startWatcher(file: string, run: Run): void {
  writeJson(file, run);
  const log = fs.openSync(path.join(shedHome(), "watch.log"), "a", 0o600);
  const watcher = spawn(process.execPath, [path.join(import.meta.dirname, "cli.ts"), "_watch", file], {
    cwd: run.cwd,
    detached: true,
    stdio: ["ignore", log, log],
  });
  watcher.on("error", () => {});
  watcher.unref();
  fs.closeSync(log);
}

export async function launch(harness: Harness, args: string[], config: Config, wantsReview: boolean): Promise<number> {
  const adapter = adapterFor(harness);
  const cwd = process.cwd();
  if (args[0] && adapter.passthrough.has(args[0])) return runInherited(harness, { args, env: {} });

  const project = projectFor(cwd);
  const sayWaiting = () => {
    const count = pendingSuggestions(project).length;
    if (count) say(`${plural(count, "suggestion")} waiting. Run: shed decide`);
  };
  const reviewed = wantsReview && config.reviewer.enabled && !process.env.SHED_REVIEWER;
  const runFile = path.join(runsDir(), `${shortId()}${shortId()}.json`);
  const ctx = contextFor(harness, cwd, config);
  if (reviewed) ctx.eventsFile = eventsFile(runFile);
  const plan = adapter.prepare(ctx, args);
  say(describe(ctx));
  for (const note of plan.notes) say(note);
  sayWaiting();

  const startedAt = Date.now();
  try {
    return await runInherited(harness, plan, (pid) => {
      if (reviewed) startWatcher(runFile, { harness, cwd, startedAt, pid, config });
    });
  } finally {
    adapter.after?.(ctx);
    sayWaiting();
  }
}
