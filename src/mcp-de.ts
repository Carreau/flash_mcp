import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Store } from "./db/store";
import { SERVER_DATE, hashToolDefs, listToolDefs } from "./mcp";

// STUB: German connector (/mcp/de). Full tools are coming; see plan.md "Multi-language support".

const INSTRUCTIONS = `Karteikarten für deutschen Wortschatz. Die vollständigen Werkzeuge folgen bald; bis dahin gibt es nur list_decks, das noch keine Stapel zurückgibt.`;

function registerTools(server: McpServer): void {
  server.registerTool(
    "list_decks",
    {
      description: "List German decks (stub: always empty while German support is being built).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify({ decks: [], note: "German support is being built" }) }] }),
  );
}

export const TOOLS_HASH_DE = await hashToolDefs(
  (() => {
    const probe = new McpServer({ name: "flash-mcp-de", version: "probe" });
    registerTools(probe);
    return listToolDefs(probe);
  })(),
);
export const SERVER_VERSION_DE = `${SERVER_DATE}+${TOOLS_HASH_DE}`;

export function buildServerDe(_store: Store): McpServer {
  const server = new McpServer({ name: "flash-mcp-de", version: SERVER_VERSION_DE }, { instructions: INSTRUCTIONS });
  registerTools(server);
  return server;
}
