import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/password";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { StoreEn } from "../src/db/store-en";

// The learner UI's Stats page: store.statsView (local days, runs, stability bins, retention)
// and GET /api/<lang>/stats, which adds the due forecast.

const worker = (exports as unknown as { default: { fetch: (r: Request) => Promise<Response> } }).default;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Friday 2026-11-20 15:00 in Paris (UTC+1). */
const NOW = Date.parse("2026-11-20T15:00:00+01:00");
const paris = (s: string) => Date.parse(s + "+01:00");

async function cardId(table: string, noteId: string, direction: string) {
  const r = await env.DB.prepare(`SELECT id FROM ${table} WHERE note_id = ? AND direction = ?`)
    .bind(noteId, direction)
    .first<{ id: string }>();
  return r!.id;
}

async function setCard(table: string, noteId: string, direction: string, c: Record<string, number>) {
  const cols = Object.keys(c);
  await env.DB.prepare(
    `UPDATE ${table} SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE note_id = ? AND direction = ?`,
  )
    .bind(...cols.map((k) => c[k]), noteId, direction)
    .run();
}

let logN = 0;
/** A review_log row written directly, so times and flags are exact. */
async function log(
  table: string,
  user: string,
  card: string,
  rating: number,
  at: number,
  o: { source?: string; verified?: number; affects?: number; superseded?: string } = {},
) {
  await env.DB.prepare(
    `INSERT INTO ${table} (id, user_id, card_id, rating, reviewed_at, source, created_at, verified, affects_schedule, superseded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      `log-${++logN}`,
      user,
      card,
      rating,
      at,
      o.source ?? "ui",
      at,
      o.verified ?? 1,
      o.affects ?? 1,
      o.superseded ?? null,
    )
    .run();
}

describe("stats view (store)", () => {
  const s = new Store(env.DB, "u-st", () => NOW);
  let inu = "";

  beforeAll(async () => {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-st', 'st@example.com', 'x', 0)`,
    ).run();
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-st2', 'st2@example.com', 'x', 0)`,
    ).run();
    const [a, b] = await s.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "赤", kana: "あか", meaning: "red" },
    ]);
    inu = a!.note_id;
    await s.addWords("Other", [{ kanji: "水", kana: "みず", meaning: "water" }]);
    await setCard("cards", inu, "kanji>kana", {
      state: 2,
      stability: 30,
      due: NOW + 5 * DAY,
      last_review: NOW - 10 * DAY,
    });
    await setCard("cards", inu, "meaning>kana", {
      state: 2,
      stability: 2,
      due: NOW - DAY,
      last_review: NOW - 3 * DAY,
      lapses: 2,
    });
    await setCard("cards", b!.note_id, "kanji>kana", {
      state: 3,
      stability: 0.5,
      due: NOW + HOUR,
      last_review: NOW - HOUR,
    });
    await setCard("cards", b!.note_id, "kana>meaning", { suspended: 1 });

    const kk = await cardId("cards", inu, "kanji>kana");
    const mk = await cardId("cards", inu, "meaning>kana");
    // Today (local): 00:10 Paris is still the 20th although it's the 19th in UTC.
    await log("review_log", "u-st", kk, 3, paris("2026-11-20T00:10:00"), { source: "lesson" });
    await log("review_log", "u-st", kk, 3, paris("2026-11-20T10:00:00"));
    await log("review_log", "u-st", mk, 1, paris("2026-11-20T10:01:00"), { verified: 0 });
    await log("review_log", "u-st", mk, 4, paris("2026-11-20T10:02:00"), { affects: 0, superseded: "log-x" }); // regraded
    // Yesterday 23:50 local.
    await log("review_log", "u-st", kk, 4, paris("2026-11-19T23:50:00"));
    // Two days ago: only an early answer (studied, but not a scheduled review).
    await log("review_log", "u-st", mk, 3, paris("2026-11-18T09:00:00"), { affects: 0 });
    // Four days ago (the run stops at the gap) and 40 days ago (outside a 30-day window).
    await log("review_log", "u-st", kk, 3, paris("2026-11-16T09:00:00"), { source: "chat" });
    await log("review_log", "u-st", kk, 1, NOW - 40 * DAY);
    // Another user's review never counts.
    const [tori] = await new Store(env.DB, "u-st2", () => NOW).addWords("Japanese", [
      { kanji: "鳥", kana: "とり", meaning: "bird" },
    ]);
    await log("review_log", "u-st2", await cardId("cards", tori!.note_id, "kanji>kana"), 1, NOW - HOUR);
  });

  it("buckets reviews by local day and counts the current run", async () => {
    const v = await s.statsView({ tz: "Europe/Paris" });
    expect(v.today).toBe("2026-11-20");
    expect(v.window_days).toBe(30);
    expect(v.since).toBe("2026-10-21T22:00:00.000Z"); // local midnight, still summer time (UTC+2)
    const a = v.activity;
    expect(a.days).toHaveLength(30);
    expect(a.days.at(-1)).toEqual({ date: "2026-11-20", reviews: 3, again: 1, early: 0 });
    expect(a.days.at(-2)).toEqual({ date: "2026-11-19", reviews: 1, again: 0, early: 0 });
    expect(a.days.at(-3)).toEqual({ date: "2026-11-18", reviews: 0, again: 0, early: 1 });
    expect(a.days.at(-5)).toEqual({ date: "2026-11-16", reviews: 1, again: 0, early: 0 });
    expect(a).toMatchObject({ reviews: 5, again: 1, early: 1, studied_days: 4, streak_days: 3, studied_today: true });
    expect(a.by_source).toEqual({ ui: 4, lesson: 1, chat: 1 });
    // In New York it's still 09:00 on the 20th, but 00:10 Paris was the 19th there.
    const ny = await s.statsView({ tz: "America/New_York" });
    expect(ny.activity.days.at(-1)).toMatchObject({ date: "2026-11-20", reviews: 2 });
    expect(ny.activity.days.at(-2)).toMatchObject({ date: "2026-11-19", reviews: 2 });
  });

  it("counts retention verified / unverified and leaves regraded reviews out", async () => {
    const v = await s.statsView({ tz: "Europe/Paris" });
    expect(v.retention).toEqual({ reviews: 5, passed: 4, reviews_verified: 4, passed_verified: 4, early: 1 });
    const mk = v.by_direction.find((d) => d.direction === "meaning>kana")!;
    expect(mk).toMatchObject({ reviews: 1, passed: 0, reviews_verified: 0, early: 1, lapses: 2 });
    expect(v.target_retention).toBe(0.9);
  });

  it("bins stabilities on the 1 d … 1 y log scale per direction", async () => {
    const v = await s.statsView({ tz: "Europe/Paris" });
    expect(v.stability_edges).toHaveLength(11);
    expect(v.stability_edges[0]).toBe(1);
    expect(v.stability_edges.at(-1)).toBe(365);
    const kk = v.by_direction.find((d) => d.direction === "kanji>kana")!;
    // 犬 (30 d, review) and 赤 (0.5 d, relearning); 水 is new.
    expect(kk).toMatchObject({ cards: 3, new: 1, learning: 1, review: 1, suspended: 0, stable: 1 });
    expect(kk.stability_bins.review[6]).toBe(1); // 19.1 d ≤ 30 d < 34.4 d
    expect(kk.stability_bins.learning[0]).toBe(1); // below a day
    expect(kk.stability_bins.review.reduce((x, y) => x + y)).toBe(1);
    const km = v.by_direction.find((d) => d.direction === "kana>meaning")!;
    expect(km).toMatchObject({ cards: 2, suspended: 1 });
    const mk = v.by_direction.find((d) => d.direction === "meaning>kana")!;
    expect(mk.stability_bins.review[2]).toBe(1); // 1.8 d ≤ 2 d < 3.25 d
  });

  it("lists struggling notes presented like the cards browser, and filters by deck", async () => {
    const v = await s.statsView({ tz: "Europe/Paris" });
    const hard = v.hardest as { note_id: string; kana: string; cards: { direction: string }[] }[];
    expect(hard[0]).toMatchObject({ note_id: inu, kana: "いぬ" });
    expect(hard[0]!.cards.length).toBeGreaterThan(1);
    const other = await s.statsView({ deck: "Other", tz: "Europe/Paris" });
    expect(other.activity.reviews).toBe(0);
    expect(other.hardest).toEqual([]);
    expect(other.by_direction.find((d) => d.direction === "kanji>kana")).toMatchObject({ cards: 1, new: 1 });
  });

  it("clamps the window and rejects unknown time zones", async () => {
    expect((await s.statsView({ days: 1, tz: "Europe/Paris" })).activity.days).toHaveLength(7);
    expect((await s.statsView({ days: 9999, tz: "Europe/Paris" })).window_days).toBe(365);
    const week = await s.statsView({ days: 7, tz: "Europe/Paris" });
    expect(week.activity.reviews).toBe(5); // the 16th is inside the last 7 days
    expect(week.activity.streak_days).toBe(3);
    await expect(s.statsView({ tz: "Mars/Base" })).rejects.toThrow(/time zone/);
  });
});

