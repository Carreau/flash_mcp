import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { compactSessionEnd } from "../src/db/core";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";

// Teacher requests of 2026-11-27: session_end dry_run, basic notes by content
// (front_contains / back_contains), nudges by content, compact results, voice
// review times, early reviews without an interval.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let now = Date.parse("2026-11-20T09:00:00Z");
const clock = () => now;

let ja: Store;
let de: StoreDe;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-20T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  ja = new Store(env.DB, userId, clock);
  de = new StoreDe(env.DB, userId, clock);
});

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

async function cardOf(store: Store, kana: string, direction: string) {
  const n = (await store.lookup({ verbose: true, words: [{ kana }] })).words[0]!;
  const note = await store.getNote(n.note_id!);
  return note.cards.find((c) => c.direction === direction)!.card_id;
}

describe("session_end dry_run", () => {
  it("reports matches, creations and problems, writes nothing, and the real call still applies", async () => {
    await ja.addWords("JP", [
      { kana: "コンロ", meaning: "stove" },
      { kanji: "紙", kana: "かみ", meaning: "paper" },
      { kanji: "髪", kana: "かみ", meaning: "hair" },
    ]);
    const s = await ja.sessionStart({ kind: "text", include_due: false });
    const body = {
      reviews: [
        { kana: "コンロ", direction: "meaning>kana" as const, rating: "again" as const },
        { kana: "せんざい", meaning: "detergent", direction: "meaning>kana" as const, rating: "again" as const },
        { kana: "かみ", direction: "kanji>kana" as const, rating: "good" as const },
        { kana: "とり", direction: "kana>meaning" as const, rating: "good" as const },
      ],
      add_words: [
        { kanji: "紙", kana: "かみ", meaning: "paper" },
        { kanji: "鳥", kana: "とり", meaning: "bird" },
      ],
      nudges: [{ kana: "コンロ", direction: "kana>meaning", action: "sooner" as const, reason: "lesson 35" }],
      deck: "JP",
    };
    const reviewsBefore = await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = ?`, userId);
    const notesBefore = await count(`SELECT COUNT(*) AS n FROM notes WHERE user_id = ?`, userId);
    const dry: any = await ja.sessionEndDryRun(s.session_id, body);
    const konro = await cardOf(ja, "コンロ", "meaning>kana");
    expect(dry).toMatchObject({ dry_run: true, summary: { reviews_applied: 3, notes_created: 2, problems: 1 } });
    expect(dry.reviews).toEqual([
      expect.objectContaining({
        index: 0,
        status: "matched",
        card_id: konro,
        kana: "コンロ",
        direction: "meaning>kana",
      }),
      expect.objectContaining({
        index: 1,
        status: "would_create",
        direction: "meaning>kana",
        note: expect.objectContaining({ kana: "せんざい", meaning: "detergent", deck: "JP" }),
      }),
      { index: 2, status: "ambiguous" },
      // とり is created by add_words in the same call: no ids yet.
      expect.objectContaining({ index: 3, status: "matched", new_note: "add_words", new_card: true, kana: "とり" }),
    ]);
    expect(dry.problems).toEqual([expect.objectContaining({ index: 2, status: "ambiguous" })]);
    expect(dry.add_words).toEqual([
      expect.objectContaining({ index: 0, status: "duplicate", note_id: expect.any(String) }),
      expect.objectContaining({ index: 1, status: "would_create", kanji: "鳥" }),
    ]);
    expect(dry.nudges).toEqual([
      expect.objectContaining({ index: 0, direction: "kana>meaning", action: "sooner", card_id: expect.any(String) }),
    ]);
    // Nothing written: no reviews, notes or nudges, and the session is still open.
    expect(await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = ?`, userId)).toBe(reviewsBefore);
    expect(await count(`SELECT COUNT(*) AS n FROM notes WHERE user_id = ?`, userId)).toBe(notesBefore);
    expect(await count(`SELECT COUNT(*) AS n FROM card_nudges WHERE user_id = ?`, userId)).toBe(0);
    expect(
      await count(`SELECT COUNT(*) AS n FROM study_sessions WHERE id = ? AND ended_at IS NULL`, s.session_id),
    ).toBe(1);

    // The same body for real: applied (not a duplicate).
    const real = await ja.sessionEnd(s.session_id, body);
    expect(real).not.toHaveProperty("duplicate_request");
    expect(real.summary).toMatchObject({ reviews_applied: 3, notes_created: 2, nudges: 1 });
    // A dry run of an applied request says so.
    expect(await ja.sessionEndDryRun(s.session_id, body)).toMatchObject({ dry_run: true, duplicate_request: true });
  });

  it("validation errors still throw", async () => {
    const s = await ja.sessionStart({ include_due: false });
    await expect(ja.sessionEndDryRun(s.session_id, { reviews: [{ kana: "ねこ", rating: "good" }] })).rejects.toThrow(
      /direction is required/,
    );
  });

  it("German: matched / would_create / unmatched", async () => {
    await de.addWords("German", [{ entry: "der Herd, die Herde", meaning: "stove" }]);
    const s = await de.sessionStart({ include_due: false });
    const dry: any = await de.sessionEndDryRun(s.session_id, {
      reviews: [
        { lemma: "Herd", direction: "meaning>de", rating: "again" },
        { lemma: "Spülmittel", article: "das", meaning: "detergent", direction: "meaning>de", rating: "again" },
        { lemma: "Gurke", direction: "de>meaning", rating: "good" },
      ],
      add_basic: [{ front: "Ich koche.", back: "I cook." }],
    });
    expect(dry.reviews.map((r: any) => [r.index, r.status])).toEqual([
      [0, "matched"],
      [1, "would_create"],
      [2, "unmatched"],
    ]);
    expect(dry.reviews[0]).toMatchObject({ lemma: "Herd", article: "der", card_id: expect.any(String) });
    expect(dry.add_basic).toEqual([expect.objectContaining({ index: 0, status: "would_create" })]);
    expect(await count(`SELECT COUNT(*) AS n FROM de_notes WHERE user_id = ?`, userId)).toBe(1);
  });
});

