import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store, UserError } from "../src/db/store";

const DAY = 86_400_000;
let now = Date.parse("2026-11-01T09:00:00Z");
const clock = () => now;

async function makeUser(email: string) {
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(id, email)
    .run();
  return new Store(env.DB, id, clock);
}

let store: Store;
beforeEach(async () => {
  now = Date.parse("2026-11-01T09:00:00Z");
  store = await makeUser(`u${crypto.randomUUID()}@example.com`);
});

describe("notes", () => {
  it("creates word notes with the right cards and dedupes", async () => {
    const [inu, satou] = await store.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["animals"] },
      { kana: "さとう", meaning: "sugar" },
    ]);
    expect(inu!.cards).toHaveLength(4);
    expect(satou!.cards).toEqual(["kana>meaning", "meaning>kana"]);
    const again = await store.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog!" }]);
    expect(again[0]).toMatchObject({ status: "exists", note_id: inu!.note_id });
    const decks = await store.listDecks();
    expect(decks).toMatchObject([{ name: "Japanese", notes: 2, cards: 6, due_reviews: 0, new_cards: 6 }]);
  });

  it("adds basic notes, reversible ones get two cards", async () => {
    const out = await store.addBasic("Grammar", [
      { front: "さわっても いい?", back: "Can I touch it?" },
      { front: "once more, please", back: "もういちど おねがいします", reversible: true },
    ]);
    expect(out.map((o) => o.cards)).toEqual([["front>back"], ["front>back", "back>front"]]);
  });

  it("adding kanji to a kana-only word creates kanji cards; set_directions suspends", async () => {
    const [w] = await store.addWords("Japanese", [{ kana: "さとう", meaning: "sugar" }]);
    const updated = await store.updateNote(w!.note_id, { kanji: "砂糖" });
    expect(updated.cards.map((c) => c.direction).sort()).toEqual(
      ["kana>meaning", "kanji>kana", "kanji>meaning", "meaning>kana"].sort(),
    );
    const after = await store.setDirections(w!.note_id, [], ["kanji>meaning"]);
    expect(after.cards.find((c) => c.direction === "kanji>meaning")!.suspended).toBe(true);
    expect(after.enabled_directions).not.toContain("kanji>meaning");
  });

  it("rejects a word direction on a basic note", async () => {
    const [b] = await store.addBasic("Grammar", [{ front: "a", back: "b" }]);
    await expect(store.setDirections(b!.note_id, ["kanji>kana"])).rejects.toBeInstanceOf(UserError);
  });

  it("add_basic lists kanji without furigana markup", async () => {
    const [marked, bare] = await store.addBasic("Grammar", [
      { front: "I eat sushi today", back: "{今日|きょう}は{寿司|すし}を{食|た}べます" },
      { front: "I eat sushi", back: "寿司を{食|た}べます" },
    ]);
    expect(marked).not.toHaveProperty("unmarked_kanji");
    expect(bare).toMatchObject({ unmarked_kanji: ["寿司"] });
  });

  it("search matches kanji, kana and meaning", async () => {
    await store.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
    ]);
    expect((await store.searchNotes({ query: "ねこ" })).map((n) => n.kanji)).toEqual(["猫"]);
    expect((await store.searchNotes({ query: "dog" })).map((n) => n.kanji)).toEqual(["犬"]);
    expect(await store.searchNotes({ query: "犬", deck: "Nope" })).toEqual([]);
  });

  it("users cannot see each other's data", async () => {
    const [w] = await store.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const other = await makeUser("other@example.com");
    expect(await other.listDecks()).toEqual([]);
    expect(await other.searchNotes({})).toEqual([]);
    await expect(other.getNote(w!.note_id)).rejects.toBeInstanceOf(UserError);
    const due = await store.getDue({});
    await expect(
      other.rate([{ card_id: due.items[0]!.prompts[0]!.ask[0]!.card_id, rating: "good" }]),
    ).rejects.toBeInstanceOf(UserError);
    // Same word for another user is not a duplicate.
    expect((await other.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]))[0]!.status).toBe(
      "created",
    );
  });
});

