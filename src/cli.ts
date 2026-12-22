#!/usr/bin/env node
import * as fs from "node:fs";
import { createInterface, type Interface } from "node:readline/promises";
import { isStripped } from "./adapters/types.ts";
import {
  CATEGORIES, CATEGORY_HELP, configFile, HARNESSES, isHarness, loadConfig, parseStrip, saveConfig, setConfig, type Category, type Config, type Harness,
} from "./config.ts";
import { decide, headline, printable, render } from "./decide.ts";
import { CATEGORY_OF, locate } from "./inventory.ts";
import { launch } from "./launch.ts";
import { leanEntries, loadLean, removeLean } from "./lean.ts";
import { makeShedHome, projectFor, version } from "./paths.ts";
import { loadReviews, review } from "./review.ts";
import { serve } from "./reviewer/server.ts";
import { adapterFor, contextFor, describe } from "./session.ts";
import { accept, findSuggestion, loadSuggestions, pendingSuggestions, reject, restoreItem } from "./suggestions.ts";
import { isReviewer } from "./transcript.ts";
import { pidAlive, plural, shellQuote, tildify } from "./util.ts";
import { loadRuns, watch } from "./watch.ts";

const HELP = `shed — run a coding agent without your accumulated config, then add back what earns its place

  shed <harness> [args...]        Start ${HARNESSES.join(", ")}. Arguments go to the CLI unchanged.
    --strip <a,b|none>            Before the harness: strip these for one run
    --no-review                   Before the harness: do not review this run

  shed decide                     Go through waiting suggestions
  shed suggestions [--all]        List them
  shed show <id>
  shed accept <id> [--global|--project]
  shed reject <id> [reason...]

  shed harness                    What you have added back so far
  shed plan <harness> [args...]   What would be stripped, and the exact command
  shed restore <harness> <item>   Add a stripped item back yourself (--global for every project)
  shed rm <item>                  Take something back out

  shed review [harness]           Review the latest session here now
  shed status                     Reviews and watchers
  shed init                       Choose what to strip
  shed config [<key> <value>]     Show or change settings

Strip categories: ${CATEGORIES.join(", ")}`;

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

async function withPrompt<T>(use: (rl: Interface) => Promise<T>): Promise<T> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on("SIGINT", () => process.exit(130));
  try {
    return await use(rl);
  } finally {
    rl.close();
  }
}

async function init(rl: Interface): Promise<void> {
  const config = loadConfig();
  const chosen = new Set<Category>(config.strip);
  console.log("What should shed strip from your sessions? Your files are never changed.\n");
  for (;;) {
    for (const [i, name] of CATEGORIES.entries()) console.log(`  ${i + 1}. [${chosen.has(name) ? "x" : " "}] ${name.padEnd(13)} ${CATEGORY_HELP[name]}`);
    const answer = (await rl.question("\nNumbers to toggle, or Enter to continue > ")).trim();
    if (!answer) break;
    for (const part of answer.split(/[\s,]+/)) {
      const name = CATEGORIES[Number(part) - 1];
      if (name && !chosen.delete(name)) chosen.add(name);
    }
    console.log();
  }
  let idleMinutes = config.idleMinutes;
  for (;;) {
    const answer = (await rl.question(`Sessions are reviewed when you close them. Also review one left open and idle for how many minutes? [${idleMinutes}] > `)).trim();
    if (!answer) break;
    if (Number(answer) > 0) {
      idleMinutes = Number(answer);
      break;
    }
  }
  saveConfig({ strip: CATEGORIES.filter((name) => chosen.has(name)), idleMinutes });
  console.log(`\nSaved to ${tildify(configFile())}. Reviews use the same CLI and account as the session.\n`);
}

function harnessArg(name: string | undefined): Harness {
  if (!isHarness(name)) throw new Error(`Name a harness: ${HARNESSES.join(", ")}.`);
  return name;
}

