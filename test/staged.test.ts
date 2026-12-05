import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreAr } from "../src/db/store-ar";
import { StoreDe } from "../src/db/store-de";
import { StoreEn } from "../src/db/store-en";
import { StorePt } from "../src/db/store-pt";
import { DAY, makeUser, testClock } from "./helpers";

// Staged directions (teacher, 3 Dec): a new word starts with kana>meaning; the other directions open
// as it settles. On by default.

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;

beforeEach(async () => {
  time.reset();
  ja = new Store(env.DB, await makeUser({ staged: true }), time.clock);
});

const add = (n: number) =>
  ja.addWords(
    "D",
    Array.from({ length: n }, (_, i) => ({
      kanji: `犬${i}`,
      kana: `いぬ${"あいうえおかきくけこ"[i]}`,
      meaning: `dog ${i}`,
    })),
  );
const asked = async (opts: object = {}) =>
  (await ja.getDue({ limit: 50, all_prompts: true, ...opts })).items.flatMap((i) =>
    i.prompts.flatMap((p) => p.ask.map((a) => a.direction as string)),
  );
/** kana>meaning was reviewed two days ago and is now stable for `days`. */
const settle = (days: number) =>
  env.DB.batch([
    env.DB.prepare(
      `UPDATE cards SET state = 2, difficulty = 5, stability = ?, due = ?, last_review = ? WHERE direction = 'kana>meaning'`,
    ).bind(days, time.now + 30 * DAY, time.now - 2 * DAY),
    env.DB.prepare(
      `INSERT INTO review_log (id, user_id, card_id, rating, reviewed_at, source, created_at)
       SELECT lower(hex(randomblob(16))), user_id, id, 3, ?1, 'ui', ?1 FROM cards WHERE direction = 'kana>meaning'`,
    ).bind(time.now - 2 * DAY),
  ]);
const cardId = async (direction: string) =>
  (await ja.searchNotes({ type: "word" }))[0]!.cards.find((c) => c.direction === direction)!.card_id;

