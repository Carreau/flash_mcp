import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { authHandler } from "./auth/authorize";
import { Store } from "./db/store";
import { StoreDe } from "./db/store-de";
import { StoreEn } from "./db/store-en";
import { StorePt } from "./db/store-pt";
import { StoreAr } from "./db/store-ar";
import { buildServer } from "./mcp";
import { buildServerDe } from "./mcp-de";
import { buildServerEn } from "./mcp-en";
import { buildServerPt } from "./mcp-pt";
import { buildServerAr } from "./mcp-ar";

type Props = { userId: string };

const resource = env.MCP_RESOURCE;
if (!URL.canParse(resource) || resource.includes("<")) {
  throw new Error(
    `MCP_RESOURCE must be the public base /mcp URL (the language servers live at /mcp/ja, /mcp/de, /mcp/en, /mcp/pt and /mcp/ar) (wrangler.jsonc vars), got "${resource}"`,
  );
}
const LANGUAGE_PATHS = ["/mcp/ja", "/mcp/de", "/mcp/en", "/mcp/pt", "/mcp/ar"];

function mcpHandler<S>(
  route: string,
  makeStore: (db: D1Database, userId: string) => S,
  build: (store: S) => McpServer,
) {
  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      // OAuthProvider only calls this with a valid token; props are what /authorize stored.
      const { userId } = ctx.props as Props;
      const store = makeStore(env.DB, userId);
      // Stateless: a fresh server per request, bound to the signed-in user.
      return createMcpHandler(() => build(store), { route })(request, env, ctx);
    },
  };
}

const origin = new URL(resource).origin;

export default new OAuthProvider<Env>({
  // One connector per language; every route must sit under the MCP_RESOURCE path (/mcp).
  apiHandlers: {
    "/mcp/ja": mcpHandler("/mcp/ja", (db, u) => new Store(db, u), buildServer),
    "/mcp/de": mcpHandler("/mcp/de", (db, u) => new StoreDe(db, u), buildServerDe),
    "/mcp/en": mcpHandler("/mcp/en", (db, u) => new StoreEn(db, u), buildServerEn),
    "/mcp/pt": mcpHandler("/mcp/pt", (db, u) => new StorePt(db, u), buildServerPt),
    "/mcp/ar": mcpHandler("/mcp/ar", (db, u) => new StoreAr(db, u), buildServerAr),
  },
  defaultHandler: {
    fetch(request: Request, env: Env) {
      // Bare /mcp is not an API route: tell the caller which paths exist.
      if (new URL(request.url).pathname.replace(/\/+$/, "") === "/mcp") {
        return Response.json({ error: "use a language path", paths: LANGUAGE_PATHS }, { status: 404 });
      }
      return authHandler.fetch(request, env);
    },
  },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  clientIdMetadataDocumentEnabled: true,
  resourceMetadata: { resource, authorization_servers: [origin] },
  // Stay signed in while the connector is in use; expire after 90 idle days.
  refreshTokenIdleTTL: 90 * 86_400,
});