describe("review", () => {
  it("get_due groups a new word into one prompt: show kanji, ask kana + meaning", async () => {
    await store.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const due = await store.getDue({});
    expect(due.items).toHaveLength(1);
    const [p] = due.items[0]!.prompts;
    expect(p!.show).toBe("kanji");
    expect(p!.ask.map((a) => a.face)).toEqual(["kana", "meaning"]);
  });

  it("rating some directions holds back siblings for the gap, then they come due", async () => {
    await store.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const p = (await store.getDue({})).items[0]!.prompts[0]!;
    const res = await store.rate(p.ask.map((a) => ({ card_id: a.card_id, rating: "good" as const })));
    expect(res.every((r) => Date.parse(r.next_due!) > now)).toBe(true);
    expect((await store.getDue({})).items).toEqual([]);
    now += 7 * 3_600_000;
    // The kanji cards are back too: "good" on a new card is a short learning step.
    const all = await store.getDue({ all_prompts: true });
    expect(all.items[0]!.prompts.map((x) => x.show).sort()).toEqual(["kana", "kanji", "meaning"]);
  });

  it("a backdated lesson rating replays history to the same result as in-order rating", async () => {
    const [a] = await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const [b] = await (await makeUser("b@example.com")).addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    void b;
    const cardA = (await store.getNote(a!.note_id)).cards.find((c) => c.direction === "kanji>kana")!.card_id;

    const t1 = now + 1 * DAY;
    const t2 = now + 2 * DAY;
    // Out of order: today's self review first, then yesterday's lesson.
    now = t2;
    await store.rate([{ card_id: cardA, rating: "good", source: "self" }]);
    const res = await store.rate([
      { card_id: cardA, rating: "again", reviewed_at: new Date(t1).toISOString(), source: "lesson" },
    ]);
    expect(res[0]!.replayed_history).toBe(true);
    const outOfOrder = (await store.getNote(a!.note_id)).cards.find((c) => c.direction === "kanji>kana")!;

    // In order on a fresh copy.
    const s2 = await makeUser("c@example.com");
    const [c] = await s2.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const cardC = (await s2.getNote(c!.note_id)).cards.find((x) => x.direction === "kanji>kana")!.card_id;
    await s2.rate([{ card_id: cardC, rating: "again", reviewed_at: t1 }]);
    await s2.rate([{ card_id: cardC, rating: "good", reviewed_at: t2 }]);
    const inOrder = (await s2.getNote(c!.note_id)).cards.find((x) => x.direction === "kanji>kana")!;

    expect({ ...outOfOrder, card_id: "" }).toEqual({ ...inOrder, card_id: "" });
  });

  it("rejects future timestamps and unknown ratings", async () => {
    const [w] = await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const card = (await store.getNote(w!.note_id)).cards[0]!.card_id;
    await expect(store.rate([{ card_id: card, rating: "good", reviewed_at: now + DAY }])).rejects.toThrow(/future/);
    await expect(store.rate([{ card_id: card, rating: "meh" as never }])).rejects.toThrow(/rating/);
  });

  it("stats are per direction and history is per note", async () => {
    const [w] = await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const note = await store.getNote(w!.note_id);
    const byDir = Object.fromEntries(note.cards.map((c) => [c.direction, c.card_id]));
    await store.rate([
      { card_id: byDir["kanji>kana"]!, rating: "good", answer: "いぬ" },
      { card_id: byDir["kanji>meaning"]!, rating: "again", answer: "cat" },
    ]);
    const stats = await store.stats({});
    const kk = stats.by_direction.find((d) => d.direction === "kanji>kana")!;
    const km = stats.by_direction.find((d) => d.direction === "kanji>meaning")!;
    expect(kk).toMatchObject({ reviews_in_window: 1, retention_in_window: 1 });
    expect(km).toMatchObject({ reviews_in_window: 1, retention_in_window: 0 });
    const hist = await store.noteHistory(w!.note_id);
    expect(hist.history.map((h) => [h.direction, h.rating, h.answer])).toEqual([
      ["kanji>kana", "good", "いぬ"],
      ["kanji>meaning", "again", "cat"],
    ]);
  });

  it("deleting a note removes its cards and history", async () => {
    const [w] = await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const card = (await store.getNote(w!.note_id)).cards[0]!.card_id;
    await store.rate([{ card_id: card, rating: "good" }]);
    await store.deleteNote(w!.note_id);
    const left = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM cards WHERE note_id = ?1) + (SELECT COUNT(*) FROM review_log WHERE card_id = ?2) AS n`,
    )
      .bind(w!.note_id, card)
      .first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it("search returns up to 100 notes (no D1 parameter-limit crash) and escapes LIKE wildcards", async () => {
    const words = Array.from({ length: 100 }, (_, i) => ({ kana: `か${i}`, meaning: `w${i}` }));
    await store.addWords("Big", words);
    await store.addWords(
      "Big",
      words.map((w) => ({ ...w, kana: `き${w.kana}` })),
    );
    expect(await store.searchNotes({ limit: 100 })).toHaveLength(100);
    await store.addBasic("Big", [{ front: "100% sure", back: "x" }]);
    expect((await store.searchNotes({ query: "%" })).map((n) => n.front)).toEqual(["100% sure"]);
  });

  it("a card failed together with its sibling still comes back for relearning within minutes", async () => {
    await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const p = (await store.getDue({})).items[0]!.prompts[0]!;
    // Get both past the new state first, a day apart.
    await store.rate(p.ask.map((a) => ({ card_id: a.card_id, rating: "good" as const })));
    now += 3 * DAY;
    const kana = p.ask.find((a) => a.face === "kana")!.card_id;
    const meaning = p.ask.find((a) => a.face === "meaning")!.card_id;
    await store.rate([
      { card_id: kana, rating: "again" },
      { card_id: meaning, rating: "good" },
    ]);
    now += 15 * 60_000;
    const due = await store.getDue({ all_prompts: true });
    const asked = due.items.flatMap((i) => i.prompts.flatMap((x) => x.ask.map((a) => a.card_id)));
    expect(asked).toContain(kana);
    expect(asked).not.toContain(meaning);
  });

  it("rate is all-or-nothing and keeps input order for equal timestamps", async () => {
    const [w] = await store.addWords("A", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const card = (await store.getNote(w!.note_id)).cards[0]!.card_id;
    await expect(
      store.rate([
        { card_id: card, rating: "good" },
        { card_id: "missing", rating: "good" },
      ]),
    ).rejects.toThrow(/No card missing/);
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM review_log WHERE card_id = ?`)
      .bind(card)
      .first<{ n: number }>();
    expect(n!.n).toBe(0);

    // Lesson: again then good at the same time, entered after a later self review -> replay.
    now += 2 * DAY;
    await store.rate([{ card_id: card, rating: "good" }]);
    const lesson = new Date(now - DAY).toISOString();
    const res = await store.rate([
      { card_id: card, rating: "again", reviewed_at: lesson, source: "lesson" },
      { card_id: card, rating: "good", reviewed_at: lesson, source: "lesson" },
    ]);
    expect(res.every((r) => r.replayed_history)).toBe(true);
    const hist = await store.noteHistory(w!.note_id);
    expect(hist.history.map((h) => h.rating)).toEqual(["again", "good", "good"]);
  });
});

