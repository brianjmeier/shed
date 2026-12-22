import * as path from "node:path";
import { ADAPTERS } from "./adapters/index.ts";
import { strippedItems, type Context } from "./adapters/types.ts";
import { CATEGORIES, stripFor, type Category, type Config, type Harness } from "./config.ts";
import { CATEGORY_OF, locate, withIds, type Item } from "./inventory.ts";
import { emptyLean, loadLean } from "./lean.ts";
import { shedHome, projectFor } from "./paths.ts";
import { plural } from "./util.ts";

export const adapterFor = (harness: Harness) => ADAPTERS[harness];

export const inventory = (harness: Harness, cwd: string): Item[] => withIds(adapterFor(harness).scan(locate(cwd)));

export function contextFor(harness: Harness, cwd: string, config: Config): Context {
  const project = projectFor(cwd);
  return {
    at: locate(cwd),
    strip: stripFor(config, harness),
    items: inventory(harness, cwd),
    lean: loadLean(project),
    workDir: path.join(shedHome(), "work", `${harness}-${project.key}`),
  };
}

/** The reviewer runs bare. It reads the user's config and the repository as data, through its tools, instead of following them. */
export function reviewerContext(harness: Harness, cwd: string, config: Config): Context {
  const ctx = contextFor(harness, cwd, config);
  const strip = new Set<Category>(CATEGORIES);
  if (adapterFor(harness).pluginsSupplyModel && !ctx.strip.has("plugins")) strip.delete("plugins");
  return { ...ctx, strip, lean: emptyLean(), reviewing: true, workDir: `${ctx.workDir}-reviewer` };
}

/** Stripped, and not already back as a copy in the lean harness. */
export function missingItems(ctx: Context): Item[] {
  const skills = new Set(ctx.lean.skills.map((skill) => skill.name));
  const texts = new Set(ctx.lean.instructions.map((entry) => entry.text));
  return strippedItems(ctx).filter((item) => {
    if (item.kind === "skill") return !skills.has(item.name);
    return item.kind !== "instructions" || !texts.has((item.content ?? "").trim());
  });
}

export function describe(ctx: Context): string {
  const counts = CATEGORIES.flatMap((category) => {
    const found = strippedItems(ctx).filter((item) => CATEGORY_OF[item.kind] === category);
    const units = category === "instructions" ? new Set(found.map((item) => item.source)).size : found.length;
    return units ? [plural(units, category === "instructions" ? "instruction file" : category.slice(0, -1))] : [];
  });
  const lean = Object.values(ctx.lean).flat().length;
  return `stripped ${counts.join(", ") || "nothing"}; ${lean} added back`;
}
