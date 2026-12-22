// Loaded by Pi, not by shed. Tells the watcher that a session is over, so /new counts as well as quitting.
import { appendFileSync } from "node:fs";

export default function (pi: any) {
  pi.on("session_shutdown", (event: any, ctx: any) => {
    if (event.reason === "reload") return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return; // Not saved, so there is nothing to review.
    try {
      appendFileSync(process.env.SHED_ENDED!, `${JSON.stringify({ transcript_path: file })}\n`);
    } catch {
      // The watcher is gone. Quitting must not fail because of it.
    }
  });
}