describe("nudges", () => {
  const DAY = 86_400_000;
  async function reviewedCard() {
    const [w] = await store.addWords("Japanese", [{ kanji: "寿司", kana: "すし", meaning: "sushi" }]);
    const note = await store.getNote(w!.note_id);
    const card = note.cards.find((c) => c.direction === "kanji>kana")!;
    await store.rate([{ card_id: card.card_id, rating: "good" }]);
    now += 2 * DAY;
    await store.rate([{ card_id: card.card_id, rating: "good" }]);
    return { note_id: w!.note_id, card_id: card.card_id };
  }

  it("later moves a card forward by part of a good review, once a day", async () => {
    const { note_id, card_id } = await reviewedCard();
    now += 1 * DAY;
    const before = (await store.getNote(note_id)).cards.find((c) => c.card_id === card_id)!;
    const [half] = (await store.nudgeCards([{ card_id, action: "later", weight: 0.5, reason: "used in a sentence" }]))
      .nudges as any[];
    expect(half.after.stability_days).toBeGreaterThan(half.before.stability_days);
    expect(Date.parse(half.after.due)).toBeGreaterThanOrEqual(Date.parse(before.due!));
    const [again] = (await store.nudgeCards([{ card_id, action: "later" }])).nudges as any[];
    expect(again.skipped).toMatch(/24 h/);
    const hist = await store.noteHistory(note_id);
    expect(hist.nudges).toMatchObject([{ action: "later", weight: 0.5, reason: "used in a sentence" }]);
  });

  it("sooner makes a card due now without a lapse; reset, due and suspend work", async () => {
    const { note_id, card_id } = await reviewedCard();
    const [s] = (await store.nudgeCards([{ card_id, action: "sooner" }])).nudges as any[];
    expect(Date.parse(s.after.due)).toBeLessThanOrEqual(now);
    const card = (await store.getNote(note_id)).cards.find((c) => c.card_id === card_id)!;
    expect(card.lapses).toBe(0);
    expect(card.is_due).toBe(true);

    const [d] = (
      await store.nudgeCards([{ card_id, action: "due", due: "2026-12-24 09:00" }], {
        tz: "Europe/Paris",
      })
    ).nudges as any[];
    expect(d.after.due).toBe("2026-12-24T08:00:00.000Z");
    const [p] = (await store.nudgeCards([{ card_id, action: "suspend" }])).nudges as any[];
    expect(p.after.suspended).toBe(true);
    now += 60_000;
    const [r] = (await store.nudgeCards([{ card_id, action: "reset" }])).nudges as any[];
    expect(r.after.state).toBe("new");
    // Reset sticks even when an older review is replayed later.
    await store.rate([{ card_id, rating: "good", reviewed_at: now - 3 * DAY }]);
    const after = (await store.getNote(note_id)).cards.find((c) => c.card_id === card_id)!;
    expect(after.reps).toBe(0);
  });

  it("rejects unknown cards and skips later on new cards", async () => {
    const [w] = await store.addWords("Japanese", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    const card = (await store.getNote(w!.note_id)).cards[0]!;
    const [n] = (await store.nudgeCards([{ card_id: card.card_id, action: "later" }])).nudges as any[];
    expect(n.skipped).toMatch(/new card/);
    // Unknown cards don't fail the batch: they are listed in problems.
    const res = await store.nudgeCards([
      { card_id: "nope", action: "sooner" },
      { card_id: card.card_id, action: "sooner" },
    ]);
    expect(res.problems).toMatchObject([{ index: 0, status: "unmatched" }]);
    expect(res.nudges).toMatchObject([{ index: 1, card_id: card.card_id, action: "sooner" }]);
  });
});

describe("lesson notes", () => {
  it("session_end keeps the teacher's note; the next session_start returns it", async () => {
    await store.addWords("Japanese", [{ kanji: "駅", kana: "えき", meaning: "station" }]);
    const s1 = await store.sessionStart({ include_due: false });
    expect(s1.recent_lessons).toEqual([]);
    const card = (await store.searchNotes({ query: "駅" }))[0]!.cards.find((c) => c.direction === "kanji>kana")!;
    await store.sessionEnd(s1.session_id, {
      reviews: [{ card_id: card.card_id, rating: "again" }],
      lesson_note: "Read 駅 as えい twice.",
      next_steps: "Drill 駅 in sentences.",
    });
    now += 3_600_000;
    const s2 = await store.sessionStart({ include_due: false });
    expect(s2.recent_lessons).toMatchObject([
      {
        lesson_note: "Read 駅 as えい twice.",
        next_steps: "Drill 駅 in sentences.",
        reviews: 1,
        again: 1,
        recalled: 0,
      },
    ]);
    // Appending reviews without a note keeps the earlier note.
    await store.sessionEnd(s2.session_id, { lesson_note: "Short lesson." });
    await store.sessionEnd(s2.session_id, { reviews: [{ card_id: card.card_id, rating: "good" }], append: true });
    const s3 = await store.sessionStart({ include_due: false });
    expect(s3.recent_lessons[0]).toMatchObject({ lesson_note: "Short lesson.", reviews: 1 });
    expect(s3.recent_lessons).toHaveLength(2);
  });
});

describe("session_end nudges", () => {
  it("applies nudges in the same batch, skipping cards rated in it", async () => {
    await store.addWords("Japanese", [
      { kanji: "駅", kana: "えき", meaning: "station" },
      { kanji: "電車", kana: "でんしゃ", meaning: "train" },
    ]);
    const [eki] = await store.searchNotes({ query: "駅" });
    const [densha] = await store.searchNotes({ query: "電車" });
    const ekiCard = eki!.cards.find((c) => c.direction === "kanji>kana")!.card_id;
    const denshaCard = densha!.cards.find((c) => c.direction === "kanji>kana")!.card_id;
    await store.rate([{ card_id: denshaCard, rating: "good" }]);
    now += 2 * 86_400_000;
    const s = await store.sessionStart({ include_due: false });
    const out = (await store.sessionEnd(s.session_id, {
      reviews: [{ card_id: ekiCard, rating: "good" }],
      nudges: [
        { card_id: ekiCard, action: "sooner" },
        { card_id: denshaCard, action: "sooner", reason: "said でんき" },
      ],
    })) as any;
    expect(out.nudges[0].skipped).toMatch(/rated in this session_end/);
    expect(Date.parse(out.nudges[1].after.due)).toBeLessThanOrEqual(now);
    const hist = await store.noteHistory(densha!.note_id);
    expect(hist.nudges).toMatchObject([{ action: "sooner", reason: "said でんき" }]);
  });
});

describe("lesson progress", () => {
  it("session_end reports recalled, lapses and new cards; lesson_history lists lessons", async () => {
    await store.addWords("Japanese", [
      { kanji: "駅", kana: "えき", meaning: "station" },
      { kanji: "空", kana: "そら", meaning: "sky" },
    ]);
    const [eki] = await store.searchNotes({ query: "駅" });
    const [sora] = await store.searchNotes({ query: "空" });
    const ekiCard = eki!.cards.find((c) => c.direction === "kanji>kana")!.card_id;
    const soraCard = sora!.cards.find((c) => c.direction === "kanji>kana")!.card_id;
    const s1 = await store.sessionStart({ include_due: false });
    const first = (await store.sessionEnd(s1.session_id, {
      reviews: [
        { card_id: ekiCard, rating: "good" },
        { card_id: soraCard, rating: "again" },
      ],
      lesson_note: "First lesson.",
    })) as any;
    expect(first.progress).toMatchObject({ reviews: 2, recalled: 0.5, new_cards_started: 2, lapsed: [] });
    expect(first.progress).not.toHaveProperty("previous_lessons_recalled");
    now += 3 * 86_400_000;
    // Graduate 駅 to review, then lapse it.
    await store.rate([{ card_id: ekiCard, rating: "good" }]);
    now += 5 * 86_400_000;
    const s2 = await store.sessionStart({ include_due: false });
    const second = (await store.sessionEnd(s2.session_id, { reviews: [{ card_id: ekiCard, rating: "again" }] })) as any;
    expect(second.progress).toMatchObject({ reviews: 1, recalled: 0, previous_lessons_recalled: 0.5 });
    expect(second.progress.lapsed).toMatchObject([{ kanji: "駅", direction: "kanji>kana" }]);
    const hist = await store.lessonHistory({ limit: 5 });
    expect(hist.lessons.map((l) => l.lesson_note)).toEqual([null, "First lesson."]);
  });
});

describe("teacher requests 2026-11-22 (ja)", () => {
  it("struggled_since carries the latest failed answer; regrade replays the schedule", async () => {
    await store.addWords("Japanese", [{ kana: "よる", meaning: "night" }]);
    const [yoru] = await store.searchNotes({ query: "よる" });
    const card = yoru!.cards.find((c) => c.direction === "meaning>kana")!.card_id;
    const s0 = await store.sessionStart({ include_due: false });
    await store.rate([{ card_id: card, rating: "again", answer: "夜", source: "ui" }]);
    now += 60_000;
    const s1 = await store.sessionStart({ include_due: false, since: new Date(now - 3_600_000).toISOString() });
    const st = s1.decks[0]!.struggled_since.find((x) => x.direction === "meaning>kana")!;
    expect(st).toMatchObject({
      last_failed: { answer: "夜", source: "ui", rating: "again", answer_has_kanji_on_kana_face: true },
    });
    void s0;

    const hist = await store.noteHistory(yoru!.note_id);
    const rid = hist.history.find((h) => h.answer === "夜")!.review_id;
    const [g] = (await store.regradeReviews([{ review_id: rid, rating: "good", reason: "夜 is right" }])) as any[];
    expect(g).toMatchObject({ replaces: rid, rating: "good", was: "again", lapses: 0 });
    const after = await store.noteHistory(yoru!.note_id);
    expect(after.history.find((h) => h.review_id === rid)).toMatchObject({ superseded_by: g.review_id, early: false });
    expect(after.history.find((h) => h.review_id === g.review_id)).toMatchObject({
      rating: "good",
      answer: "夜",
      feedback: "夜 is right",
    });
    const s2 = await store.sessionStart({ include_due: false, since: new Date(now - 3_600_000).toISOString() });
    expect(s2.decks[0]!.struggled_since).toEqual([]);
    await expect(store.regradeReviews([{ review_id: rid, rating: "good" }])).rejects.toThrow(/already regraded/);
  });

  it("session_end add_words merges into an existing word's own deck when no deck is given", async () => {
    await store.addWords("Kanji reading", [{ kanji: "歩きます", kana: "あるきます", meaning: "to walk" }]);
    await store.addWords("Other", [{ kana: "ねこ", meaning: "cat" }]);
    const s = await store.sessionStart({ include_due: false });
    const out = (await store.sessionEnd(s.session_id, {
      add_words: [
        { kanji: "歩きます", kana: "あるきます", meaning: "to walk", directions: ["kana>meaning", "meaning>kana"] },
      ],
      on_conflict: "merge",
    })) as any;
    expect(out.add_words[0]).toMatchObject({ status: "merged" });
  });

  it("compact session_start: counts and struggled only; held-back cards only on request", async () => {
    await store.addWords("Japanese", [{ kanji: "駅", kana: "えき", meaning: "station" }]);
    const c = (await store.sessionStart({ compact: true })) as any;
    expect(c.due).toBeUndefined();
    expect(c.decks[0]).not.toHaveProperty("hardest_notes");
    expect(c.decks[0].due.by_direction).toBeUndefined();
    const full = (await store.sessionStart({})) as any;
    expect(full.due.held_back).not.toHaveProperty("cards");
    expect(full).not.toHaveProperty("recently_closed_sessions");
  });
});
