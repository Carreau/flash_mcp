import { DUMMY_HASH, verifyPassword } from "./password";

// Email/password check shared by the OAuth /authorize page and the web /login page.

// Per IP, and per (email, IP) so someone elsewhere can't lock the owner out.
const LIMITS = { ip: 30, emailIp: 10 };
const WINDOW_MS = 15 * 60_000;

async function failuresFor(env: Env, keys: string[], now: number) {
  const { results } = await env.DB.prepare(
    `SELECT key, count FROM login_failures WHERE key IN (SELECT value FROM json_each(?)) AND window_start > ?`,
  )
    .bind(JSON.stringify(keys), now - WINDOW_MS)
    .all<{ key: string; count: number }>();
  return new Map(results.map((r) => [r.key, r.count]));
}

/** Count one attempt (before the password is checked, so parallel ones can't all get through). */
async function countAttempt(env: Env, keys: string[], now: number) {
  const [, ...rows] = await env.DB.batch<{ count: number }>([
    env.DB.prepare(`DELETE FROM login_failures WHERE window_start <= ?`).bind(now - WINDOW_MS),
    ...keys.map((key) =>
      env.DB.prepare(
        `INSERT INTO login_failures (key, count, window_start) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count`,
      ).bind(key, now),
    ),
  ]);
  return rows.map((r) => r.results[0]!.count);
}

export async function checkLogin(env: Env, request: Request, email: string, password: string) {
  // Longer than any address can be: never stored.
  if (email.length > 254) return { error: "Wrong email or password." };
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const ipKey = `ip:${ip}`;
  const emailKey = `email-ip:${email}|${ip}`;
  const blocked = { error: "Too many failed attempts. Try again in 15 minutes." };
  const counts = await failuresFor(env, [ipKey, emailKey], now);
  if ((counts.get(ipKey) ?? 0) >= LIMITS.ip || (counts.get(emailKey) ?? 0) >= LIMITS.emailIp) return blocked;
  const [byIp, byEmail] = await countAttempt(env, [ipKey, emailKey], now);
  if (byIp! > LIMITS.ip || byEmail! > LIMITS.emailIp) return blocked;
  const user = await env.DB.prepare(`SELECT id, password_hash FROM users WHERE email = ?`)
    .bind(email)
    .first<{ id: string; password_hash: string }>();
  const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) return { error: "Wrong email or password." };
  // Not a failure after all.
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM login_failures WHERE key = ?`).bind(emailKey),
    env.DB.prepare(`UPDATE login_failures SET count = count - 1 WHERE key = ?`).bind(ipKey),
  ]);
  return { userId: user.id };
}

/** A form field as a string; missing fields and file uploads count as "". */
export function formString(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
}
