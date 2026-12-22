import type { Harness } from "../config.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { opencode } from "./opencode.ts";
import { pi } from "./pi.ts";
import type { Adapter } from "./types.ts";

export const ADAPTERS: Record<Harness, Adapter> = { claude, codex, opencode, pi };