describe("basic notes by content", () => {
  it("front_contains / back_contains ignore case, spaces and furigana; ambiguous and unmatched are skipped", async () => {
    await ja.addBasic("Sentences", [
      { front: "{今日|きょう}は 雨です", back: "It rains today" },
      { front: "明日は雨です", back: "It will rain tomorrow" },
      { front: "Good Morning", back: "おはよう" },
    ]);
    await ja.addBasic("Other", [{ front: "明日は晴れです", back: "Sunny tomorrow" }]);
    const s = await ja.sessionStart({ include_due: false });
    const res = await ja.sessionEnd(s.session_id, {
      reviews: [
        { front_contains: "今日は雨", rating: "good" },
        { back_contains: "good", rating: "again" }, // nothing on the back
        { front_contains: "good  morning", rating: "hard" },
        { front_contains: "明日", rating: "good" }, // one in Sentences, one in Other → deck narrows below
        { front_contains: "明日", deck: "Other", rating: "good" },
        { front_contains: "は", back_contains: "rain", rating: "easy" }, // two match both
      ],
    });
    expect(res.reviews.map((r) => [r.index, r.front, r.direction])).toEqual([
      [0, "{今日|きょう}は 雨です", "front>back"],
      [2, "Good Morning", "front>back"],
      [4, "明日は晴れです", "front>back"],
    ]);
    expect(res.problems.map((p) => [p.index, p.status])).toEqual([
      [1, "unmatched"],
      [3, "ambiguous"],
      [5, "ambiguous"],
    ]);
    expect(res.problems[1]!.candidates).toHaveLength(2);
    expect(res.problems[2]!.candidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ note_id: expect.any(String), back: "It rains today" })]),
    );
  });

  it("German basic notes too", async () => {
    await de.addBasic("Sätze", [{ front: "Ich habe Hunger.", back: "I am hungry." }]);
    const s = await de.sessionStart({ include_due: false });
    const res = await de.sessionEnd(s.session_id, { reviews: [{ back_contains: "AM HUNGRY", rating: "good" }] });
    expect(res.reviews[0]).toMatchObject({ front: "Ich habe Hunger.", direction: "front>back" });
  });
});

