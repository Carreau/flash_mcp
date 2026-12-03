import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { dropWrongLinks } from "../src/model/furigana";
import { DAY, HOUR, makeUser, testClock } from "./helpers";

// Teacher's small requests of 3 Dec 2026 (after lesson 47).

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

const item = async (s: Store | StoreDe, id: string) =>
  ((await s.teachingItems({ ids: [id] })) as unknown as { items: { id: string; note_ids?: string[] }[] }).items[0]!;

describe("session_end note_refs", () => {
  it("link a word created by the same call (ja and de)", async () => {
    const s = await ja.sessionStart({ include_due: false });
    const res = await ja.sessionEnd(s.session_id, {
      add_words: [{ kanji: "歩", kana: "あるく", meaning: "to walk", deck: "D" }],
      items: [{ id: "te-form", kind: "grammar", title: "te-form", note_refs: [{ kanji: "歩", kana: "あるく" }] }],
    } as never);
    const created = (res as unknown as { notes_created: { note_id: string }[] }).notes_created[0]!.note_id;
    expect((await item(ja, "te-form")).note_ids).toEqual([created]);

    const sd = await de.sessionStart({ include_due: false });
    await de.sessionEnd(sd.session_id, {
      add_words: [{ lemma: "der Tisch", meaning: "table", deck: "D" }],
      items: [{ id: "dativ", kind: "grammar", title: "Dativ", note_refs: [{ lemma: "Tisch", article: "der" }] }],
    } as never);
    expect((await item(de, "dativ")).note_ids).toHaveLength(1);
  });
});

describe("add_note_ids", () => {
  it("adds links and keeps the old ones; note_ids still replaces", async () => {
    await ja.teachingItems({ upsert: [{ id: "x", kind: "grammar", title: "x", note_ids: ["a"] }] });
    await ja.teachingItems({ upsert: [{ id: "x", add_note_ids: ["b", "a"] }] });
    expect((await item(ja, "x")).note_ids).toEqual(["a", "b"]);
    await ja.teachingItems({ upsert: [{ id: "x", note_ids: ["c"] }] });
    expect((await item(ja, "x")).note_ids).toEqual(["c"]);
  });
});

describe("session_end ended_at", () => {
  const lastEnd = async () => (await ja.lessonHistory({ limit: 1 })).lessons[0]!.ended_at;

  it("a voice lesson ends at its last given reviewed_at; ended_at overrides; append keeps it", async () => {
    const [w] = await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const s = await ja.sessionStart({ kind: "voice", include_due: false });
    time.now += HOUR; // written up an hour after the lesson started
    await ja.sessionEnd(s.session_id, {
      reviews: [
        { kanji: "犬", kana: "いぬ", direction: "kanji>kana", rating: "good", reviewed_at: "2026-12-03T09:20:00Z" },
        { kanji: "犬", kana: "いぬ", direction: "kana>meaning", rating: "good", reviewed_at: "2026-12-03T09:38:00Z" },
      ],
    } as never);
    expect(await lastEnd()).toBe("2026-12-03T09:38:00.000Z");
    expect(w).toBeDefined();
    time.now += HOUR;
    await ja.sessionEnd(s.session_id, { append: true, lesson_note: "later" });
    expect(await lastEnd()).toBe("2026-12-03T09:38:00.000Z");
    const res = await ja.sessionEnd(s.session_id, { append: true, ended_at: "2026-12-03 10:40", tz: "Europe/Paris" });
    expect(res).toMatchObject({ ended_at: "2026-12-03T09:40:00.000Z" }); // the result says what was stored
    expect(await lastEnd()).toBe("2026-12-03T09:40:00.000Z");
  });

  it("rejects an end before the start", async () => {
    const s = await ja.sessionStart({ include_due: false });
    await expect(ja.sessionEnd(s.session_id, { ended_at: "2026-12-02T09:00:00Z" })).rejects.toThrow(
      /before the session started/,
    );
  });
});

describe("old Grade later answers", () => {
  it("session_start flags answers waiting more than 3 days", async () => {
    await ja.addBasic("D", [{ front: "{犬|いぬ}がいます", back: "there is a dog" }]);
    const card = (await ja.searchNotes({ type: "basic" }))[0]!.cards[0]!.card_id;
    await ja.gradeLater([{ card_id: card, answer: "a dog" }]);
    const flag = async () =>
      ((await ja.sessionStart({ include_due: false })) as Record<string, any>).pending_grading_old;
    expect(await flag()).toBeUndefined();
    time.now += 4 * DAY;
    expect(await flag()).toEqual(
      expect.objectContaining({ answers: 1, oldest_answered_at: "2026-12-03T09:00:00.000Z" }),
    );
  });
});

describe("dropWrongLinks", () => {
  it("drops links the text doesn't continue; keeps conjugations and verbs", () => {
    expect(dropWrongLinks("{私|わたし|私たち}は{私|わたし|私たち}たち")).toEqual({
      text: "{私|わたし}は{私|わたし|私たち}たち",
      dropped: ["{私|わたし|私たち}"],
    });
    for (const ok of ["{来|き|来る}ます", "{行|い|行く}きます", "{高|たか|高い}かった", "{少|すこ|少し}し"])
      expect(dropWrongLinks(ok).dropped).toEqual([]);
  });
});
