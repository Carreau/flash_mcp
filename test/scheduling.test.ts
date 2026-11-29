import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";

// Scheduling requests of 2026-11-29 (issue #3): a daily new-note budget with a floor under a
// review backlog, new notes interleaved in every batch, and Easy pushing a note's siblings.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let now = Date.parse("2026-11-20T09:00:00Z");
const clock = () => now;

let ja: Store;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-20T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  ja = new Store(env.DB, userId, clock);
});

async function cards(store: Store, noteId: string) {
  return Object.fromEntries((await store.getNote(noteId)).cards.map((c) => [c.direction, c]));
}

/** `n` kana-only words named w0, w1, ... (2 cards each). */
const kanaWords = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    kana: `${prefix}${"あいうえおかきくけこさしすせそたちつてとなにぬねの"[i]}`,
    meaning: `${prefix}${i}`,
  }));

/** Turn `n` kana-only words into review cards due a day ago (a backlog without any review history). */
async function backlog(n: number) {
  const words = await ja.addWords("Old", kanaWords("む", n));
  const ids = (await Promise.all(words.map((w) => ja.getNote(w.note_id)))).flatMap((n) =>
    n.cards.map((c) => c.card_id),
  );
  await ja.setSchedule(
    ids.map((card_id) => ({
      card_id,
      schedule: {
        due: new Date(now - DAY).toISOString(),
        stability: 5,
        last_review: new Date(now - 6 * DAY).toISOString(),
      },
    })),
  );
  return ids.length;
}

describe("daily new-note budget", () => {
  it("counts notes by the local date of their first review (non-UTC zone, across midnight)", async () => {
    await ja.updateSettings({ new_per_day: 3, new_min: 1 });
    const [a] = await ja.addWords("JP", kanaWords("か", 5));
    const tokyo = "Asia/Tokyo";
    // 23:30 in Tokyo on Nov 20.
    now = Date.parse("2026-11-20T14:30:00Z");
    const first = await ja.getDue({ tz: tokyo });
    expect(first.new_today).toEqual({ introduced: 0, budget: 3, remaining: 3 });
    expect(first.items.filter((i) => i.is_new)).toHaveLength(3);
    const c = await cards(ja, a!.note_id);
    await ja.rate([{ card_id: c["kana>meaning"]!.card_id, rating: "good" }]);
    expect((await ja.getDue({ tz: tokyo })).new_today).toEqual({ introduced: 1, budget: 3, remaining: 2 });
    // A later review of the same note doesn't count it twice.
    await ja.rate([{ card_id: c["meaning>kana"]!.card_id, rating: "good" }]);
    expect((await ja.getDue({ tz: tokyo })).new_today.introduced).toBe(1);
    // 00:30 in Tokyo on Nov 21: a new day there, still Nov 20 in Paris.
    now = Date.parse("2026-11-20T15:30:00Z");
    expect((await ja.getDue({ tz: tokyo })).new_today).toEqual({ introduced: 0, budget: 3, remaining: 3 });
    expect((await ja.getDue({ tz: "Europe/Paris" })).new_today.introduced).toBe(1);
    // Remaining budget limits the new notes served, new_limit caps it further.
    expect((await ja.getDue({ tz: tokyo })).items.filter((i) => i.is_new)).toHaveLength(3);
    expect((await ja.getDue({ tz: tokyo, new_limit: 1 })).items.filter((i) => i.is_new)).toHaveLength(1);
  });

  it("words added in a lesson and quizzed use the budget; imports alone don't", async () => {
    await ja.updateSettings({ new_per_day: 4, new_min: 2 });
    await ja.addWords("JP", kanaWords("さ", 6));
    const s = await ja.sessionStart({ kind: "voice", compact: true });
    expect(s.new_today).toEqual({ introduced: 0, budget: 4, remaining: 4 });
    await ja.sessionEnd(s.session_id, {
      deck: "JP",
      add_words: [
        { kanji: "犬", kana: "いぬ", meaning: "dog" },
        { kanji: "猫", kana: "ねこ", meaning: "cat" },
        { kana: "ぱん", meaning: "bread" },
      ],
      reviews: [
        { kanji: "犬", kana: "いぬ", direction: "kanji>kana", rating: "good" },
        { kanji: "猫", kana: "ねこ", direction: "kana>meaning", rating: "good" },
        // Early answers don't introduce a note.
        { kana: "ぱん", direction: "kana>meaning", rating: "good", early: true },
      ],
    });
    const due = await ja.getDue({ limit: 50 });
    expect(due.new_today).toEqual({ introduced: 2, budget: 4, remaining: 2 });
    // Two new notes left today; the started notes' other directions don't use the budget.
    expect(due.items.filter((i) => i.is_new && !["いぬ", "ねこ"].includes(i.faces.kana!))).toHaveLength(2);
    const next = await ja.sessionStart({ kind: "text", compact: true });
    expect(next.new_today.introduced).toBe(2);
  });

  it("shrinks to new_min under a review backlog and keeps new notes interleaved in every batch", async () => {
    const due = await backlog(25); // 50 due reviews > 2 x 20 (no history)
    expect(due).toBe(50);
    await ja.addWords("New", kanaWords("た", 6));
    const res = await ja.getDue({ limit: 10 });
    expect(res.new_today).toEqual({ introduced: 0, budget: 3, remaining: 3, reduced_by_backlog: true });
    // 3 reserved slots spread among 7 reviews, a review first.
    expect(res.items.map((i) => i.is_new)).toEqual([false, false, true, false, false, true, false, false, true, false]);
    expect(res.new_cards_available).toBe(6); // 3 notes x 2 cards, within today's budget
    // The reserve takes at most half a small batch.
    expect((await ja.getDue({ limit: 2 })).items.map((i) => i.is_new)).toEqual([false, true]);
    expect((await ja.getDue({ limit: 1 })).items.map((i) => i.is_new)).toEqual([false]);
    // include_new: false still means none.
    const none = await ja.getDue({ limit: 10, include_new: false });
    expect(none.items.some((i) => i.is_new)).toBe(false);
    expect(none.new_cards_available).toBe(0);
    // session_start reports the same budget.
    const s = await ja.sessionStart({ kind: "text", due_limit: 10 });
    expect(s.new_today).toMatchObject({ budget: 3, reduced_by_backlog: true });
    expect(s.due).not.toHaveProperty("new_today");
  });

  it("no backlog: the full budget, new notes still spread among the reviews", async () => {
    await backlog(5); // 10 due reviews
    await ja.addWords("New", kanaWords("な", 10));
    const res = await ja.getDue({ limit: 20 });
    expect(res.new_today).toEqual({ introduced: 0, budget: 8, remaining: 8 });
    const pattern = res.items.map((i) => (i.is_new ? "N" : "R")).join("");
    expect(pattern).toHaveLength(13); // 5 reviews + 8 new
    expect(pattern.startsWith("R")).toBe(true);
    expect(pattern).not.toMatch(/^R{5}/);
  });

  it("settings: validated, per language", async () => {
    await expect(ja.updateSettings({ new_min: 9 })).rejects.toThrow(/must not exceed new_per_day/);
    await expect(ja.updateSettings({ new_per_day: -1 })).rejects.toThrow(/whole number/);
    expect(await ja.updateSettings({ new_per_day: 5, new_min: 0 })).toMatchObject({
      new_per_day: 5,
      new_min: 0,
      furigana_known_days: 7,
    });
    const de = new StoreDe(env.DB, userId, clock);
    expect(await de.getNewCardSettings()).toEqual({ new_per_day: 8, new_min: 3 });
    expect(await de.updateNewCardSettings({ new_per_day: 2, new_min: 2 })).toEqual({ new_per_day: 2, new_min: 2 });
    expect(await ja.getSettings()).toMatchObject({ new_per_day: 5, new_min: 0 });
    // new_min 0 still leaves one new note under a backlog; new_per_day 0 means none.
    await backlog(25);
    await ja.addWords("New", kanaWords("は", 3));
    expect((await ja.getDue({})).new_today).toMatchObject({ budget: 1, reduced_by_backlog: true });
    await ja.updateSettings({ new_per_day: 0 });
    const zero = await ja.getDue({});
    expect(zero.new_today).toEqual({ introduced: 0, budget: 0, remaining: 0 });
    expect(zero.items.some((i) => i.is_new)).toBe(false);
  });
});

