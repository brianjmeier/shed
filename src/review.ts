import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { keptItems } from "./adapters/types.ts";
import type { Config, Harness } from "./config.ts";
import { itemText, locate } from "./inventory.ts";
import { leanEntries } from "./lean.ts";
import { linkedSessions, type Link } from "./links.ts";
import { projectFor, type Project } from "./paths.ts";
import { reviewerPrompt } from "./reviewer/prompt.ts";
import { createTools, summaryFile, type ReviewContext } from "./reviewer/tools.ts";
import { adapterFor, contextFor, missingItems, reviewerContext } from "./session.ts";
import { loadSuggestions } from "./suggestions.ts";
import { userTurns, type Transcript } from "./transcript.ts";
import { listDir, pidAlive, readJson, readText, sameDir, shortId, writeJson } from "./util.ts";

export interface ReviewRecord {
  id: string;
  harness: Harness;
  sessionId: string;
  startedAt: string;
  finishedAt: string;
  verdict?: string;
  summary?: string;
  suggestions: string[];
  error?: string;
}

type Reviewed = Record<string, { turns: number; userTurns: number; at: string }>;

const reviewedFile = (project: Project) => path.join(project.dir, "reviewed.json");

export const lastReviewed = (project: Project, sessionId: string) => readJson<Reviewed>(reviewedFile(project), {})[sessionId];

/** A session is due again only once the user has said something new. One that got no answer has nothing to show. */
export function isDue(project: Project, transcript: Transcript): boolean {
  return transcript.turns.some((turn) => turn.role === "assistant") && userTurns(transcript) > (lastReviewed(project, transcript.id)?.userTurns ?? 0);
}

export function loadReviews(project: Project): ReviewRecord[] {
  return listDir(path.join(project.dir, "reviews")).flatMap((entry) =>
    readJson<ReviewRecord | null>(path.join(project.dir, "reviews", entry.name, "review.json"), null) ?? []);
}

/** Two terminals in one project each run a watcher. Only one of them may review a session. */
function lock(project: Project, sessionId: string): (() => void) | undefined {
  const file = path.join(project.dir, "locks", sessionId.replace(/[^\w.-]/g, "_"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      return () => fs.rmSync(file, { force: true });
    } catch {
      if (pidAlive(Number(readText(file)) || -1)) return undefined;
      fs.rmSync(file, { force: true });
    }
  }
  return undefined;
}

function markReviewed(project: Project, transcript: Transcript): void {
  writeJson(reviewedFile(project), {
    ...readJson<Reviewed>(reviewedFile(project), {}),
    [transcript.id]: { turns: transcript.turns.length, userTurns: userTurns(transcript), at: new Date().toISOString() },
  });
}

/** Keys a proposed tool could rely on. Only the names are passed on. */
const MODEL_KEYS = [
  "TYPESAFE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY",
  "AI_GATEWAY_API_KEY", "CLOUDFLARE_API_KEY", "OPENCODE_API_KEY", "BASETEN_API_KEY",
];

type Linked = ReturnType<typeof linkedSessions>;

export function buildReviewContext(harness: Harness, cwd: string, transcript: Transcript, config: Config, dir: string, linked: Linked): ReviewContext {
  const project = projectFor(cwd);
  const ctx = contextFor(harness, cwd, config);
  return {
    dir,
    project,
    sessionId: transcript.id,
    turns: transcript.turns,
    linked: linked.links.map(({ harness: name, transcript: other, how }, i) => ({ label: `s${i + 1}`, harness: name, how, cwd: other.cwd, turns: other.turns })),
    linkedLeftOut: linked.left,
    modelKeys: MODEL_KEYS.filter((name) => process.env[name]),
    alreadyReviewed: lastReviewed(project, transcript.id)?.turns ?? 0,
    active: [
      ...leanEntries(ctx.lean).map(({ id, description, text }) => ({ id, description, text })),
      ...keptItems(ctx).map((item) => ({ id: item.id, description: item.description, text: itemText(item) })),
    ],
    stripped: missingItems(ctx).map(({ raw: _raw, ...item }) => item),
    options: config.reviewer,
  };
}

