import appHtml from "../ui/app.html";
import { checkLogin, formString } from "../auth/login";
import { uiLanguages } from "../connectors";
import { appLabel, LANGUAGE_CODES } from "../languages";
import { handleApi } from "./api";
import { ICON_COLORS, ICON_PNGS, ICON_SIZES } from "./icons.generated";
import { createSession, destroySession, sessionUser } from "./session";

// Browser routes: /login, /logout, /app (single-page UI), /api/* (JSON).

const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

const html = (body: string, status = 200, extra: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra },
  });

// Home-screen icons and web app manifests, one per language (scripts/make-icons.ts). Public:
// phones may fetch them without the session cookie.
const ICON_NAMES = Object.keys(ICON_PNGS);
const ICON_LABELS: Record<string, string> = {
  app: "flash",
  ...Object.fromEntries(LANGUAGE_CODES.map((code) => [code, appLabel(code)])),
};
const iconName = (lang: string | null) => (lang && lang !== "app" && ICON_NAMES.includes(lang) ? lang : "app");
const iconUrl = (name: string, px: number) => `/app/icon-${name}-${px}.png`;

function manifest(name: string) {
  const lang = name === "app" ? null : name;
  const start = lang ? `/app?lang=${lang}#/${lang}/review` : "/app";
  return JSON.stringify({
    id: lang ? `/app?lang=${lang}` : "/app",
    name: ICON_LABELS[name] ?? "flash",
    short_name: ICON_LABELS[name]?.replace(/^flash /, "") ?? "flash",
    start_url: start,
    scope: "/",
    display: "standalone",
    background_color: ICON_COLORS[name],
    theme_color: ICON_COLORS[name],
    icons: ICON_SIZES.filter((px) => px !== 180).map((px) => ({
      src: iconUrl(name, px),
      sizes: `${px}x${px}`,
      type: "image/png",
      purpose: "any maskable",
    })),
  });
}

/** The <head> links for one language's icon and manifest (also switched by the page on language change). */
const headLinks = (name: string) =>
  `<link rel="manifest" href="/app/manifest-${name}.webmanifest">` +
  `<link rel="apple-touch-icon" href="${iconUrl(name, 180)}">` +
  `<link rel="icon" type="image/png" sizes="192x192" href="${iconUrl(name, 192)}">` +
  `<meta name="apple-mobile-web-app-title" content="${escape(ICON_LABELS[name]?.replace(/^flash /, "") ?? "flash")}">`;

/** /app/icon-<name>-<px>.png and /app/manifest-<name>.webmanifest, or null. */
function serveIconAsset(path: string): Response | null {
  const cache = { "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" };
  // /favicon.ico: browsers ask for it on pages without an icon link (the login page); a PNG is fine.
  const icon = path === "/favicon.ico" ? ["", "app", "192"] : /^\/app\/icon-([a-z]+)-(\d+)\.png$/.exec(path);
  const png = icon && ICON_PNGS[icon[1]!]?.[Number(icon[2])];
  if (png)
    return new Response(
      Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
      {
        headers: { "Content-Type": "image/png", ...cache },
      },
    );
  const man = /^\/app\/manifest-([a-z]+)\.webmanifest$/.exec(path);
  if (man && ICON_PNGS[man[1]!])
    return new Response(manifest(man[1]!), { headers: { "Content-Type": "application/manifest+json", ...cache } });
  return null;
}

// The app page: revalidated on every load (no-cache) but answered with 304 when unchanged, so a
// reload costs one small round trip instead of ~37 KB. One variant per icon name (?lang= picks the
// home-screen icon and manifest); its ETag is a hash of the HTML, computed once per isolate.
const appPages = new Map<string, Promise<{ body: string; etag: string }>>();
/** The page's per-language config (a JSON script element: "<" escaped so it can't close the tag). */
const uiConfigJson = () => JSON.stringify(uiLanguages()).replace(/</g, "\\u003c");
function appPage(name: string) {
  let p = appPages.get(name);
  if (!p) {
    const body = appHtml.replace("<!--home-screen-->", headLinks(name)).replace("<!--languages-->", uiConfigJson());
    p = crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)).then((b) => ({
      body,
      etag: `"${[...new Uint8Array(b, 0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("")}"`,
    }));
    appPages.set(name, p);
  }
  return p;
}

async function serveApp(request: Request, lang: string | null) {
  const { body, etag } = await appPage(iconName(lang));
  const extra = { "Cache-Control": "private, no-cache", ETag: etag };
  const inm = request.headers.get("If-None-Match");
  if (inm && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag || t.trim() === "*"))
    return new Response(null, { status: 304, headers: { ...SECURITY_HEADERS, ...extra } });
  return html(body, 200, extra);
}

