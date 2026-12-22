import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sandbox, type Sandbox } from "./sandbox.ts";

export async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await sleep(100);
  }
  assert.fail(`Timed out waiting for ${what}`);
}

const pending = (box: Sandbox) => box.shed("suggestions").out.split("\n").filter((line) => /^[0-9a-f]{6} /.test(line));

/** Launch, close, get reviewed, decide. The idle time is far too long to be what triggers it. One test file per CLI, so they run side by side. */
export async function exitReview(t: TestContext, name: string) {
  const box = sandbox(t);
  box.shed("config", "idleMinutes", "60");
  assert.equal(box.shed(name).code, 0);
  await until(() => fs.existsSync(box.runs) && fs.readdirSync(box.runs).length === 0, "the watcher to finish");

  const status = box.shed("status").out;
  assert.match(status, /minor-friction, 2 suggestions/, status + fs.readFileSync(path.join(box.top, "shed/watch.log"), "utf8"));
  const reviewer = box.call(`${name}-review`);
  const prompt = reviewer.stdin || reviewer.args.at(-1)!;
  assert.match(prompt, /^\[shed reviewer\]/);
  assert.ok(!JSON.stringify(reviewer).includes("s3cret"));

  const [first, second] = pending(box);
  assert.match(first!, /Restore your instructions/);
  assert.match(box.shed("show", first!.slice(0, 6)).out, /Use pnpm, never npm\./);
  assert.equal(box.shed("accept", first!.slice(0, 6)).code, 0);
  assert.equal(box.shed("reject", second!.slice(0, 6), "too", "niche").code, 0);
  assert.equal(pending(box).length, 0);
  assert.match(box.shed("harness").out, /instructions:commands {2}\(project\)/);

  const left = fs.readdirSync(path.join(box.top, "shed/projects"), { recursive: true }).filter((file) => /reviews.*(work|context|opencode|mcp)/.test(String(file)));
  assert.deepEqual(left, [], "copies of the transcript and config are removed after the review");
}
