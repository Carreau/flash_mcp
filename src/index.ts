import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { authHandler } from "./auth/authorize";
import { CONNECTORS, serveMcp, type Connector } from "./connectors";
import { LANGUAGE_CODES, mcpPath } from "./languages";

type Props = { userId: string };

const LANGUAGE_PATHS = LANGUAGE_CODES.map(mcpPath);

const resource = env.MCP_RESOURCE;
if (!URL.canParse(resource) || resource.includes("<")) {
  throw new Error(
    `MCP_RESOURCE must be the public base /mcp URL (the language servers live at ${LANGUAGE_PATHS.join(", ")}) (wrangler.jsonc vars), got "${resource}"`,
  );
}

function mcpHandler(route: string, connector: Connector<unknown>) {
  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      // OAuthProvider only calls this with a valid token; props are what /authorize stored.
      const { userId } = ctx.props as Props;
      // Stateless: a fresh server per request, bound to the signed-in user.
      return createMcpHandler(serveMcp(connector, env.DB, userId), { route })(request, env, ctx);
    },
  };
}

const origin = new URL(resource).origin;

export default new OAuthProvider<Env>({
  // One connector per language; every route must sit under the MCP_RESOURCE path (/mcp).
  apiHandlers: Object.fromEntries(
    LANGUAGE_CODES.map((code) => [mcpPath(code), mcpHandler(mcpPath(code), CONNECTORS[code])]),
  ),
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
