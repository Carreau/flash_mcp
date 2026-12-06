import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { authHandler } from "./auth/authorize";
import { CONNECTORS, serveMcp, type Connector } from "./connectors";
import { LANGUAGE_CODES, mcpPath } from "./languages";
import { buildEverydayServer } from "./mcp-everyday";
import { buildUnifiedServer } from "./mcp-unified";
import { retiredEndpoint } from "./retired";

type Props = { userId: string };

const LANGUAGE_PATHS = LANGUAGE_CODES.map(mcpPath);

const resource = env.MCP_RESOURCE;
if (!URL.canParse(resource) || resource.includes("<")) {
  throw new Error(
    `MCP_RESOURCE must be the public base /mcp URL (the all-language server; per-language ones at ${LANGUAGE_PATHS.join(", ")}) (wrangler.jsonc vars), got "${resource}"`,
  );
}

function mcpHandler(route: string, connector: Connector<unknown>) {
  return {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      // OAuthProvider only calls this with a valid token; props are what /authorize stored.
      const { userId } = ctx.props as Props;
      // Switched off since 4 Dec 2026 (everyone moves to /mcp); the LANGUAGE_ENDPOINTS var brings them back.
      if (env.LANGUAGE_ENDPOINTS !== "on") return retiredEndpoint(request, route, userId, resource);
      // Stateless: a fresh server per request, bound to the signed-in user.
      return createMcpHandler(serveMcp(connector, env.DB, userId), { route })(request, env, ctx);
    },
  };
}

/** /mcp: one connector for all the user's languages (each tool takes `language`). */
const unifiedHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { userId } = ctx.props as Props;
    const server = await buildUnifiedServer(env.DB, userId);
    return createMcpHandler(() => server, { route: "/mcp" })(request, env, ctx);
  },
};

/** /mcp/everyday: a little of the language in any chat. */
const everydayHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { userId } = ctx.props as Props;
    const server = await buildEverydayServer(env.DB, userId);
    return createMcpHandler(() => server, { route: "/mcp/everyday" })(request, env, ctx);
  },
};

const origin = new URL(resource).origin;

const provider = new OAuthProvider<Env>({
  // /mcp: every language in one connector; /mcp/<code>: one connector per language, switched off (the longest
  // matching route wins). Every route sits under the MCP_RESOURCE path (/mcp).
  apiHandlers: {
    "/mcp": unifiedHandler,
    "/mcp/everyday": everydayHandler,
    ...Object.fromEntries(LANGUAGE_CODES.map((code) => [mcpPath(code), mcpHandler(mcpPath(code), CONNECTORS[code])])),
  },
  defaultHandler: {
    fetch(request: Request, env: Env) {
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

/**
 * Some clients (Mistral) call the connector as /mcp/ (trailing slash), which the provider routes nowhere (404
 * after sign-in). Serve any MCP path with trailing slashes as the path without them.
 */
function withoutTrailingSlash(request: Request): Request {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/mcp/") || !url.pathname.endsWith("/")) return request;
  url.pathname = url.pathname.replace(/\/+$/, "");
  return new Request(url, request);
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return provider.fetch(withoutTrailingSlash(request), env, ctx);
  },
} satisfies ExportedHandler<Env>;
