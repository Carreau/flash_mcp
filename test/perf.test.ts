import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/password";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";

// Round trips to D1 per web API request (each .first/.all/.run outside a batch is one, a
// db.batch is one), so the review path stays at: auth + reads (one batch) + writes (one batch).
// Also the idempotent review_id contract of /rate and /grade-later.

const worker = (exports as unknown as { default: { fetch: (r: Request) => Promise<Response> } }).default;
let cookie = "";
let counting = false;
let trips = 0;

// Count calls on the D1 prototypes (the binding's statements share them).
{
  const dbProto = Object.getPrototypeOf(env.DB) as Record<string, (...a: unknown[]) => unknown>;
  const batch = dbProto.batch!;
  dbProto.batch = function (this: unknown, ...a: unknown[]) {
    if (counting) trips++;
    return batch.apply(this, a);
  };
  const stmtProto = Object.getPrototypeOf(env.DB.prepare("SELECT 1")) as Record<string, (...a: unknown[]) => unknown>;
  for (const k of ["first", "all", "run", "raw"]) {
    const orig = stmtProto[k]!;
    stmtProto[k] = function (this: unknown, ...a: unknown[]) {
      if (counting) trips++;
      return orig.apply(this, a);
    };
  }
}

async function api(path: string, body?: unknown) {
  counting = true;
  trips = 0;
  try {
    const res = await worker.fetch(
      new Request(`http://localhost/api${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json", "X-Requested-With": "flash" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, json: (await res.json()) as any, trips };
  } finally {
    counting = false;
  }
}

const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
const uuid = () => crypto.randomUUID();

describe("web API round trips", () => {
  beforeAll(async () => {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-perf', 'perf@example.com', ?, 0)`,
    )
      .bind(await hashPassword("pw perf"))
      .run();
    const login = await worker.fetch(
      new Request("http://localhost/login", {
        method: "POST",
        body: new URLSearchParams({ email: "perf@example.com", password: "pw perf", next: "/app" }),
        redirect: "manual",
      }),
    );
    cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    const ja = new Store(env.DB, "u-perf");
    await ja.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog", notes: "{猫|ねこ} too" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kanji: "鳥", kana: "とり", meaning: "bird" },
      { kanji: "魚", kana: "さかな", meaning: "fish" },
    ]);
    await new StoreDe(env.DB, "u-perf").addWords("Deutsch", [
      { lemma: "der Hund, die Hunde", meaning: "dog" },
      { lemma: "die Katze, die Katzen", meaning: "cat" },
      { lemma: "laufen", pos: "verb", meaning: "to run" },
    ] as never);
  });

  for (const lang of ["ja", "de"] as const) {
    it(`${lang}: due, check, rate, easy, grade-later, inbox`, async () => {
      const due = await api(`/${lang}/due?limit=4&tz=Europe/Paris`);
      expect(due.status).toBe(200);
      expect(due.trips).toBeLessThanOrEqual(3);
      expect(due.json).toMatchObject({ pending: 0, unseen: 0 });
      const [a, b, c] = due.json.items as any[];
      const ask = (it: any) => it.prompts[0].ask as { card_id: string }[];

      const check = await api(`/${lang}/check`, { answers: ask(a).map((x) => ({ card_id: x.card_id, answer: "x" })) });
      expect(check.trips).toBe(2);

      const good = await api(`/${lang}/rate`, {
        reviews: ask(a).map((x) => ({ card_id: x.card_id, rating: "good", feedback: "nice" })),
      });
      expect(good.status).toBe(200);
      expect(good.trips).toBe(3);

      const easy = await api(`/${lang}/rate`, { reviews: [{ card_id: ask(b)[0]!.card_id, rating: "easy" }] });
      expect(easy.trips).toBe(3);
      expect(easy.json[0].siblings_pushed).toBeGreaterThan(0);

      const later = await api(`/${lang}/grade-later`, { answers: [{ card_id: ask(c)[0]!.card_id, answer: "y" }] });
      expect(later.status).toBe(200);
      expect(later.trips).toBe(2);

      // /due reports the same pending / unseen counts as /pending and /feedback, without extra trips.
      const again = await api(`/${lang}/due?limit=4&tz=Europe/Paris`);
      expect(again.trips).toBeLessThanOrEqual(3);
      const pending = await api(`/${lang}/pending?limit=1`);
      const feedback = await api(`/${lang}/feedback?unseen=1&limit=1`);
      expect(pending.trips).toBe(2);
      expect(feedback.trips).toBe(2);
      expect(again.json.pending).toBe(1);
      expect(again.json.pending).toBe(pending.json.pending);
      expect(again.json.unseen).toBe(feedback.json.unseen);
      expect(again.json.unseen).toBe(ask(a).length);
    });
  }

  it("languages: one batch, same numbers as get_due", async () => {
    const res = await api("/languages");
    expect(res.trips).toBe(2);
    for (const lang of ["ja", "de"] as const) {
      const due = (await api(`/${lang}/due?limit=1`)).json;
      expect(res.json.find((l: any) => l.language === lang)).toMatchObject({
        due_reviews: due.due_review_cards,
        new_cards: due.new_cards_available,
      });
    }
    expect(res.json.find((l: any) => l.language === "en")).toMatchObject({ notes: 0, due_reviews: 0, new_cards: 0 });
  });
});

