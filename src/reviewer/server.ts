import { createInterface } from "node:readline";
import { version } from "../paths.ts";
import { createTools, loadContext } from "./tools.ts";

/** A minimal MCP server over stdio: newline-delimited JSON-RPC, tools only. */
export async function serve(contextFile: string): Promise<void> {
  const tools = createTools(loadContext(contextFile));
  const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  async function handle(method: string, params: any): Promise<object> {
    if (method === "initialize") {
      return { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "shed", version: version() } };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    if (method === "tools/call") {
      const tool = tools.find((entry) => entry.name === params?.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${params?.name}`), { code: -32602 });
      try {
        return { content: [{ type: "text", text: await tool.run(params.arguments ?? {}) }] };
      } catch (error) {
        return { content: [{ type: "text", text: (error as Error).message }], isError: true };
      }
    }
    throw Object.assign(new Error(`Unknown method: ${method}`), { code: -32601 });
  }

  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Invalid JSON" } });
      continue;
    }
    if (message.id === undefined || message.method === undefined) continue; // Notifications and responses need no answer.
    const work: Promise<void> = handle(message.method, message.params)
      .then((result) => void send({ id: message.id, result }))
      .catch((error) => void send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }))
      .finally(() => void pending.delete(work));
    pending.add(work);
  }
  await Promise.all(pending);
}