describe("staged directions", () => {
  it("off: every direction is asked", async () => {
    await ja.updateSettings({ staged_directions: false });
    await add(1);
    expect((await asked()).sort()).toEqual(["kana>meaning", "kanji>kana", "kanji>meaning", "meaning>kana"]);
  });

  it("opens production at 7 days and the kanji at 21", async () => {
    await add(1);
    expect(await asked()).toEqual(["kana>meaning"]);
    expect((await ja.listDecks())[0]).toMatchObject({ new_cards: 1 });
    await settle(6);
    expect(await asked()).toEqual([]);
    await settle(7);
    expect(await asked()).toEqual(["meaning>kana"]);
    await settle(21);
    expect((await asked()).sort()).toEqual(["kanji>kana", "kanji>meaning", "meaning>kana"]);
  });

  it("the waiting times are set per deck", async () => {
    await add(1);
    await settle(5);
    expect(await ja.updateDeck("D", { production_after_days: 5 })).toMatchObject({
      production_after_days: 5,
      kanji_after_days: 21,
    });
    expect(await asked()).toEqual(["meaning>kana"]);
    await ja.updateDeck("D", { kanji_after_days: 4, production_after_days: null });
    expect((await ja.listDecks())[0]).toMatchObject({ production_after_days: 7, kanji_after_days: 4 });
    expect((await asked()).sort()).toEqual(["kanji>kana", "kanji>meaning"]);
    await expect(ja.updateDeck("D", { kanji_after_days: -1 })).rejects.toThrow("whole number");
  });

  it("an Easy respects the deck's waiting times", async () => {
    await add(1);
    await settle(5);
    const started = async () =>
      (await ja.searchNotes({ type: "word" }))[0]!.cards
        .filter((c) => c.state !== "new")
        .map((c) => c.direction as string)
        .sort();
    await ja.updateDeck("D", { production_after_days: 5 });
    await ja.rate([{ card_id: await cardId("kana>meaning"), rating: "easy" }]);
    expect(await started()).toEqual(["kana>meaning", "meaning>kana"]);
  });

  it("a nudge or a review opens a direction; started cards are never held", async () => {
    await add(1);
    await ja.nudgeCards([{ card_id: await cardId("meaning>kana"), action: "sooner" }]);
    expect((await asked()).sort()).toEqual(["kana>meaning", "meaning>kana"]);
    await ja.rate([{ card_id: await cardId("kanji>kana"), rating: "again" }]);
    time.now += DAY;
    expect((await asked()).sort()).toEqual(["kana>meaning", "kanji>kana", "meaning>kana"]);
  });

  it("an Easy doesn't start the waiting directions", async () => {
    await add(1);
    await ja.rate([{ card_id: await cardId("kana>meaning"), rating: "easy" }]);
    const states = (await ja.searchNotes({ type: "word" }))[0]!.cards.filter((c) => c.state !== "new");
    expect(states.map((c) => c.direction)).toEqual(["kana>meaning"]);
  });

  it("notes without kana>meaning aren't gated, and practice ahead shows everything", async () => {
    await add(1);
    expect((await asked({ include_not_due: true })).length).toBe(4);
    const id = (await ja.searchNotes({ type: "word" }))[0]!.note_id;
    await ja.setDirections(id, [], ["kana>meaning"]);
    expect((await asked()).sort()).toEqual(["kanji>kana", "kanji>meaning", "meaning>kana"]);
  });

  it("opens 5 words a day, and session_start lists them", async () => {
    await add(8);
    await settle(21);
    const words = async () => new Set((await ja.getDue({ limit: 50 })).items.map((i) => i.note_id));
    const first = await words();
    expect(first.size).toBe(5);
    const s = (await ja.sessionStart({ include_due: false })) as unknown as {
      unlocked_today: { words: { note_id: string; directions: string[] }[] };
    };
    expect(new Set(s.unlocked_today.words.map((w) => w.note_id))).toEqual(first);
    expect([...s.unlocked_today.words[0]!.directions].sort()).toEqual(["kanji>kana", "kanji>meaning", "meaning>kana"]);
    // Reviewing one doesn't open a sixth today; tomorrow brings more.
    const item = (await ja.getDue({ limit: 50 })).items[0]!;
    await ja.rate(item.prompts[0]!.ask.map((a) => ({ card_id: a.card_id, rating: "good" as const })));
    for (const w of await words()) expect(first).toContain(w);
    time.now += DAY;
    expect([...(await words())].some((w) => !first.has(w))).toBe(true);
  });

  it("opens as many words a day as unlocks_per_day", async () => {
    await ja.updateSettings({ unlocks_per_day: 2 });
    await add(8);
    await settle(21);
    expect((await ja.getDue({ limit: 50 })).items).toHaveLength(2);
    const s = (await ja.sessionStart({ include_due: false })) as unknown as { unlocked_today: { words: unknown[] } };
    expect(s.unlocked_today.words).toHaveLength(2);
  });
});

describe("staged directions in the word languages", () => {
  const cases = [
    ["de", StoreDe, { lemma: "der Tisch", meaning: "table" }],
    ["en", StoreEn, { word: "table", pos: "noun", meaning: "table" }],
    ["pt", StorePt, { lemma: "o gato", meaning: "chat" }],
    ["ar", StoreAr, { lemma: "كتاب", meaning: "book" }],
  ] as const;
  it.each(cases)("%s: production opens after recognition holds for 7 days", async (code, S, word) => {
    const s = new S(env.DB, await makeUser({ staged: true }), time.clock) as StoreDe;
    await s.addWords("D", [word]);
    const dirs = async () =>
      (await s.getDue({ limit: 50, all_prompts: true })).items.flatMap((i) =>
        (i.prompts as { ask: { direction: string }[] }[]).flatMap((p) => p.ask.map((a) => a.direction)),
      );
    const settle = (days: number) =>
      env.DB.prepare(
        `UPDATE ${code}_cards SET state = 2, stability = ?, due = ?, last_review = ? WHERE direction = '${code}>meaning'`,
      )
        .bind(days, time.now + 30 * DAY, time.now - 2 * DAY)
        .run();
    expect(await dirs()).toEqual([`${code}>meaning`]);
    await settle(6);
    expect(await dirs()).toEqual([]);
    await settle(7);
    expect(await dirs()).toEqual([`meaning>${code}`]);
    await settle(1);
    await s.updateSettings({ staged_directions: false });
    expect(await dirs()).toEqual([`meaning>${code}`]);
  });
});
