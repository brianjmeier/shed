// Loaded by Pi, not by shed. Adds the MCP servers accepted in shed to this session.
import { readFileSync } from "node:fs";

export default function (pi: any) {
  const servers = JSON.parse(readFileSync(process.env.SHED_PI_MCP!, "utf8"));
  if (typeof pi.registerMcpServer !== "function") {
    console.error("shed: this version of Pi cannot add MCP servers from an extension, so yours were skipped.");
    return;
  }
  for (const { name, def } of servers) {
    const env = Object.fromEntries((def.env ?? []).map((key: string) => [key, process.env[key] ?? ""]));
    pi.registerMcpServer(name, def.url ? { url: def.url } : { command: def.command, args: def.args ?? [], env });
  }
}