describe("idempotent review_id", () => {
  it("rate: a retried review is a duplicate and changes nothing", async () => {
    const card = (await api("/ja/due?limit=1")).json.items[0].prompts[0].ask[0].card_id as string;
    const id = uuid();
    const first = await api("/ja/rate", { reviews: [{ card_id: card, rating: "good", review_id: id }] });
    expect(first.json[0]).toMatchObject({ review_id: id, state: expect.any(String) });
    expect(first.json[0].duplicate).toBeUndefined();
    const logged = await env.DB.prepare(`SELECT id FROM review_log WHERE id = ?`).bind(id).first();
    expect(logged).not.toBeNull();
    const before = await env.DB.prepare(`SELECT due, reps FROM cards WHERE id = ?`).bind(card).first();
    const reviews = await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = 'u-perf'`);

    const retry = await api("/ja/rate", { reviews: [{ card_id: card, rating: "good", review_id: id.toUpperCase() }] });
    expect(retry.status).toBe(200);
    expect(retry.trips).toBe(2); // auth + the read batch; nothing to write
    expect(retry.json[0]).toMatchObject({ card_id: card, review_id: id, duplicate: true, schedule_changed: false });
    expect(await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = 'u-perf'`)).toBe(reviews);
    expect(await env.DB.prepare(`SELECT due, reps FROM cards WHERE id = ?`).bind(card).first()).toEqual(before);

    // Mixed: the new review is applied, the retried one (also repeated within the call) is not.
    const id2 = uuid();
    const mixed = await api("/ja/rate", {
      reviews: [
        { card_id: card, rating: "hard", review_id: id2 },
        { card_id: card, rating: "good", review_id: id },
        { card_id: card, rating: "hard", review_id: id2 },
      ],
    });
    expect(mixed.json.map((r: any) => !!r.duplicate)).toEqual([false, true, true]);
    expect(await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = 'u-perf'`)).toBe(reviews + 1);
  });

  it("rate: review_id must be a UUID", async () => {
    const card = (await api("/de/due?limit=1")).json.items[0].prompts[0].ask[0].card_id as string;
    const bad = await api("/de/rate", { reviews: [{ card_id: card, rating: "good", review_id: "not-a-uuid" }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/review_id must be a UUID/);
  });

  it("grade-later: a retried answer is a duplicate; an unknown card stores nothing", async () => {
    const card = (await api("/de/due?limit=1")).json.items[0].prompts[0].ask[0].card_id as string;
    const pending = () => count(`SELECT COUNT(*) AS n FROM de_pending_answers WHERE user_id = 'u-perf'`);
    const id = uuid();
    const first = await api("/de/grade-later", { answers: [{ card_id: card, answer: "Hund", review_id: id }] });
    expect(first.json.stored[0]).toMatchObject({ card_id: card, answer: "Hund", review_id: id });
    const n = await pending();
    const retry = await api("/de/grade-later", { answers: [{ card_id: card, answer: "Hund!", review_id: id }] });
    expect(retry.status).toBe(200);
    expect(retry.trips).toBe(2);
    expect(retry.json.stored[0]).toMatchObject({ card_id: card, answer: "Hund", review_id: id, duplicate: true });
    expect(await pending()).toBe(n);
    expect(await env.DB.prepare(`SELECT id FROM de_pending_answers WHERE id = ?`).bind(id).first()).not.toBeNull();

    const missing = await api("/de/grade-later", {
      answers: [
        { card_id: card, answer: "x", review_id: uuid() },
        { card_id: "nope", answer: "y" },
      ],
    });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toMatch(/No card nope/);
    expect(await pending()).toBe(n);
    expect(await env.DB.prepare(`SELECT id FROM de_pending_answers WHERE id = ?`).bind(id).first()).not.toBeNull();
  });
});
