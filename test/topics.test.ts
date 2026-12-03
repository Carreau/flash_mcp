import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { makeUser, testClock } from "./helpers";

// Topic summary (teacher, 3 Dec): one topic:<name> tag per word note; session_start `topics` gives per
// topic the share known by ear and in production, and the weakest words.

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

type Topic = {
  topic: string;
  words: number;
  new: number;
  known_by_ear_pct: number | null;
  known_in_production_pct: number | null;
  weakest: Record<string, unknown>[];
};
const topics = async (s: Store | StoreDe) =>
  ((await s.sessionStart({ include_due: false })) as unknown as { topics?: Topic[] }).topics;

/** Sets a card's schedule directly (stability in days, state 2 = review). */
const setCard = (table: string, noteId: string, direction: string, stability: number) =>
  env.DB.prepare(`UPDATE ${table} SET stability = ?, state = 2 WHERE note_id = ? AND direction = ?`)
    .bind(stability, noteId, direction)
    .run();

const noteId = async (s: Store, kana: string) =>
  (await s.searchNotes({ type: "word" })).find((n) => (n as { kana?: string }).kana === kana)!.note_id;

describe("topic summary", () => {
  it("is absent without topic tags", async () => {
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["animals"] }]);
    expect(await topics(ja)).toBeUndefined();
  });

  it("splits listening from production and lists the weakest started words (ja)", async () => {
    await ja.addWords("D", [
      { kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["topic:animals"] },
      { kanji: "猫", kana: "ねこ", meaning: "cat", tags: ["topic:animals"] },
      { kanji: "鳥", kana: "とり", meaning: "bird", tags: ["topic:animals"] },
      { kana: "パン", meaning: "bread", tags: ["topic:food"] },
    ]);
    // 犬: known both ways; 猫: known by ear, weak in production; 鳥: never reviewed.
    await setCard("cards", await noteId(ja, "いぬ"), "kana>meaning", 30);
    await setCard("cards", await noteId(ja, "いぬ"), "meaning>kana", 10);
    await setCard("cards", await noteId(ja, "ねこ"), "kana>meaning", 8);
    await setCard("cards", await noteId(ja, "ねこ"), "meaning>kana", 1.5);
    const t = await topics(ja);
    expect(t).toEqual([
      {
        topic: "animals",
        words: 3,
        new: 3, // none met in a lesson yet
        // New words count as not known yet: 2 of 3 by ear, 1 of 3 in production.
        known_by_ear_pct: 67,
        known_in_production_pct: 33,
        weakest: [
          { note_id: expect.any(String), kanji: "猫", kana: "ねこ", meaning: "cat", ear_days: 8, production_days: 1.5 },
        ],
      },
      { topic: "food", words: 1, new: 1, known_by_ear_pct: 0, known_in_production_pct: 0, weakest: [] },
    ]);
  });

  it("keeps one topic per note: a new topic tag replaces the old one", async () => {
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["topic:animals", "lesson-1"] }]);
    const id = await noteId(ja, "いぬ");
    await ja.updateNotes([{ note_id: id, tags: ["topic:pets"] }]);
    const [note] = await ja.searchNotes({ type: "word" });
    expect((note as { tags: string[] }).tags).toEqual(["lesson-1", "topic:pets"]);
    // Two in one call: the last wins.
    await ja.updateNotes([{ note_id: id, tags: ["topic:a", "topic:b"] }]);
    expect(((await ja.searchNotes({ type: "word" }))[0] as { tags: string[] }).tags).toEqual(["lesson-1", "topic:b"]);
  });

  it("uses the language's own directions (de)", async () => {
    await de.addWords("D", [{ lemma: "der Tisch", meaning: "table", tags: ["topic:home"] }]);
    const [n] = await de.searchNotes({ type: "word" });
    await setCard("de_cards", n!.note_id, "de>meaning", 9);
    const [t] = (await topics(de))!;
    expect(t).toMatchObject({ topic: "home", words: 1, new: 1, known_by_ear_pct: 100, known_in_production_pct: 0 });
    expect(t!.weakest).toEqual([]);
  });

  it("a word stops being new once met in two different lessons (seen or reviewed)", async () => {
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["topic:animals"] }]);
    const lesson = async (end: Record<string, unknown>) => {
      const s = await ja.sessionStart({ include_due: false });
      await ja.sessionEnd(s.session_id, end);
    };
    await lesson({ seen: ["犬"] });
    await lesson({ seen: ["犬"] }); // a second, different lesson
    expect((await topics(ja))![0]!.new).toBe(0);
  });

  it("one lesson is not enough", async () => {
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["topic:animals"] }]);
    const s = await ja.sessionStart({ include_due: false });
    await ja.sessionEnd(s.session_id, {
      seen: ["犬"],
      reviews: [{ kanji: "犬", kana: "いぬ", direction: "kana>meaning", rating: "good" }],
    } as never);
    expect((await topics(ja))![0]!.new).toBe(1);
  });
});