describe("GET /api/<lang>/stats", () => {
  let cookie = "";
  const get = (path: string) =>
    worker.fetch(new Request("http://localhost/api" + path, { headers: { Cookie: cookie }, redirect: "manual" }));

  beforeAll(async () => {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-stw', 'stw@example.com', ?, 0)`,
    )
      .bind(await hashPassword("pw for stats"))
      .run();
    const login = await worker.fetch(
      new Request("http://localhost/login", {
        method: "POST",
        body: new URLSearchParams({ email: "stw@example.com", password: "pw for stats", next: "/app" }),
        redirect: "manual",
      }),
    );
    cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;
    const now = Date.now();
    const [neko] = await new Store(env.DB, "u-stw").addWords("Japanese", [
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
    ]);
    await setCard("cards", neko!.note_id, "kanji>kana", {
      state: 2,
      stability: 10,
      due: now + 3 * DAY,
      last_review: now - DAY,
    });
    await log("review_log", "u-stw", await cardId("cards", neko!.note_id, "kanji>kana"), 3, now - 2 * DAY);
    const [hund] = await new StoreDe(env.DB, "u-stw").addWords("Deutsch", [{ lemma: "der Hund", meaning: "dog" }]);
    await setCard("de_cards", hund!.note_id!, "de>meaning", {
      state: 2,
      stability: 5,
      due: now - HOUR,
      last_review: now - 5 * DAY,
    });
    await log("de_review_log", "u-stw", await cardId("de_cards", hund!.note_id!, "de>meaning"), 1, now - DAY);
    await new StoreEn(env.DB, "u-stw").addWords("English", [{ word: "apple", meaning: "pomme" }]);
  });

  it("returns the view with the forecast, for every language", async () => {
    const ja = await (await get("/ja/stats?tz=Europe/Paris&days=30")).json<any>();
    expect(ja).toMatchObject({ window_days: 30, tz: "Europe/Paris", retention: { reviews: 1, passed: 1 } });
    expect(ja.forecast.days).toHaveLength(30);
    expect(ja.forecast.days.reduce((n: number, d: { reviews: number }) => n + d.reviews, 0)).toBe(1);
    expect(ja.forecast.now.new).toBe(3); // the other three directions of 猫

    const de = await (await get("/de/stats?tz=Europe/Paris")).json<any>();
    expect(de.by_direction.map((d: { direction: string }) => d.direction)).toEqual(["de>meaning", "meaning>de"]);
    expect(de.activity).toMatchObject({ reviews: 1, again: 1 });
    expect(de.forecast.now.reviews).toBe(1);
    expect(de.hardest.map((n: { lemma: string }) => n.lemma)).toEqual(["Hund"]);

    const en = await (await get("/en/stats")).json<any>();
    expect(en.tz).toBe("Europe/Paris"); // the default zone
    expect(en.by_direction.map((d: { direction: string }) => d.direction)).toEqual(["en>meaning", "meaning>en"]);
    expect(en.activity.reviews).toBe(0);

    expect((await get("/ja/stats?tz=Mars/Base")).status).toBe(400);
  });
});
