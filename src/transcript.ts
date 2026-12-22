import * as path from "node:path";
import { isObject, readText, truncate, type Json } from "./util.ts";

export interface Turn {
  role: "user" | "assistant" | "tool";
  text: string;
  /** Assistant turns that call a tool. */
  call?: string;
  /** Tool turns: the call this answers. */
  answers?: string;
  error?: boolean;
}

export interface Transcript {
  id: string;
  cwd?: string;
  turns: Turn[];
  startedAt: number;
  lastActivity: number;
  file?: string;
  /** The session this one was spawned or forked from. */
  parent?: string;
  /** Run by another session and never spoken to by the user, so it is reviewed as part of that one. */
  subagent?: boolean;
  /** Tool inputs in full. A prompt this session gave to another one appears in here. */
  sent: string[];
  /** Session ids that came up in the conversation. */
  mentions: string[];
  /** Names that messages were addressed to. */
  addressed: string[];
}

/** Every reviewer prompt starts with this, so shed never reviews its own reviewer. */
export const REVIEWER_MARK = "[shed reviewer]";

const TOOL_TEXT = 2000;

/** A slice keeps the whole string it came from in memory. Tool input and output can be megabytes, so let go of it. */
const detach = (text: string) => structuredClone(text);

export function isReviewer(transcript: Transcript): boolean {
  return transcript.turns.some((turn) => turn.role === "user" && turn.text.includes(REVIEWER_MARK));
}

/** An unanswered tool call, or a user message with no reply yet, means the agent is still working. */
export function isBusy({ turns }: Transcript): boolean {
  const answered = new Set(turns.map((turn) => turn.answers));
  const lastUser = turns.findLastIndex((turn) => turn.role === "user");
  const pending = turns.slice(lastUser + 1).some((turn) => turn.call && !answered.has(turn.call));
  return pending || turns.at(-1)?.role !== "assistant";
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";

/** Codex and Pi put a timestamp before the id in the file name. */
export function sessionId(file: string): string {
  const name = path.basename(file, ".jsonl");
  return new RegExp(`${UUID}$`).exec(name)?.[0] ?? name;
}

export const userTurns = ({ turns }: Transcript) => turns.filter((turn) => turn.role === "user").length;

export function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isObject(content)) return typeof content.text === "string" ? content.text : JSON.stringify(content);
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : block?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

export function jsonl(file: string): Json[] {
  return (readText(file) ?? "").split("\n").flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return isObject(value) ? [value] : [];
    } catch {
      return []; // The CLI may be halfway through writing the last line.
    }
  });
}

const time = (value: unknown): number => {
  const parsed = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const SESSION_ID = new RegExp(`\\b(?:${UUID}|ses_[A-Za-z0-9]{12,})\\b`, "g");

/** Collects turns while an adapter walks its own session format. */
export class TranscriptBuilder {
  turns: Turn[] = [];
  startedAt = 0;
  lastActivity = 0;
  sent: string[] = [];
  addressed = new Set<string>();
  mentions = new Set<string>();
  private note(text: string) {
    const ids = new Set(text.match(SESSION_ID));
    if (ids.size <= 3) for (const id of ids) this.mentions.add(detach(id)); // More than that is a listing, not a conversation.
  }
  say(role: "user" | "assistant", text: string) {
    if (text.trim()) this.turns.push({ role, text: text.trim() });
    if (role === "user") this.note(text);
  }
  call(id: unknown, name: unknown, input: unknown) {
    const full = typeof input === "string" ? input : JSON.stringify(input ?? {});
    this.sent.push(full);
    this.note(full);
    if (isObject(input) && typeof input.to === "string") this.addressed.add(input.to.replace(/^@/, ""));
    this.turns.push({ role: "assistant", text: detach(truncate(`${String(name)}(${full})`, TOOL_TEXT)), call: String(id) });
  }
  result(id: unknown, output: unknown, error = false) {
    const full = blockText(output);
    this.note(full);
    this.turns.push({ role: "tool", text: detach(truncate(full, TOOL_TEXT)), answers: String(id), ...(error && { error }) });
  }
  touch(at: unknown) {
    const stamp = time(at);
    if (stamp) this.startedAt = Math.min(this.startedAt || stamp, stamp);
    this.lastActivity = Math.max(this.lastActivity, stamp);
  }
  done(id: string, extra: Partial<Transcript>): Transcript {
    const { turns, startedAt, lastActivity, sent } = this;
    return { id, turns, startedAt, lastActivity, sent, mentions: [...this.mentions], addressed: [...this.addressed], ...extra };
  }
}

/** What the reviewer pages through. Turn numbers are the evidence it has to cite. */
export function renderTurns(turns: Turn[], from: number, budget: number): { text: string; next?: number } {
  const lines: string[] = [];
  let size = 0;
  for (let n = Math.max(1, from); n <= turns.length; n++) {
    const turn = turns[n - 1]!;
    const label = turn.role === "tool" ? (turn.error ? "tool error" : "tool result") : turn.call ? "assistant calls" : turn.role;
    const line = `[${n}] ${label}: ${truncate(turn.text, 6000)}`;
    if (lines.length && size + line.length > budget) return { text: lines.join("\n\n"), next: n };
    lines.push(line);
    size += line.length;
  }
  return { text: lines.join("\n\n") || "No turns in that range." };
}