function take(args: string[], flag: string): boolean {
  const at = args.indexOf(flag);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
}

function showPlan(harness: Harness, args: string[], config: Config): void {
  const ctx = contextFor(harness, process.cwd(), config);
  const plan = adapterFor(harness).prepare(ctx, args);
  for (const category of CATEGORIES) {
    const items = ctx.items.filter((item) => CATEGORY_OF[item.kind] === category);
    if (!items.length) continue;
    console.log(`\n${category}`);
    for (const item of items) console.log(`  ${isStripped(ctx, item) ? "- stripped" : "  kept    "}  ${printable(item.id)}`);
  }
  console.log(`\n${describe(ctx)}\n\nCommand:`);
  for (const [key, value] of Object.entries(plan.env)) console.log(`  ${key}=${shellQuote(value)} \\`);
  console.log(`  ${[harness, ...plan.args].map(shellQuote).join(" ")}`);
  for (const note of plan.notes) console.log(`\nNote: ${note}`);
}

function showHarness(): void {
  const lean = loadLean(projectFor(process.cwd()));
  const rows = [
    ...leanEntries(lean).map((entry) => [entry.id, entry.scope]),
    ...lean.keep.map((entry) => [entry.id, `${entry.scope}, left in place`]),
  ];
  console.log(rows.length ? rows.map(([id, scope]) => `  ${printable(id!)}  (${scope})`).join("\n") : "Nothing added back yet.");
}

function restore(args: string[]): void {
  const scope = take(args, "--global") ? "global" : "project";
  const harness = harnessArg(args.shift());
  const ctx = contextFor(harness, process.cwd(), loadConfig());
  const wanted = args.join(" ");
  if (!wanted) throw new Error(`Name an item. See them with: shed plan ${harness}`);
  // An instructions file is listed by section. Naming the file brings back all of it.
  const items = ctx.items.filter((item) => item.id === wanted || (item.kind === "instructions" && item.id.startsWith(`${wanted}#`)));
  if (!items.length) throw new Error(`No item "${wanted}". See them with: shed plan ${harness}`);
  for (const item of items) console.log(`Added ${printable(restoreItem(projectFor(process.cwd()), item, scope, item.content))} (${scope}).`);
}

async function reviewNow(args: string[]): Promise<number> {
  const config = loadConfig();
  const harnesses = args[0] ? [harnessArg(args[0])] : [...HARNESSES];
  const cwd = process.cwd();
  const at = locate(cwd);
  const latest = harnesses
    .flatMap((harness) => {
      try {
        return adapterFor(harness).sessions(at, 0).map((ref) => ({ harness, ref }));
      } catch (error) {
        if (args[0]) throw error;
        return []; // Not installed.
      }
    })
    .sort((a, b) => b.ref.updated - a.ref.updated);
  for (const { harness, ref } of latest.slice(0, 20)) {
    const transcript = adapterFor(harness).transcript(ref);
    if (!transcript.turns.length || isReviewer(transcript)) continue;
    console.log(`Reviewing ${harness} session ${ref.id} (${transcript.turns.length} turns)…`);
    const record = await review(harness, cwd, transcript, config);
    if (!record) throw new Error("Another review of this session is already running.");
    if (record.error) throw new Error(record.error);
    console.log(`\n${record.verdict}: ${printable(record.summary ?? "")}\n`);
    console.log(record.suggestions.length ? `${plural(record.suggestions.length, "suggestion")}. Run: shed decide` : "No suggestions.");
    return 0;
  }
  throw new Error("No session to review in this folder.");
}

