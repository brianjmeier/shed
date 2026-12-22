import * as path from "node:path";
import { shedHome } from "./paths.ts";
import { isObject, readJson, writeJson, type Json } from "./util.ts";

export const HARNESSES = ["claude", "codex", "opencode", "pi"] as const;
export type Harness = (typeof HARNESSES)[number];

export const CATEGORIES = ["instructions", "skills", "commands", "agents", "plugins", "hooks", "mcps"] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_HELP: Record<Category, string> = {
  instructions: "CLAUDE.md / AGENTS.md files, rules and auto memory",
  skills: "SKILL.md folders, user and project",
  commands: "slash commands and prompt templates",
  agents: "custom subagents",
  plugins: "plugins and extensions",
  hooks: "lifecycle hooks",
  mcps: "MCP servers",
};

export interface Config {
  strip: Category[];
  /** Replaces `strip` for one harness. */
  harness: Partial<Record<Harness, { strip?: Category[] }>>;
  idleMinutes: number;
  /** Review as soon as a session ends, without waiting out the idle time. */
  reviewOnExit: boolean;
  notify: boolean;
  reviewer: {
    enabled: boolean;
    /** "same" reviews with whichever harness ran the session. */
    harness: "same" | Harness;
    model: string | null;
    writeSkills: boolean;
    searchSkills: boolean;
    /** May propose scripts that take over a flow the agent was working through by hand. */
    writeTools: boolean;
    /** Also reads subagents and other sessions the reviewed one talked to. */
    linkedSessions: boolean;
    maxSuggestions: number;
    timeoutMinutes: number;
  };
}

export const DEFAULTS: Config = {
  strip: ["instructions", "skills"],
  harness: {},
  idleMinutes: 3,
  reviewOnExit: true,
  notify: true,
  reviewer: {
    enabled: true,
    harness: "same",
    model: null,
    writeSkills: true,
    searchSkills: true,
    writeTools: true,
    linkedSessions: true,
    maxSuggestions: 3,
    timeoutMinutes: 15,
  },
};

export const isHarness = (value: unknown): value is Harness => HARNESSES.includes(value as Harness);

export const configFile = () => path.join(shedHome(), "config.json");

export function parseStrip(value: unknown): Category[] {
  const list = Array.isArray(value) ? value : String(value).split(",");
  const names = list.map((item) => String(item).trim()).filter((item) => item && item !== "none");
  for (const name of names) {
    if (!CATEGORIES.includes(name as Category)) {
      throw new Error(`Unknown strip category "${name}". Choose from: ${CATEGORIES.join(", ")} (or "none").`);
    }
  }
  return [...new Set(names)] as Category[];
}

function validate(config: Config): Config {
  config.strip = parseStrip(config.strip);
  for (const [name, entry] of Object.entries(config.harness)) {
    if (!isHarness(name)) throw new Error(`Unknown harness "${name}" in config.`);
    if (entry?.strip) entry.strip = parseStrip(entry.strip);
  }
  const { reviewer } = config;
  const positive: [string, number][] = [
    ["idleMinutes", config.idleMinutes],
    ["reviewer.maxSuggestions", reviewer.maxSuggestions],
    ["reviewer.timeoutMinutes", reviewer.timeoutMinutes],
  ];
  for (const [name, value] of positive) {
    if (typeof value !== "number" || !(value > 0)) throw new Error(`${name} must be a number above 0.`);
  }
  if (reviewer.harness !== "same" && !isHarness(reviewer.harness)) {
    throw new Error(`reviewer.harness must be "same" or one of: ${HARNESSES.join(", ")}.`);
  }
  return config;
}

/** Defaults with the user's values on top. Arrays replace here: a strip list is a choice, not an addition. */
function overlay(base: any, over: any): any {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) out[key] = overlay(out[key], value);
  return out;
}

export function loadConfig(): Config {
  return validate(overlay(structuredClone(DEFAULTS), readJson(configFile(), {})));
}

export function stripFor(config: Config, harness: Harness): Set<Category> {
  return new Set(config.harness[harness]?.strip ?? config.strip);
}

export function setConfig(key: string, raw: string): void {
  const keys = key.split(".");
  let known: any = DEFAULTS;
  const harnessStrip = keys.length === 3 && keys[0] === "harness" && isHarness(keys[1]) && keys[2] === "strip";
  if (!harnessStrip) {
    for (const part of keys) known = isObject(known) && Object.hasOwn(known, part) ? known[part] : undefined;
    if (known === undefined || isObject(known)) throw new Error(`Unknown setting "${key}". Run \`shed config\` to see them.`);
  }

  let value: unknown = raw;
  if (keys.at(-1) === "strip") value = parseStrip(raw);
  else if (typeof known === "number") value = Number(raw);
  else if (typeof known === "boolean") {
    if (raw !== "true" && raw !== "false") throw new Error(`${key} must be true or false.`);
    value = raw === "true";
  } else if (raw === "null") value = null;

  saveConfig(keys.reduceRight<unknown>((inner, part) => ({ [part]: inner }), value) as Json);
}

export function saveConfig(patch: Json): void {
  const next = overlay(readJson(configFile(), {}), patch);
  validate(overlay(structuredClone(DEFAULTS), next));
  writeJson(configFile(), next);
}
