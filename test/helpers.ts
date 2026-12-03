// Shared test helpers: a controllable clock, row counts, users, and the worker's HTTP entry point
// (with the login cookie the web API needs).
import { env, exports } from "cloudflare:workers";
import { hashPassword } from "../src/auth/password";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** A clock the stores read (`clock`) and the test moves (`now`); `reset()` goes back to the start. */
export interface TestClock {
  now: number;
  readonly clock: () => number;
  reset(): void;
}

export function testClock(start: string | number): TestClock {
  const t0 = typeof start === "number" ? start : Date.parse(start);
  const c: TestClock = {
    now: t0,
    clock: () => c.now,
    reset: () => {
      c.now = t0;
    },
  };
  return c;
}

/** `SELECT COUNT(*) AS n …` → n. */
export const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

/**
 * Inserts a user (random id, `<id>@example.com`, no usable password unless given) and returns its id.
 * Staged directions are off (most tests ask every direction at once) unless `staged`.
 */
export async function makeUser(opts: { id?: string; email?: string; password?: string; staged?: boolean } = {}) {
  const id = opts.id ?? crypto.randomUUID();
  const hash = opts.password === undefined ? "x" : await hashPassword(opts.password);
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, 0)`)
    .bind(id, opts.email ?? `${id}@example.com`, hash)
    .run();
  if (!opts.staged)
    await env.DB.prepare(`INSERT INTO user_settings (user_id, settings, updated_at) VALUES (?, ?, 0)`)
      .bind(id, JSON.stringify({ staged: { ja: false, de: false, en: false, pt: false, ar: false } }))
      .run();
  return id;
}

export const BASE = "http://localhost";
type Worker = { fetch: (r: Request) => Promise<Response> };

/** A request to the worker's default export (routes, web API, OAuth, MCP). */
export const workerFetch = (path: string, init?: RequestInit) =>
  (exports as unknown as { default: Worker }).default.fetch(new Request(BASE + path, init));

/** Logs in through POST /login and returns the session cookie ("name=value"). */
export async function login(email: string, password: string) {
  const res = await workerFetch("/login", {
    method: "POST",
    body: new URLSearchParams({ email, password, next: "/app" }),
    redirect: "manual",
  });
  return res.headers.get("Set-Cookie")!.split(";")[0]!;
}

/** GET /api<path> with a session cookie. */
export const apiGet = (cookie: string, path: string) =>
  workerFetch("/api" + path, { headers: { Cookie: cookie }, redirect: "manual" });