describe("nudges by content", () => {
  it("nudge_cards: a direction, all active cards, and problems instead of throwing", async () => {
    await ja.addWords("JP", [
      { kanji: "洗濯機", kana: "せんたくき", meaning: "washing machine" },
      { kanji: "紙", kana: "かみ", meaning: "paper" },
      { kanji: "髪", kana: "かみ", meaning: "hair" },
    ]);
    const res = await ja.nudgeCards([
      { kana: "せんたくき", direction: "meaning>kana", action: "sooner", reason: "used unprompted in lesson 35" },
      { kanji: "紙", kana: "かみ", action: "suspend" },
      { kana: "かみ", action: "sooner" },
      { kana: "ふじさん", action: "sooner" },
      { kana: "せんたくき", direction: "kana>kanji", action: "sooner" },
    ]);
    expect(res.nudges.filter((n) => n.index === 0)).toEqual([
      expect.objectContaining({ direction: "meaning>kana", action: "sooner", note_id: expect.any(String) }),
    ]);
    // No direction: every active card of 紙.
    expect(
      res.nudges
        .filter((n) => n.index === 1)
        .map((n) => n.direction)
        .sort(),
    ).toEqual(["kana>meaning", "kanji>kana", "kanji>meaning", "meaning>kana"]);
    expect(res.problems.map((p) => [p.index, p.status])).toEqual([
      [2, "ambiguous"],
      [3, "unmatched"],
      [4, "not_applicable"],
    ]);
    expect(res.problems[0]!.candidates).toHaveLength(2);
    const note = await ja.getNote(res.nudges[1]!.note_id!);
    expect(note.cards.every((c) => c.suspended)).toBe(true);
    // Suspended cards are not "active": unsuspend without direction still reaches them.
    const back = await ja.nudgeCards([{ kanji: "紙", kana: "かみ", action: "unsuspend" }]);
    expect(back.nudges).toHaveLength(4);
  });

  it("basic notes by front_contains, and session_end nudges by content", async () => {
    await ja.addBasic("Sentences", [{ front: "雨が降っています", back: "It is raining" }]);
    await ja.addWords("JP", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    const s = await ja.sessionStart({ include_due: false });
    const res: any = await ja.sessionEnd(s.session_id, {
      nudges: [
        { front_contains: "降って", action: "due", due: "2026-12-01 09:00" },
        { kana: "いぬ", direction: "kanji>kana", action: "sooner" },
      ],
    });
    expect(res.summary).toMatchObject({ nudges: 1, nudge_problems: 1 });
    expect(res.nudges).toEqual([expect.objectContaining({ index: 0, direction: "front>back", action: "due" })]);
    expect(res.nudge_problems).toEqual([expect.objectContaining({ index: 1, status: "unmatched" })]);
  });

  it("German: {lemma, article, direction}", async () => {
    await de.addWords("German", [
      { lemma: "See", article: "der", meaning: "lake" },
      { lemma: "See", article: "die", meaning: "sea" },
    ]);
    const res = await de.nudgeCards([
      { lemma: "See", article: "die", direction: "meaning>de", action: "sooner" },
      { lemma: "See", action: "sooner" },
    ]);
    expect(res.nudges).toEqual([expect.objectContaining({ index: 0, direction: "meaning>de" })]);
    expect(res.problems).toEqual([expect.objectContaining({ index: 1, status: "ambiguous" })]);
    await expect(de.nudgeCards([{ lemma: "See", direction: "kanji>kana", action: "sooner" }])).rejects.toThrow(
      /not a word direction/,
    );
  });
});

describe("compact results", () => {
  it("session_end: summary, problems, notes created; no per-review blocks", async () => {
    await ja.addWords("JP", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    const s = await ja.sessionStart({ include_due: false });
    const full = await ja.sessionEnd(s.session_id, {
      deck: "JP",
      reviews: [
        { kana: "ねこ", direction: "kanji>kana", rating: "good" },
        { kana: "ねこ", direction: "kanji>meaning", rating: "again", deck: "Wrong" },
        { kana: "いぬ", kanji: "犬", meaning: "dog", direction: "meaning>kana", rating: "hard" },
        { kana: "とり", direction: "kana>meaning", rating: "good" },
      ],
      nudges: [{ kana: "ふじ", action: "sooner" }],
    });
    const c: any = compactSessionEnd(full);
    expect(c).not.toHaveProperty("reviews");
    expect(c.summary).toMatchObject({ reviews_applied: 3, ratings: { good: 1, again: 1, hard: 1 } });
    expect(c.notes_created).toEqual([{ note_id: expect.any(String), kanji: "犬", kana: "いぬ" }]);
    expect(c.problems).toEqual([expect.objectContaining({ index: 3, status: "unmatched" })]);
    expect(c.deck_mismatch).toEqual([{ index: 1, note_id: expect.any(String), requested: "Wrong", actual: "JP" }]);
    expect(c.nudge_problems).toEqual([expect.objectContaining({ index: 0, status: "unmatched" })]);
    expect(c).not.toHaveProperty("add_words");
    expect(JSON.stringify(c).length).toBeLessThan(JSON.stringify(full).length / 2);
  });

  it("German: fuzzy matches are listed", async () => {
    await de.addWords("German", [{ entry: "der Schlüssel, die Schlüssel", meaning: "key" }]);
    const s = await de.sessionStart({ include_due: false });
    const c: any = compactSessionEnd(
      await de.sessionEnd(s.session_id, { reviews: [{ lemma: "Schlüsel", direction: "de>meaning", rating: "good" }] }),
    );
    expect(c.fuzzy).toEqual([
      { index: 0, note_id: expect.any(String), direction: "de>meaning", fuzzy: true, matched_lemma: "Schlüssel" },
    ]);
  });

  it("lookup: identity, deck, active directions, trap; verbose keeps the schedules", async () => {
    await ja.addWords("JP", [{ kanji: "猫", kana: "ねこ", meaning: "cat", trap: "not 描" }]);
    const n = (await ja.lookup({ words: [{ kana: "ねこ" }, { kana: "いぬ" }] })).words;
    await ja.setDirections(n[0]!.note_id!, [], ["meaning>kana"]);
    const res = (await ja.lookup({ words: [{ kana: "ねこ" }, { kana: "いぬ" }] })).words;
    expect(res[0]).toEqual({
      found: true,
      status: "found",
      note_id: expect.any(String),
      kanji: "猫",
      kana: "ねこ",
      deck: "JP",
      directions: ["kana>meaning", "kanji>kana", "kanji>meaning"],
      trap: "not 描",
    });
    expect(res[1]).toMatchObject({ found: false, status: "not_found", query: { kana: "いぬ" } });
    const verbose = (await ja.lookup({ verbose: true, words: [{ kana: "ねこ" }] })).words[0]!;
    expect(verbose.cards).toHaveLength(4);

    await de.addWords("German", [{ entry: "der Tisch, die Tische", meaning: "table" }]);
    expect((await de.lookup({ words: [{ lemma: "Tisch" }] })).words[0]).toEqual({
      found: true,
      status: "found",
      note_id: expect.any(String),
      lemma: "Tisch",
      article: "der",
      pos: "noun",
      deck: "German",
      directions: ["de>meaning", "meaning>de"],
    });
  });
});

describe("voice sessions: untimed reviews spread over the lesson", () => {
  it("spreads untimed reviews evenly in order; explicit times are kept; text sessions use now", async () => {
    await ja.addWords("JP", [
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
    ]);
    const start = now;
    const s = await ja.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const res = await ja.sessionEnd(s.session_id, {
      reviews: [
        { kana: "ねこ", direction: "kanji>kana", rating: "good" },
        { kana: "いぬ", direction: "kanji>kana", rating: "good", reviewed_at: "2026-11-20T09:05:00Z" },
        { kana: "ねこ", direction: "kanji>meaning", rating: "good" },
        { kana: "いぬ", direction: "kanji>meaning", rating: "again" },
      ],
    });
    const at = res.reviews.map((r) => Date.parse(r.reviewed_at!));
    expect(at).toEqual([
      start + HOUR / 4,
      Date.parse("2026-11-20T09:05:00Z"),
      start + HOUR / 2,
      start + (3 * HOUR) / 4,
    ]);

    const t = await ja.sessionStart({ kind: "text", include_due: false });
    now += HOUR;
    const text = await ja.sessionEnd(t.session_id, {
      reviews: [{ kana: "ねこ", direction: "kana>meaning", rating: "good" }],
    });
    expect(Date.parse(text.reviews[0]!.reviewed_at!)).toBe(now);
  });

  it("an auto-closed voice session spreads up to its close time (German)", async () => {
    await de.addWords("German", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    const s = await de.sessionStart({ kind: "voice", include_due: false });
    const start = now;
    now += 13 * HOUR;
    await de.sessionStart({ include_due: false }); // auto-closes s at its start (no reviews logged)
    now += HOUR;
    const res = await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "Hund", direction: "de>meaning", rating: "good" },
        { lemma: "Hund", direction: "meaning>de", rating: "good" },
      ],
    });
    expect((res as { was_auto_closed?: boolean }).was_auto_closed).toBe(true);
    // Closed at its start: every untimed review lands there, never "now" 14 hours later.
    expect(res.reviews.map((r) => Date.parse(r.reviewed_at!))).toEqual([start, start]);
  });
});