function status(): void {
  const config = loadConfig();
  const project = projectFor(process.cwd());
  console.log(`strips ${config.strip.join(", ") || "nothing"}; reviews ${config.reviewer.enabled ? `${config.reviewOnExit ? "when a session ends, or " : ""}after ${config.idleMinutes} idle minutes` : "are off"}`);
  for (const { run } of loadRuns()) console.log(`watching ${run.harness} in ${tildify(run.cwd)}${pidAlive(run.pid) ? "" : " (closed, finishing its reviews)"}`);
  console.log("\nLatest reviews here:");
  const reviews = loadReviews(project).slice(-5);
  if (!reviews.length) console.log("  none yet");
  for (const entry of reviews) {
    console.log(`  ${entry.finishedAt.slice(0, 16).replace("T", " ")}  ${entry.harness}  ${entry.error ? `failed: ${entry.error}` : `${entry.verdict}, ${plural(entry.suggestions.length, "suggestion")}`}`);
    if (entry.summary) console.log(`    ${printable(entry.summary)}`);
  }
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  let strip: Category[] | undefined;
  let wantsReview = true;
  while (args[0] === "--strip" || args[0] === "--no-review") {
    if (args.shift() === "--strip") strip = parseStrip(args.shift() ?? "");
    else wantsReview = false;
  }
  const command = args.shift();
  const project = () => projectFor(process.cwd());
  // Read when needed: the first launch writes it.
  const config = (): Config => ({ ...loadConfig(), ...(strip && { strip, harness: {} }) });

  if (command && !/^(help|--help|-h|--version)$/.test(command)) makeShedHome();
  if (isHarness(command)) {
    if (!fs.existsSync(configFile()) && interactive()) await withPrompt(init);
    return launch(command, args, config(), wantsReview);
  }
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    case "--version":
      console.log(version());
      return 0;
    case "init":
      await withPrompt(init);
      return 0;
    case "plan":
      showPlan(harnessArg(args.shift()), args, config());
      return 0;
    case "harness":
      showHarness();
      return 0;
    case "restore":
      restore(args);
      return 0;
    case "rm": {
      const ref = args.join(" ");
      const scope = removeLean(project(), ref);
      if (!scope) throw new Error(`"${ref}" is not in the lean harness. See: shed harness`);
      console.log(`Removed ${ref} (${scope}).`);
      return 0;
    }
    case "decide":
      if (!interactive()) throw new Error("shed decide needs a terminal. Use: shed suggestions, shed show, shed accept, shed reject.");
      await withPrompt((rl) => decide(project(), rl));
      return 0;
    case "suggestions": {
      const all = args.includes("--all");
      const rows = (all ? loadSuggestions : pendingSuggestions)(project());
      for (const entry of rows) console.log(`${entry.id}  ${all ? `${entry.status.padEnd(8)}  ` : ""}${printable(entry.title)}  (${printable(headline(entry))})`);
      if (!rows.length) console.log("Nothing waiting.");
      return 0;
    }
    case "show":
      console.log(render(project(), findSuggestion(project(), args[0] ?? "")));
      return 0;
    case "accept": {
      const scope = take(args, "--global") ? "global" : take(args, "--project") ? "project" : undefined;
      const ref = accept(project(), findSuggestion(project(), args[0] ?? ""), scope);
      console.log(`Added ${printable(ref)}. It loads from your next session.`);
      return 0;
    }
    case "reject":
      reject(project(), findSuggestion(project(), args[0] ?? ""), args.slice(1).join(" ") || undefined);
      console.log("Rejected.");
      return 0;
    case "review":
      return reviewNow(args);
    case "status":
      status();
      return 0;
    case "config":
      if (args[0] === "get") args.shift();
      if (args[0] === "set") args.shift();
      if (args.length >= 2) setConfig(args[0]!, args.slice(1).join(" "));
      else if (args.length === 1) throw new Error("Give a value as well: shed config <key> <value>");
      console.log(JSON.stringify(loadConfig(), null, 2));
      return 0;
    case "_watch":
      await watch(args[0]!);
      return 0;
    case "_serve":
      await serve(args[0]!);
      return 0;
    default:
      throw new Error(`Unknown command "${command}". Run: shed help`);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: Error) => {
    console.error(`shed: ${error.message}`);
    process.exitCode = 1;
  },
);