/** A one-prompt session that another session here started is covered by that one's review. */
const coveredBy = (links: Link[], transcript: Transcript, cwd: string) =>
  links.find((link) => link.startedIt && userTurns(transcript) <= 1 && sameDir(link.transcript.cwd, cwd));

/** Resolves to nothing when another watcher holds the lock, or an automatic review turned out not to be needed. */
export async function review(harness: Harness, cwd: string, transcript: Transcript, config: Config, options: { automatic?: boolean } = {}): Promise<ReviewRecord | undefined> {
  const project = projectFor(cwd);
  const unlock = lock(project, transcript.id);
  if (!unlock) return undefined;
  const startedAt = new Date().toISOString();
  const id = `${startedAt.replace(/[:.]/g, "-")}-${shortId()}`;
  const dir = path.join(project.dir, "reviews", id);
  const work = path.join(dir, "work");
  const contextFile = path.join(work, "context.json");
  try {
    if (options.automatic && !isDue(project, transcript)) return undefined; // Reviewed while we were getting here.
    const linked = config.reviewer.linkedSessions ? linkedSessions(harness, locate(cwd), transcript) : { links: [], left: 0 };
    if (options.automatic && coveredBy(linked.links, transcript, cwd)) {
      markReviewed(project, transcript);
      return undefined;
    }
    const context = buildReviewContext(harness, cwd, transcript, config, dir, linked);
    writeJson(contextFile, context, 0o600);
    const reviewer = config.reviewer.harness === "same" ? harness : config.reviewer.harness;
    const error = await runReviewer(reviewer, cwd, config, context, contextFile);

    const summary = readJson<{ verdict?: string; summary?: string }>(summaryFile(dir), {});
    const record: ReviewRecord = {
      id,
      harness,
      sessionId: transcript.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...summary,
      suggestions: loadSuggestions(project).filter((s) => s.sessionId === transcript.id && s.createdAt >= startedAt).map((s) => s.id),
      // Finishing properly matters more than the exit code.
      ...(!summary.summary && { error: error ?? "The reviewer stopped without finishing its review." }),
    };
    writeJson(path.join(dir, "review.json"), record);
    // Recorded after failures as well, so a broken setup costs one attempt per user message and not a loop.
    markReviewed(project, transcript);
    return record;
  } finally {
    fs.rmSync(work, { recursive: true, force: true }); // It holds copies of the conversation and of config files.
    unlock();
  }
}

async function runReviewer(harness: Harness, cwd: string, config: Config, context: ReviewContext, contextFile: string): Promise<string | undefined> {
  const adapter = adapterFor(harness);
  const ctx = reviewerContext(harness, cwd, config);
  const cli = path.join(import.meta.dirname, "cli.ts");
  const launch = adapter.review(ctx, {
    prompt: reviewerPrompt(context),
    server: { command: process.execPath, args: [cli, "_serve", contextFile] },
    contextFile,
    tools: createTools(context).map((tool) => tool.name),
    model: config.reviewer.model,
  });
  const logFile = path.join(context.dir, "log.txt");
  const log = fs.openSync(logFile, "a", 0o600);
  try {
    return await new Promise((resolve) => {
      const child = spawn(harness, launch.args, {
        cwd,
        env: { ...process.env, ...launch.env, SHED_REVIEWER: "1" },
        stdio: ["pipe", log, log],
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      }, config.reviewer.timeoutMinutes * 60_000);
      const done = (error?: string) => {
        clearTimeout(timer);
        resolve(error);
      };
      child.on("error", (error: NodeJS.ErrnoException) => done(error.code === "ENOENT" ? `${harness} is not installed.` : error.message));
      child.on("close", (code) => done(timedOut ? `Timed out after ${config.reviewer.timeoutMinutes} minutes.` : code ? `${harness} exited with code ${code}. See ${logFile}` : undefined));
      child.stdin!.on("error", () => {}); // It may exit before reading the prompt.
      child.stdin!.end(launch.stdin ?? "");
    });
  } finally {
    fs.closeSync(log);
    adapter.after?.(ctx);
  }
}
