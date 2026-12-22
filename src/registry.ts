import { isObject } from "./util.ts";

/**
 * skills.sh, through the same unauthenticated endpoints its own `skills` CLI uses. The documented v1 API
 * only accepts Vercel deployment tokens.
 */
const base = () => process.env.SHED_SKILLS_API || "https://skills.sh";

export interface FoundSkill {
  id: string;
  installs: number;
}

export interface SkillFile {
  path: string;
  contents: string;
}

const MAX_BYTES = 2_000_000;

async function get(url: string): Promise<any> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`skills.sh answered ${response.status}.`);
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error("That skill is too large to review.");
  return JSON.parse(text);
}

/** The query leaves the machine, so it stays a handful of plain words. */
export function cleanQuery(query: string): string {
  const words = query.replace(/[^\p{L}\p{N}.+#\s-]/gu, " ").split(/\s+/).filter((word) => word && word.length <= 24).slice(0, 6);
  if (!words.length) throw new Error("Search with a few plain technology or task words, such as \"playwright e2e\".");
  return words.join(" ");
}

export async function searchSkills(query: string): Promise<FoundSkill[]> {
  const data = await get(`${base()}/api/search?q=${encodeURIComponent(cleanQuery(query))}&limit=10`);
  return (Array.isArray(data.skills) ? data.skills : [])
    .filter((entry: any) => typeof entry?.id === "string")
    .map((entry: any) => ({ id: entry.id, installs: Number(entry.installs) || 0 }));
}

export function safePath(file: string): boolean {
  return file.length > 0 && !/^[\\/]|^[a-z]:|\\|\0/i.test(file) && !file.split("/").some((part) => part === ".." || part === "." || part === "" || part === ".git");
}

/** Two names that are one file on a Mac: the second would replace the first after it was read. */
export function clash(files: SkillFile[]): string | undefined {
  const seen = new Set<string>();
  return files.find((file) => seen.size === seen.add(file.path.normalize("NFC").toLowerCase()).size)?.path;
}

export async function fetchSkill(id: string): Promise<SkillFile[]> {
  if (!/^[\w.-]+\/[\w.-]+\/[\w.:-]+$/.test(id) || !safePath(id)) throw new Error('Skill ids look like "owner/repo/skill".');
  const data = await get(`${base()}/api/download/${id.split("/").map(encodeURIComponent).join("/")}`);
  const files: SkillFile[] = (Array.isArray(data.files) ? data.files : []).filter(
    (file: unknown) => isObject(file) && typeof file.path === "string" && typeof file.contents === "string",
  );
  const unsafe = files.find((file) => !safePath(file.path));
  if (unsafe) throw new Error(`Refusing this skill: it has an unsafe file path (${JSON.stringify(unsafe.path)}).`);
  const twice = clash(files);
  if (twice) throw new Error(`Refusing this skill: it has the same file twice (${JSON.stringify(twice)}).`);
  if (!files.some((file) => file.path === "SKILL.md")) throw new Error("That skill has no SKILL.md.");
  return files;
}
