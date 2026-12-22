// Loaded by Pi, not by shed. Gives the reviewer the same tools the other CLIs get over MCP.
import { Type } from "typebox";
import { createTools, loadContext } from "./tools.ts";

export default function (pi: any) {
  for (const tool of createTools(loadContext(process.env.SHED_REVIEW!))) {
    pi.registerTool({
      name: `shed_${tool.name}`,
      label: tool.name,
      description: tool.description,
      parameters: Type.Unsafe(tool.inputSchema),
      async execute(_id: string, params: unknown) {
        return { content: [{ type: "text", text: await tool.run(params) }], details: {} };
      },
    });
  }
}
