import * as fs from "node:fs";
import type { SessionRef } from "./adapters/types.ts";
import { HARNESSES, type Harness } from "./config.ts";
import type { Locations } from "./inventory.ts";
import { adapterFor } from "./session.ts";
import { isReviewer, type Transcript } from "./transcript.ts";

export interface Link {
  harness: Harness;
  transcript: Transcript;
  /** How it relates to the session it was found from, in words the reviewer reads. */
  how: string;
  /** Whether the other session worked for this one, or this one for it. */
  role?: "delegate" | "caller";
  /** It gave the reviewed session its first prompt. */
  startedIt?: boolean;
}

const MAX_LINKS = 12;
const MAX_BYTES = 40 * 1024 * 1024;

/** Prompts travel through shell quoting and JSON escaping, so compare letters and digits only. */
const plain = (text: string) => text.replace(/\\+[nrt]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();

const TOO_SHORT = 20; // "continue" and "yes, go on" would match by chance.
const key = (text: string) => plain(text).slice(0, 200);

interface Node extends Link {
  sent: string;
  heard: string[];
}

const node = (harness: Harness, transcript: Transcript): Node => ({
  harness,
  transcript: { ...transcript, sent: [] }, // Kept once, in comparable form.
  how: "",
  sent: transcript.sent.map(plain).join("\n"),
  heard: transcript.turns.filter((turn) => turn.role === "user").map((turn) => key(turn.text)).filter((text) => text.length >= TOO_SHORT),
});

/** What `other` is to `from`, going by what each of them recorded. */
type Relation = Pick<Link, "how" | "role" | "startedIt">;

const SUBAGENT: Relation = { how: "a subagent of", role: "delegate" };

function relate(from: Node, other: Node, names: Map<string, string>): Relation | undefined {
  const [a, b] = [from.transcript, other.transcript];
  if (b.parent === a.id) return b.subagent ? SUBAGENT : { how: "branched off from" };
  if (a.parent === b.id) return { how: "the parent of", role: "caller" };
  if (other.heard.some((text) => from.sent.includes(text))) return { how: "prompted by", role: "delegate" };
  if (from.heard.some((text) => other.sent.includes(text))) {
    const opening = key(a.turns.find((turn) => turn.role === "user")?.text ?? "");
    return { how: "sent prompts to", role: "caller", startedIt: opening.length >= TOO_SHORT && other.sent.includes(opening) };
  }
  const called = (session: Transcript, by: Transcript) => by.addressed.some((to) => to === session.id || to === names.get(session.id));
  if (called(b, a)) return { how: "messaged by", role: "delegate" };
  if (called(a, b)) return { how: "sent messages to", role: "caller" };
  if (a.mentions.includes(b.id)) return { how: "mentioned by" };
  if (b.mentions.includes(a.id)) return { how: "mentions", role: "caller" };
  return undefined;
}

/**
 * Sessions the reviewed one talked to, in any CLI and any folder: its subagents, sessions it prompted or was
 * prompted by, and those same things one level further down.
 */
export function linkedSessions(harness: Harness, at: Locations, main: Transcript): { links: Link[]; left: number } {
  const root = node(harness, main);
  // The session itself is in the pool too. It is parsed already and never links to itself, so do not read it again.
  const parsed = new Map<string, Node | undefined>([[`${harness}:${main.id}`, undefined]]);
  const read = (from: Harness, ref: SessionRef): Node | undefined => {
    const id = `${from}:${ref.id}`;
    if (!parsed.has(id)) {
      let result: Node | undefined;
      try {
        if (!ref.file || fs.statSync(ref.file).size <= MAX_BYTES) {
          const transcript = adapterFor(from).transcript(ref);
          if (transcript.turns.length && !isReviewer(transcript)) result = node(from, transcript);
        }
      } catch {
        // Deleted or unreadable. The review goes ahead without it.
      }
      parsed.set(id, result);
    }
    return parsed.get(id);
  };

  // Where reading a session is slow, only look if that CLI was involved.
  const involved = HARNESSES.filter((name) => !adapterFor(name).slowReads || harness === name || root.sent.includes(name));
  const pool = involved.flatMap((name) => {
    try {
      return adapterFor(name).sessions(at, 0, true).map((ref) => ({ harness: name, ref }));
    } catch {
      return []; // Not installed.
    }
  });
  const names = new Map(HARNESSES.flatMap((name) => [...(adapterFor(name).names?.() ?? [])]));
  const active = involved.flatMap((name) => pool.filter((entry) => entry.harness === name && entry.ref.updated >= main.startedAt).slice(0, adapterFor(name).slowReads ? 8 : 40));

  const candidates = (from: Node): Node[] => {
    const wanted = new Set([...from.transcript.mentions, ...(from.transcript.parent ? [from.transcript.parent] : [])]);
    const known = pool.filter(({ ref }) => wanted.has(ref.id));
    const exported = [...wanted].filter((id) => id.startsWith("ses_") && !known.some(({ ref }) => ref.id === id)).map((id) => ({ harness: "opencode" as const, ref: { id, updated: 0 } }));
    return [...known, ...exported, ...active].flatMap((entry) => read(entry.harness, entry.ref) ?? []);
  };
  const subagents = (from: Node) =>
    (adapterFor(from.harness).subagents?.(from.transcript) ?? []).filter((entry) => entry.turns.length).map((entry) => node(from.harness, entry));

  const found: Node[] = [];
  const add = (entry: Node, relation: Relation, whom: string) => {
    if (found.some((other) => other.harness === entry.harness && other.transcript.id === entry.transcript.id)) return;
    found.push({ ...entry, ...relation, how: `${relation.how} ${whom}` });
  };
  for (const entry of candidates(root)) {
    const relation = relate(root, entry, names);
    if (relation) add(entry, relation, "this session");
  }
  const direct = [...found];
  for (const entry of subagents(root)) add(entry, SUBAGENT, "this session");
  for (const parent of direct) {
    const whom = `the ${parent.harness} session ${parent.transcript.id.slice(0, 8)}`;
    for (const entry of subagents(parent)) add(entry, SUBAGENT, whom);
    if (parent.role === "caller") continue; // What else a caller was doing is its own business.
    for (const entry of candidates(parent)) {
      const relation = relate(parent, entry, names);
      if (relation?.role === "delegate") add(entry, relation, whom);
    }
  }
  return { links: found.slice(0, MAX_LINKS), left: Math.max(0, found.length - MAX_LINKS) };
}