/** Where to go after signing in: only a page of this site, as a browser would read the URL. */
function safeNext(next: string | null, origin: string) {
  if (!next?.startsWith("/") || !URL.canParse(next, origin)) return "/app";
  const u = new URL(next, origin);
  // A path can itself start with "//" after normalising ("/.//host"): that would be another site again.
  return u.origin === origin && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : "/app";
}

/** A form another site submitted (it could sign someone in to an account that isn't theirs). */
function fromOtherSite(request: Request, origin: string) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site !== "same-origin" && site !== "none";
  const from = request.headers.get("Origin");
  return from != null && from !== origin;
}

function loginPage(next: string, error?: string, email = "") {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>Sign in · flash</title>
<style>
  /* Same tokens as the app (src/ui/app.html). */
  :root { --bg: #f6f5f2; --fg: #1d1d1f; --muted: #66666d; --card: #fff; --line: #e2e0da; --accent: #2f63c9; --accent-fg: #fff; --bad: #c0392b; --bad-bg: #fbe7e4; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #141416; --fg: #ececef; --muted: #a0a0a9; --card: #1d1d21; --line: #34343c; --accent: #7aa5ff; --accent-fg: #0d1526; --bad: #f07a6e; --bad-bg: #3d1b18; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12vh 16px 24px; background: var(--bg); color: var(--fg); font: 16px/1.45 system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif; }
  main { max-width: 22rem; margin: 0 auto; }
  h1 { font-size: 1.35rem; margin: 0 2px 14px; } h1 span { font-weight: 400; color: var(--muted); margin-left: 6px; }
  form { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 16px; display: grid; gap: 14px; }
  label { display: grid; gap: 6px; font-size: .85rem; color: var(--muted); }
  input { width: 100%; min-height: 44px; padding: 9px 12px; font: inherit; font-size: 1rem; color: var(--fg); background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
  button { min-height: 48px; font: inherit; font-weight: 600; color: var(--accent-fg); background: var(--accent); border: 1px solid var(--accent); border-radius: 10px; cursor: pointer; }
  input:focus, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .error { margin: 0 0 12px; padding: 10px 14px; border-radius: 10px; background: var(--bad-bg); color: var(--bad); font-weight: 600; font-size: .92rem; }
</style></head><body><main>
<h1>flash <span lang="ja">単語帳</span></h1>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ""}
<form method="post" action="/login">
  <input type="hidden" name="next" value="${escape(next)}">
  <label>Email <input type="email" name="email" autocomplete="username" required value="${escape(email)}"></label>
  <label>Password <input type="password" name="password" autocomplete="current-password" required></label>
  <button>Sign in</button>
</form>
</main></body></html>`;
}

const redirect = (to: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { Location: to, ...headers } });

export async function handleWeb(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/") return redirect("/app");

  if (path === "/login") {
    if (request.method === "GET") return html(loginPage(safeNext(url.searchParams.get("next"), url.origin)));
    if (request.method === "POST") {
      if (fromOtherSite(request, url.origin)) return html(loginPage("/app", "Please sign in from this page."), 403);
      const form = await request.formData();
      const next = safeNext(formString(form, "next"), url.origin);
      const email = formString(form, "email").trim().toLowerCase();
      const login = await checkLogin(env, request, email, formString(form, "password"));
      if (!login.userId) return html(loginPage(next, login.error, email), 401);
      return redirect(next, { "Set-Cookie": await createSession(env, login.userId) });
    }
  }

  if (path === "/logout" && request.method === "POST") {
    return redirect("/login", { "Set-Cookie": await destroySession(env, request) });
  }

  if ((path.startsWith("/app/") || path === "/favicon.ico") && request.method === "GET") {
    const asset = serveIconAsset(path);
    if (asset) return asset;
  }

  if (path === "/app" || path.startsWith("/api/")) {
    const user = await sessionUser(env, request);
    if (path === "/app") {
      const lang = url.searchParams.get("lang");
      if (user) return serveApp(request, lang);
      // Keep ?lang= through the login, so a home-screen shortcut comes back to its language.
      const back = lang && ICON_PNGS[lang] && lang !== "app" ? `/app?lang=${lang}` : "/app";
      return redirect(`/login?next=${encodeURIComponent(back)}`);
    }
    if (!user)
      return new Response(JSON.stringify({ error: "unauthenticated" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    return handleApi(request, env, user);
  }

  return null;
}
