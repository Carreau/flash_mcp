import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { StoreEn } from "../src/db/store-en";

// "Seen in a lesson" marks (session_end seen), stale_words, the session_start stale list,
// empty sessions left out of recent_lessons, and struggled_since review ids.

/** Results checked loosely (optional and language-specific fields). */
type Loose = any;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-01T09:00:00Z");
let now = T0;
const clock = () => now;

let userId: string;
let ja: Store;
let de: StoreDe;
let en: StoreEn;
beforeEach(async () => {
  now = T0;
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  ja = new Store(env.DB, userId, clock);
  de = new StoreDe(env.DB, userId, clock);
  en = new StoreEn(env.DB, userId, clock);
});

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

const cardsOf = async (table: string, noteId: string) =>
  (
    await env.DB.prepare(
      `SELECT direction, due, state, reps, stability, last_review FROM ${table} WHERE note_id = ? ORDER BY direction`,
    )
      .bind(noteId)
      .all()
  ).results;

describe("session_end seen (ja)", () => {
  it("matches like reviews, creates with meaning, reports problems, leaves schedules alone", async () => {
    const words = await ja.addWords("Japanese", [
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "橋", kana: "はし", meaning: "bridge" },
      { kanji: "箸", kana: "はし", meaning: "chopsticks" },
      { kana: "すし", meaning: "sushi" },
    ]);
    const id = (kana: string, kanji?: string) =>
      words.find((w) => w.kana === kana && (!kanji || w.kanji === kanji))!.note_id;
    const before = await cardsOf("cards", id("ねこ"));
    const s = await ja.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const out: Loose = await ja.sessionEnd(s.session_id, {
      seen: [
        "ねこ",
        "犬",
        { kanji: "橋", kana: "はし", at: "2026-11-01 10:30" },
        "はし",
        "すし",
        "うみ",
        { kana: "そら", meaning: "sky", deck: "Japanese" },
        "ねこ",
      ],
    });
    expect(out.seen!.map((x: Loose) => x.note_id)).toEqual([
      id("ねこ"),
      id("いぬ"),
      id("はし", "橋"),
      id("すし"),
      out.seen![4]!.note_id,
      id("ねこ"),
    ]);
    expect(out.seen![4]).toMatchObject({ kana: "そら", note_created: true });
    expect(out.summary).toMatchObject({ seen: 6, reviews_applied: 0, notes_created: 1 });
    expect(out.problems).toEqual([
      expect.objectContaining({ index: 3, field: "seen", status: "ambiguous", candidates: expect.any(Array) }),
      expect.objectContaining({ index: 5, field: "seen", status: "unmatched" }),
    ]);
    expect(out.notes_created).toEqual([expect.objectContaining({ kana: "そら", via: "seen" })]);
    // The created word got the deck's default directions (kana-only: kana>meaning, meaning>kana).
    expect((await cardsOf("cards", out.seen![4]!.note_id as string)).map((c) => c.direction)).toEqual([
      "kana>meaning",
      "meaning>kana",
    ]);
    // One mark per note and session; schedules, reviews and nudges untouched.
    expect(await count(`SELECT COUNT(*) AS n FROM note_seen WHERE user_id = ? AND language = 'ja'`, userId)).toBe(5);
    const bridge = await env.DB.prepare(`SELECT seen_at, session_id FROM note_seen WHERE note_id = ?`)
      .bind(id("はし", "橋"))
      .first<{ seen_at: number; session_id: string }>();
    expect(bridge).toEqual({ seen_at: Date.parse("2026-11-01T09:30:00Z"), session_id: s.session_id });
    expect(await cardsOf("cards", id("ねこ"))).toEqual(before);
    expect(await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = ?`, userId)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM card_nudges WHERE user_id = ?`, userId)).toBe(0);
  });

  it("rejects a bad time or an empty entry without writing", async () => {
    await ja.addWords("Japanese", [{ kana: "ねこ", meaning: "cat" }]);
    const s = await ja.sessionStart({ include_due: false });
    await expect(ja.sessionEnd(s.session_id, { seen: [{ kana: "ねこ", at: "nonsense" }] })).rejects.toThrow(
      /seen\[0\]: Bad at/,
    );
    await expect(ja.sessionEnd(s.session_id, { seen: [{ meaning: "cat" }] })).rejects.toThrow(/seen\[0\]/);
    expect(await count(`SELECT COUNT(*) AS n FROM note_seen WHERE user_id = ?`, userId)).toBe(0);
    expect(
      await count(`SELECT COUNT(*) AS n FROM study_sessions WHERE id = ? AND ended_at IS NULL`, s.session_id),
    ).toBe(1);
  });

  it("append keeps one mark per note and session, at the latest time", async () => {
    await ja.addWords("Japanese", [{ kana: "ねこ", meaning: "cat" }]);
    const s = await ja.sessionStart({ include_due: false });
    now += HOUR;
    await ja.sessionEnd(s.session_id, { seen: [{ kana: "ねこ", at: new Date(T0).toISOString() }] });
    await ja.sessionEnd(s.session_id, { seen: ["ねこ"], append: true });
    const rows = (await env.DB.prepare(`SELECT seen_at FROM note_seen WHERE user_id = ?`).bind(userId).all()).results;
    expect(rows).toEqual([{ seen_at: now }]);
  });
});