describe("Easy pushes siblings forward", () => {
  async function word() {
    const [w] = await ja.addWords("JP", [{ kanji: "水", kana: "みず", meaning: "water" }]);
    return w!.note_id;
  }

  it("moves new siblings forward, logged as nudges linked to the review", async () => {
    const id = await word();
    const before = await cards(ja, id);
    const [r] = await ja.rate([{ card_id: before["kanji>kana"]!.card_id, rating: "easy" }]);
    expect(r!.siblings_pushed).toBe(3);
    const after = await cards(ja, id);
    for (const dir of ["kanji>meaning", "kana>meaning", "meaning>kana"]) {
      expect(after[dir]!.state).toBe("review");
      const days = (Date.parse(after[dir]!.due!) - now) / DAY;
      expect(days).toBeGreaterThan(1);
      expect(days).toBeLessThan((Date.parse(after["kanji>kana"]!.due!) - now) / DAY);
    }
    const hist = await ja.noteHistory(id);
    expect(hist.nudges).toHaveLength(3);
    expect(hist.nudges![0]).toMatchObject({ action: "later", weight: 0.5, reason: "sibling rated easy (kanji>kana)" });
    // A later backdated review of a pushed card replays from the push: deterministic.
    now += 3 * DAY;
    const pushed = after["meaning>kana"]!.card_id;
    await ja.rate([{ card_id: pushed, rating: "good" }]);
    now += HOUR;
    const [late] = await ja.rate([
      { card_id: pushed, rating: "good", reviewed_at: new Date(now - 2 * HOUR).toISOString() },
    ]);
    expect(late).toMatchObject({ replayed_history: true, state: "review" });
  });

  it("skips suspended siblings, siblings reviewed that day, early and unverified Easy", async () => {
    const id = await word();
    const c = await cards(ja, id);
    await ja.setDirections(id, [], ["meaning>kana"]);
    await ja.rate([{ card_id: c["kana>meaning"]!.card_id, rating: "good" }]);
    now += HOUR;
    // early and verified: false push nothing.
    const [early] = await ja.rate([{ card_id: c["kanji>kana"]!.card_id, rating: "easy", early: true }]);
    expect(early).not.toHaveProperty("siblings_pushed");
    const [unv] = await ja.rate([{ card_id: c["kanji>kana"]!.card_id, rating: "easy", verified: false }]);
    expect(unv).not.toHaveProperty("siblings_pushed");
    expect((await cards(ja, id))["kanji>meaning"]!.state).toBe("new");
    // A verified Easy: only kanji>meaning moves (kana>meaning was reviewed today, meaning>kana is suspended).
    const [easy] = await ja.rate([{ card_id: c["kanji>kana"]!.card_id, rating: "easy" }]);
    expect(easy!.siblings_pushed).toBe(1);
    const after = await cards(ja, id);
    expect(after["kanji>meaning"]!.state).toBe("review");
    expect(after["meaning>kana"]!).toMatchObject({ state: "new", suspended: true });
  });

  it("works in session_end for words added in the same batch", async () => {
    const s = await ja.sessionStart({ kind: "voice", compact: true });
    const res: any = await ja.sessionEnd(s.session_id, {
      deck: "JP",
      add_words: [{ kanji: "空", kana: "そら", meaning: "sky" }],
      reviews: [{ kanji: "空", kana: "そら", direction: "kanji>kana", rating: "easy" }],
    });
    expect(res.summary.siblings_pushed).toBe(3);
    const note = (await ja.lookup({ verbose: true, words: [{ kana: "そら" }] })).words[0]!;
    const after = await cards(ja, note.note_id!);
    expect(Object.values(after).every((x) => x.state === "review")).toBe(true);
    // An explicit nudge on a card the Easy just pushed is skipped (one schedule change per card).
    const id = await word();
    const s2 = await ja.sessionStart({ kind: "voice", compact: true });
    const res2: any = await ja.sessionEnd(s2.session_id, {
      reviews: [{ kanji: "水", kana: "みず", direction: "meaning>kana", rating: "easy" }],
      nudges: [{ kanji: "水", kana: "みず", direction: "kana>meaning", action: "later" }],
    });
    expect(res2.summary.siblings_pushed).toBe(3);
    expect(res2.nudges[0].skipped).toMatch(/sibling's Easy/);
    expect((await ja.noteHistory(id)).nudges).toHaveLength(3);
  });

  it("follows regrades: away from Easy restores the siblings, to Easy pushes them", async () => {
    const id = await word();
    const c = await cards(ja, id);
    await ja.rate([{ card_id: c["kanji>kana"]!.card_id, rating: "easy" }]);
    const reviewId = (await ja.noteHistory(id)).history[0]!.review_id;
    now += HOUR;
    const [down] = await ja.regradeReviews([{ review_id: reviewId, rating: "good" }]);
    expect(down!.siblings_restored).toBe(3);
    let after = await cards(ja, id);
    expect(["kanji>meaning", "kana>meaning", "meaning>kana"].map((d) => after[d]!.state)).toEqual([
      "new",
      "new",
      "new",
    ]);
    const [up] = await ja.regradeReviews([{ review_id: down!.review_id, rating: "easy" }]);
    expect(up!.siblings_pushed).toBe(3);
    after = await cards(ja, id);
    expect(after["kana>meaning"]!.state).toBe("review");
    const hist = await ja.noteHistory(id);
    expect(hist.nudges!.map((n) => n.action).sort()).toEqual([...Array(6).fill("later"), ...Array(3).fill("undo")]);
  });
});

describe("German (word-language store)", () => {
  it("budget in get_due / session_start and Easy pushes in session_end", async () => {
    const de = new StoreDe(env.DB, userId, clock);
    await de.updateNewCardSettings({ new_per_day: 2, new_min: 1 });
    await de.addWords("German", [
      { entry: "der Tisch, die Tische", meaning: "table" },
      { entry: "die Lampe, die Lampen", meaning: "lamp" },
      { entry: "das Buch, die Bücher", meaning: "book" },
    ]);
    const due = await de.getDue({});
    expect(due.new_today).toEqual({ introduced: 0, budget: 2, remaining: 2 });
    expect(due.items).toHaveLength(2);
    const s = await de.sessionStart({ kind: "voice", compact: true });
    const res: any = await de.sessionEnd(s.session_id, {
      reviews: [{ lemma: "Tisch", article: "der", direction: "de>meaning", rating: "easy" }],
    });
    expect(res.summary.siblings_pushed).toBe(1);
    const next = await de.sessionStart({ kind: "text" });
    expect(next.new_today).toEqual({ introduced: 1, budget: 2, remaining: 1 });
  });
});