describe("early reviews", () => {
  it("interval_days is null (schedule unchanged), in rate and session_end", async () => {
    await ja.addWords("JP", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    const card = await cardOf(ja, "ねこ", "kanji>kana");
    now += 3 * DAY;
    const [r] = await ja.rate([{ card_id: card, rating: "good", early: true }]);
    expect(r).toMatchObject({ early: true, schedule_changed: false, interval_days: null });
    const s = await ja.sessionStart({ include_due: false });
    const res = await ja.sessionEnd(s.session_id, {
      reviews: [{ kana: "ねこ", direction: "kanji>meaning", rating: "good", early: true }],
    });
    expect(res.reviews[0]).toMatchObject({ early: true, interval_days: null });

    await de.addWords("German", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    const ds = await de.sessionStart({ include_due: false });
    const dres = await de.sessionEnd(ds.session_id, {
      reviews: [{ lemma: "Hund", direction: "de>meaning", rating: "good", early: true }],
    });
    expect(dres.reviews[0]).toMatchObject({ early: true, interval_days: null });
  });
});

// Teacher requests of 2026-12-01: search filters, session bookkeeping.
describe("teacher requests 2026-12-01", () => {
  it("front_contains with no basic note suggests word notes that contain the text", async () => {
    await ja.addWords("Japanese", [
      { kanji: "まだ 思い出せません", kana: "まだ おもいだせません", meaning: "I still can't recall" },
    ]);
    const s = await ja.sessionStart({ include_due: false });
    const res = await ja.sessionEnd(s.session_id, {
      reviews: [{ front_contains: "still can't recall", rating: "good" }],
    });
    expect(res.problems[0]).toMatchObject({
      status: "unmatched",
      word_candidates: [{ kana: "まだ おもいだせません", meaning: "I still can't recall" }],
    });
    // German too.
    await de.addWords("Deutsch", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    const sd = await de.sessionStart({ include_due: false });
    const dres = await de.sessionEnd(sd.session_id, { reviews: [{ front_contains: "dog", rating: "good" }] });
    expect(dres.problems[0]).toMatchObject({ status: "unmatched", word_candidates: [{ lemma: "Hund" }] });
  });

  it("search_notes filters suspended notes", async () => {
    const [a, b] = await ja.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
    ]);
    await ja.setDirections(a!.note_id, [], ["kanji>kana"]);
    const ids = async (suspended?: boolean) =>
      (await ja.searchNotes({ suspended })).map((n: { note_id: string }) => n.note_id).sort();
    expect(await ids(true)).toEqual([a!.note_id]);
    expect(await ids(false)).toEqual([b!.note_id]);
    expect((await ids()).length).toBe(2);
    await de.addWords("Deutsch", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    expect(await de.searchNotes({ suspended: true })).toEqual([]);
  });
});

describe("new_order per deck", () => {
  it("orders new notes oldest, newest or shuffled; listed by list_decks", async () => {
    for (const [kanji, kana] of [
      ["一", "いち"],
      ["二", "に"],
      ["三", "さん"],
    ] as const) {
      await ja.addWords("Japanese", [{ kanji, kana, meaning: kana }]);
      now += HOUR;
    }
    const order = async () => (await ja.getDue({ deck: "Japanese", new_limit: 10 })).items.map((i) => i.faces.kana);
    expect(await order()).toEqual(["いち", "に", "さん"]);
    await ja.updateDeck("Japanese", { new_order: "newest" });
    expect(await order()).toEqual(["さん", "に", "いち"]);
    expect((await ja.listDecks())[0]).toMatchObject({ new_order: "newest" });
    await ja.updateDeck("Japanese", { new_order: "random" });
    expect((await order()).sort()).toEqual(["いち", "さん", "に"]);
    await ja.updateDeck("Japanese", { new_order: null });
    expect(await order()).toEqual(["いち", "に", "さん"]);
    expect((await ja.listDecks())[0]).not.toHaveProperty("new_order");
    await expect(ja.updateDeck("Japanese", { new_order: "sideways" as never })).rejects.toThrow(/new_order/);
    // German decks too.
    await de.addWords("Deutsch", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    now += HOUR;
    await de.addWords("Deutsch", [{ lemma: "Katze", article: "die", meaning: "cat" }]);
    await de.updateDeck("Deutsch", { new_order: "newest" });
    expect(JSON.stringify((await de.getDue({ deck: "Deutsch" })).items[0]!.faces)).toContain("Katze");
  });
});