describe("stale_words", () => {
  it("lists words by their last lesson sighting, oldest first; ui reviews and suspended notes don't count", async () => {
    const words = await ja.addWords("Japanese", [
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "鳥", kana: "とり", meaning: "bird" },
      { kanji: "魚", kana: "さかな", meaning: "fish" },
      { kanji: "馬", kana: "うま", meaning: "horse" },
      { kanji: "牛", kana: "うし", meaning: "cow" },
    ]);
    const id = (kana: string) => words.find((w) => w.kana === kana)!.note_id;
    const s = await ja.sessionStart({ kind: "voice", include_due: false });
    await ja.sessionEnd(s.session_id, {
      seen: ["ねこ", "さかな", "うし"],
      reviews: [
        { kana: "いぬ", kanji: "犬", direction: "kanji>kana", rating: "good", reviewed_at: "2026-11-01 08:00" },
      ],
    });
    // A ui review never makes a word "seen in a lesson".
    const birdCard = await env.DB.prepare(`SELECT id FROM cards WHERE note_id = ? LIMIT 1`)
      .bind(id("とり"))
      .first<{ id: string }>();
    await ja.rate([{ card_id: birdCard!.id, rating: "good", source: "ui" }]);
    // 牛: every card suspended.
    await env.DB.prepare(`UPDATE cards SET suspended = 1 WHERE note_id = ?`).bind(id("うし")).run();
    // 魚: a chat review 5 days later is its latest sighting.
    now = T0 + 5 * DAY;
    const fishCard = await env.DB.prepare(`SELECT id FROM cards WHERE note_id = ? LIMIT 1`)
      .bind(id("さかな"))
      .first<{ id: string }>();
    await ja.rate([{ card_id: fishCard!.id, rating: "good", source: "chat" }]);

    now = T0 + 10 * DAY;
    const r = await ja.staleWords();
    expect(r).toMatchObject({ days: 7, total: 2 });
    expect(r.words).toEqual([
      expect.objectContaining({
        note_id: id("いぬ"),
        kanji: "犬",
        kana: "いぬ",
        meaning: "dog",
        deck: "Japanese",
        via: "lesson",
        days_ago: 10,
      }),
      expect.objectContaining({
        note_id: id("ねこ"),
        via: "seen",
        last_seen: new Date(T0).toISOString(),
        days_ago: 10,
      }),
    ]);
    const all = await ja.staleWords({ days: 0, limit: 2 });
    expect(all.total).toBe(3);
    expect(all.words.map((w: Loose) => w.note_id)).toEqual([id("いぬ"), id("ねこ")]);
    const recent = await ja.staleWords({ days: 3 });
    expect(recent.words.map((w: Loose) => [w.note_id, w.via])).toEqual([
      [id("いぬ"), "lesson"],
      [id("ねこ"), "seen"],
      [id("さかな"), "chat"],
    ]);
    expect((await ja.staleWords({ deck: "Other" })).total).toBe(0);
    await ja.updateNote(id("ねこ"), { tags: ["animals"] });
    expect((await ja.staleWords({ tag: "animals" })).words.map((w: Loose) => w.note_id)).toEqual([id("ねこ")]);

    // session_start lists the first ones (compact too).
    const st: Loose = await ja.sessionStart({ compact: true });
    expect(st.stale_words).toEqual({
      days: 7,
      total: 2,
      words: [expect.objectContaining({ note_id: id("いぬ") }), expect.objectContaining({ note_id: id("ねこ") })],
    });
  });

  it("German and English rows carry their own faces", async () => {
    await de.addWords("Deutsch", [
      { lemma: "Hund", article: "der", meaning: "dog" },
      { lemma: "See", article: "der", meaning: "lake" },
      { lemma: "See", article: "die", meaning: "sea" },
    ]);
    const sd = await de.sessionStart({ kind: "voice", include_due: false });
    const outDe: Loose = await de.sessionEnd(sd.session_id, {
      seen: [
        "Hund",
        "See",
        { lemma: "See", article: "die" },
        { lemma: "Katze", article: "die", meaning: "cat" },
        "Maus",
      ],
    });
    expect(outDe.seen!.map((x: Loose) => [x.lemma, x.article])).toEqual([
      ["Hund", "der"],
      ["See", "die"],
      ["Katze", "die"],
    ]);
    expect(outDe.seen![2]).toMatchObject({ note_created: true });
    expect(outDe.problems).toEqual([
      expect.objectContaining({ index: 1, field: "seen", status: "ambiguous" }),
      expect.objectContaining({ index: 4, field: "seen", status: "unmatched" }),
    ]);

    await en.addWords("English", [{ word: "go", pos: "verb", verb_forms: "went, gone", meaning: "aller" }]);
    const se = await en.sessionStart({ kind: "voice", include_due: false });
    const outEn: Loose = await en.sessionEnd(se.session_id, {
      seen: ["go", { word: "kettle", pos: "noun", meaning: "bouilloire", deck: "English" }],
    });
    expect(outEn.seen!.map((x: Loose) => x.word)).toEqual(["go", "kettle"]);
    expect(await count(`SELECT COUNT(*) AS n FROM en_notes WHERE user_id = ? AND word = 'kettle'`, userId)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM en_review_log WHERE user_id = ?`, userId)).toBe(0);

    now = T0 + 8 * DAY;
    const staleDe: Loose = await de.staleWords();
    expect(staleDe.words.map((w: Loose) => [w.lemma, w.article, w.via])).toEqual(
      expect.arrayContaining([
        ["Hund", "der", "seen"],
        ["Katze", "die", "seen"],
      ]),
    );
    expect(staleDe.total).toBe(3);
    const staleEn: Loose = await en.staleWords();
    expect(staleEn.words.map((w: Loose) => [w.word, w.pos]).sort()).toEqual([
      ["go", "verb"],
      ["kettle", "noun"],
    ]);
    // Languages don't mix.
    expect((await ja.staleWords({ days: 0 })).total).toBe(0);
    const st: Loose = await en.sessionStart({ compact: true });
    expect(st.stale_words).toMatchObject({ days: 7, total: 2 });
  });
});

describe("recent_lessons", () => {
  it("leaves out empty sessions and counts them", async () => {
    await ja.addWords("Japanese", [{ kana: "ねこ", meaning: "cat" }]);
    for (let i = 0; i < 3; i++) {
      now += HOUR;
      const s = await ja.sessionStart({ include_due: false });
      if (i === 0) await ja.sessionEnd(s.session_id, { lesson_note: "first" });
      if (i === 1) await ja.sessionEnd(s.session_id, { seen: ["ねこ"] });
      if (i === 2)
        await ja.sessionEnd(s.session_id, { reviews: [{ kana: "ねこ", direction: "kana>meaning", rating: "good" }] });
    }
    // Two empty sessions ended by session_end, one auto-closed after 12 h.
    for (let i = 0; i < 2; i++) {
      now += HOUR;
      const s = await ja.sessionStart({ include_due: false });
      await ja.sessionEnd(s.session_id, {});
    }
    now += HOUR;
    await ja.sessionStart({ include_due: false });
    now += 13 * HOUR;
    const st: Loose = await ja.sessionStart({ include_due: false, compact: true });
    expect(st.recent_lessons.map((l: Loose) => l.reviews)).toEqual([1, 0, 0]);
    expect(st.recent_lessons.at(-1)!.lesson_note).toBe("first");
    expect(st.empty_sessions_skipped).toBe(3);
    const h = await ja.lessonHistory();
    expect(h.lessons).toHaveLength(3);
    expect(h.empty_sessions_skipped).toBe(3);
    // Only the window the lessons shown cover.
    expect((await ja.lessonHistory({ limit: 1 })).empty_sessions_skipped).toBe(3);
  });

  it("no count when nothing was skipped", async () => {
    const s = await ja.sessionStart({ include_due: false });
    await ja.sessionEnd(s.session_id, { lesson_note: "x" });
    const st: Loose = await ja.sessionStart({ include_due: false, compact: true });
    expect(st).not.toHaveProperty("empty_sessions_skipped");
    expect(st).not.toHaveProperty("stale_words");
  });
});

describe("struggled_since", () => {
  it("gives the last failed review's id, ready for regrade_reviews", async () => {
    const [w] = await ja.addWords("Japanese", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    const s = await ja.sessionStart({ kind: "voice", include_due: false });
    await ja.sessionEnd(s.session_id, {
      reviews: [{ kanji: "猫", kana: "ねこ", direction: "kanji>kana", rating: "again", answer: "ねこ" }],
    });
    now += HOUR;
    const st: Loose = await ja.sessionStart({ include_due: false, since: new Date(T0 - HOUR).toISOString() });
    const entry: { last_failed: { review_id: string } } = st.decks[0].struggled_since[0];
    const hist = await ja.noteHistory(w!.note_id);
    expect(entry.last_failed.review_id).toBe((hist.history as { review_id: string }[])[0]!.review_id);
    const re = await ja.regradeReviews([{ review_id: entry.last_failed.review_id, rating: "good" }]);
    expect(re).toBeTruthy();
  });
});
