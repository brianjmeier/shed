import type { Category } from "../config.ts";
import { CATEGORY_OF, type Draft, type Item, type Kind, type Locations } from "../inventory.ts";
import type { Lean } from "../lean.ts";
import type { Transcript } from "../transcript.ts";

export interface Context {
  at: Locations;
  strip: Set<Category>;
  items: Item[];
  lean: Lean;
  /** File the CLI should append to when a session starts or ends, for CLIs that can say so. */
  eventsFile?: string;
  /** This launch is the reviewer. It reads untrusted text, so it gets shed's own tools and nothing else. */
  reviewing?: true;
  /** Holds files generated for this harness and project. Safe to delete between sessions. */
  workDir: string;
}

export interface Launch {
  args: string[];
  /** Merged over the current environment. */
  env: Record<string, string>;
}

export interface Plan extends Launch {
  /** Things that could not be stripped or carried over, shown before launch. */
  notes: string[];
}

export interface ReviewRequest {
  prompt: string;
  /** Command that serves the reviewer's tools over MCP stdio. */
  server: { command: string; args: string[] };
  /** Its folder belongs to this one review and is deleted afterwards. */
  contextFile: string;
  /** Names of the tools that server offers. */
  tools: string[];
  model: string | null;
}

export interface SessionRef {
  id: string;
  updated: number;
  file?: string;
}

export interface Adapter {
  /** Subcommands that manage the CLI itself. They run untouched against your real config. */
  passthrough: Set<string>;
  /** Reading a session means running the CLI, so do it sparingly. */
  slowReads?: true;
  /** Plugins can supply the model or its login, so the reviewer may need them. */
  pluginsSupplyModel?: true;
  prepare(ctx: Context, userArgs: string[]): Plan;
  review(ctx: Context, request: ReviewRequest): Launch & { stdin?: string };
  /** What this CLI would load for the user, stripped or not. */
  scan(at: Locations): Draft[];
  /** Sessions in this folder, or in any folder with `anywhere`. */
  sessions(at: Locations, since: number, anywhere?: boolean): SessionRef[];
  transcript(ref: SessionRef): Transcript;
  /** Subagents kept apart from the session list. */
  subagents?(session: Transcript): Transcript[];
  /** The names of sessions that are open now, by id, where the CLI lets them message each other. */
  names?(): Map<string, string>;
  /** Runs once the CLI exits. */
  after?(ctx: Context): void;
}

export const isStripped = (ctx: Context, item: Item) => ctx.strip.has(CATEGORY_OF[item.kind]) && !ctx.lean.keep.some((entry) => entry.id === item.id);

export const strippedItems = (ctx: Context, kind?: Kind) =>
  ctx.items.filter((item) => (!kind || item.kind === kind) && isStripped(ctx, item));

export const keptItems = (ctx: Context, kind?: Kind) => ctx.items.filter((item) => (!kind || item.kind === kind) && !isStripped(ctx, item));
