// Secrets (wrangler secret put / .dev.vars) are not in wrangler.jsonc, so
// `wrangler types` cannot see them. OAUTH_PROVIDER is injected by OAuthProvider.
interface FlashEnvExtras {
  MCP_RESOURCE: string;
  /** "on" serves the one-language connectors (/mcp/<code>); anything else answers that they are retired. */
  LANGUAGE_ENDPOINTS?: string;
  OAUTH_PROVIDER: import("@cloudflare/workers-oauth-provider").OAuthHelpers;
  /** Set by `npm run deploy` (--var): short commit hash (+ "-dirty") and deploy time (UTC ISO). Absent in dev. */
  GIT_COMMIT?: string;
  DEPLOYED_AT?: string;
}
interface Env extends FlashEnvExtras {}
declare namespace Cloudflare {
  interface Env extends FlashEnvExtras {}
}
