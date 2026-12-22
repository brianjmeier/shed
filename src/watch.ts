import { execFile } from "node:child_process";
import { rmSync, statSync } from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionRef } from "./adapters/types.ts";
import type { Config, Harness } from "./config.ts";
import { locate } from "./inventory.ts";
import { shedHome, projectFor } from "./paths.ts";
import { isDue, review } from "./review.ts";
import { adapterFor } from "./session.ts";
import { isBusy, isReviewer, sessionId, type Transcript } from "./transcript.ts";
import { isDir, listDir, pidAlive, plural, readJson, readText } from "./util.ts";

export interface Run {
  harness: Harness;
  cwd: string;
  startedAt: number;
  /** The CLI. The watcher outlives it, to finish the reviews. */
  pid: number;
  config: Config;
}

export type Verdict = "review" | "wait" | "done";

/** `ended` is whether the session is known to be over. It cannot be busy then, however its transcript stops. */
export function judge(transcript: Transcript, due: boolean, now: number, idleMs: number, ended: boolean, reviewOnExit: boolean): Verdict {
  if (!due || transcript.subagent || isReviewer(transcript)) return "done";
  if (ended && reviewOnExit) return "review";
  if (!ended && isBusy(transcript)) return "wait";
  return now - transcript.lastActivity >= idleMs ? "review" : "wait";
}

export interface SessionEvent {
  id: string;
  file?: string;
  ended: boolean;
}

/** What the CLI reported about its sessions, from lines its own hook appended. */
export function sessionEvents(text: string): SessionEvent[] {
  return text.split("\n").flatMap((line) => {
    try {
      const { session_id, transcript_path: file, hook_event_name: name } = JSON.parse(line);
      // The file names the session the way the adapters do.
      const id = typeof file === "string" ? sessionId(file) : session_id;
      return typeof id === "string" ? [{ id, ...(typeof file === "string" && { file }), ended: name !== "SessionStart" }] : [];
    } catch {
      return [];
    }
  });
}

export const runsDir = () => path.join(shedHome(), "runs");
export const eventsFile = (runFile: string) => runFile.replace(/\.json$/, ".events");

export function loadRuns(): { file: string; run: Run }[] {
  return listDir(runsDir()).flatMap((entry) => {
    const file = path.join(runsDir(), entry.name);
    const run = entry.name.endsWith(".json") ? readJson<Run | null>(file, null) : null;
    return run ? [{ file, run }] : [];
  });
}

const TICK_MS = 1000;

export async function watch(runFile: string): Promise<void> {
  const run = readJson<Run | null>(runFile, null);
  if (!run) throw new Error(`No run at ${runFile}`);
  const adapter = adapterFor(run.harness);
  const at = locate(run.cwd);
  const project = projectFor(run.cwd);
  const { reviewOnExit } = run.config;
  const idleMs = run.config.idleMinutes * 60_000;
  const pollMs = Math.min(adapter.slowReads ? 60_000 : 15_000, Math.max(250, idleMs / 2));
  const parsed = new Map<string, { updated: number; transcript: Transcript }>();
  const read = (ref: SessionRef) => {
    const known = parsed.get(ref.id);
    if (known?.updated === ref.updated) return known.transcript;
    const transcript = adapter.transcript(ref);
    parsed.set(ref.id, { updated: ref.updated, transcript });
    return transcript;
  };

  /** When each session was reported over. One that is resumed and goes on is not over any more. */
  const endedAt = new Map<string, number>();
  /** Files of the sessions this run opened. `claude --worktree` keeps them under another folder than ours. */
  const opened = new Set<string>();
  let reported = "";
  const newEvents = () => {
    const text = readText(eventsFile(runFile)) ?? "";
    if (text === reported || !text.endsWith("\n")) return false;
    // Not the time now: a review may have kept us from looking for minutes. The CLI may still write a last line.
    const when = (statSync(eventsFile(runFile), { throwIfNoEntry: false })?.mtimeMs ?? 0) + TICK_MS;
    for (const { id, file, ended } of sessionEvents(text.slice(reported.length))) {
      if (ended) endedAt.set(id, when);
      if (file) opened.add(file);
    }
    reported = text;
    return true;
  };
  const sessions = () => {
    const here = adapter.sessions(at, run.startedAt);
    const known = new Set(here.map((ref) => ref.file));
    return [...here, ...[...opened].filter((file) => !known.has(file)).flatMap((file): SessionRef[] => {
      const updated = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      return updated >= run.startedAt ? [{ id: sessionId(file), file, updated }] : [];
    })];
  };
  /** Where a session worked, when that is another checkout of this project that is still there. */
  const placeOf = ({ cwd }: Transcript) => (cwd && isDir(cwd) && projectFor(cwd).key === project.key ? cwd : run.cwd);
  /** With the same CLI still open here in another terminal, its sessions look just like ours. Leave those to the idle time. */
  const alone = () => !loadRuns().some(({ file, run: other }) => file !== runFile && other.harness === run.harness && other.cwd === run.cwd && pidAlive(other.pid));
  const isOver = (transcript: Transcript, closed: boolean) =>
    closed || transcript.lastActivity <= (endedAt.get(transcript.id) ?? 0);

  let failures = 0;
  let wasRunning = true;
  let nextScan = 0;
  try {
    for (;;) {
      const running = pidAlive(run.pid);
      const closing = wasRunning && !running;
      wasRunning = running;
      if (closing) await sleep(Math.min(TICK_MS, pollMs)); // Let the last lines reach the disk.
      if (!newEvents() && !closing && Date.now() < nextScan) {
        await sleep(Math.min(TICK_MS, pollMs));
        continue;
      }
      nextScan = Date.now() + pollMs;

      let waiting = false;
      let soonest = Date.now() + idleMs; // Nothing can have been idle for long enough before this.
      try {
        const closed = !running && alone();
        for (const ref of sessions()) {
          if (!closed && !endedAt.has(ref.id) && Date.now() - ref.updated < idleMs) {
            if (!running) waiting = true;
            soonest = Math.min(soonest, ref.updated + idleMs);
            continue;
          }
          const transcript = read(ref);
          const verdict = judge(transcript, isDue(project, transcript), Date.now(), idleMs, isOver(transcript, closed), reviewOnExit);
          if (verdict === "wait") {
            const idleAt = transcript.lastActivity + idleMs;
            if (!running) waiting = true;
            else if (idleAt > Date.now()) soonest = Math.min(soonest, idleAt); // A busy one is not due until it is written to again.
          }
          if (verdict === "review") {
            const record = await review(run.harness, placeOf(transcript), transcript, run.config, { automatic: true });
            console.log(JSON.stringify(record ?? { skipped: transcript.id }));
            if (running && !record) waiting = true; // Another watcher may have it. Look again soon, in case that one dies.
            if (record?.suggestions.length && run.config.notify) notify(`${plural(record.suggestions.length, "suggestion")} for ${project.name}. Run: shed decide`);
          }
        }
        if (running && !waiting) nextScan = soonest;
        failures = 0;
      } catch (error) {
        console.error(error);
        if (++failures >= 5) return; // Broken, not slow. `shed review` shows the reason.
      }
      if (!running && !waiting && !failures) return;
    }
  } finally {
    rmSync(runFile, { force: true });
    rmSync(eventsFile(runFile), { force: true });
  }
}

function notify(message: string): void {
  const [command, args] = process.platform === "darwin"
    ? ["osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "shed"', "-e", "end run", message]] as const
    : ["notify-send", ["shed", message]] as const;
  execFile(command, args, () => {}); // Best effort. The next launch prints the count as well.
}
