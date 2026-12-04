import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { leanBrief, pickBrief } from "../src/lean";
import { makeUser, testClock } from "./helpers";

// Teacher requests of 4 December: word links, same-sound clues, topic descriptions, lighter briefs, lessons.

const time = testClock("2026-12-04T09:00:00Z");
const TZ = "Europe/Paris";
let s: Store;
beforeEach(async () => {
  time.reset();
  s = new Store(env.DB, await makeUser(), time.clock);
});

describe("word links", () => {
  it("tells words without a note from links that can be fixed, and fixes those", async () => {
    // Written before the word notes existed, so nothing was linked.
    const [a, b] = await s.addBasic("D", [
      { front: "{昨日|きのう}{来|き}ました", back: "came yesterday", extra: { alt_backs: ["{連|つ}れて"] } },
      { front: "{帽子|ぼうし}", back: "hat", notes: "{私|わたし}は" },
    ]);
    await s.addWords("D", [
      { kanji: "来る", kana: "くる", meaning: "to come" },
      { kanji: "連れる", kana: "つれる", meaning: "to take along" },
      { kanji: "私たち", kana: "わたしたち", meaning: "we" },
    ]);
    const missing = await s.missingLinks();
    expect(missing.fixable_links).toBe(2);
    expect([...missing.words].sort()).toEqual(["帽子", "昨日", "私"].sort());
    const dry = await s.fixLinks({ dry_run: true });
    expect(dry).toMatchObject({ dry_run: true, notes: 1, links: [{ note_id: a!.note_id }] });
    expect((await s.getNote(a!.note_id)).front).toBe("{昨日|きのう}{来|き}ました");
    await s.fixLinks();
    const n = await s.getNote(a!.note_id);
    expect(n.front).toBe("{昨日|きのう}{来|き|来る}ました");
    expect(n.extra).toMatchObject({ alt_backs: ["{連|つ|連れる}れて"] });
    expect((await s.getNote(b!.note_id)).notes).toBe("{私|わたし}は");
    expect((await s.missingLinks()).fixable_links).toBe(0);
  });
});

describe("kana_hint", () => {
  it("is shown with the kana only", async () => {
    await s.addWords("D", [
      { kanji: "鮭", kana: "さけ", meaning: "salmon", extra: { kana_hint: "(food)" }, directions: ["kana>meaning"] },
      { kanji: "酒", kana: "さけ", meaning: "alcohol", directions: ["kanji>kana"], extra: { kana_hint: "(drink)" } },
    ]);
    const due = await s.getDue({ include_new: true });
    const hints = Object.fromEntries(due.items.map((i) => [i.faces.kanji, i.prompts[0]!.hint]));
    expect(hints).toEqual({ 鮭: "(food)", 酒: undefined });
  });
});

describe("session_start", () => {
  it("topics carry their description; a known topic drops its weakest words", async () => {
    const [w] = await s.addWords("D", [{ kanji: "赤い", kana: "あかい", meaning: "red", tags: ["topic:colors"] }]);
    await s.updateTopicSettings({ topic_descriptions: { "topic:colors": "the basic colours" } });
    const topic = async () => (await s.topicSummary())[0]!;
    expect(await topic()).toMatchObject({ topic: "colors", description: "the basic colours" });
    expect(await topic()).not.toHaveProperty("done");
    await env.DB.prepare("UPDATE cards SET state = 2, stability = 30 WHERE note_id = ?").bind(w!.note_id).run();
    expect(await topic()).toMatchObject({ done: true, weakest: [] });
    const md = await s.teachingExport("vocabulary", TZ);
    expect(md).toContain("the basic colours\nKnown: 100% by ear");
    expect(md).not.toContain("赤い");
    await s.updateTopicSettings({ topic_descriptions: { colors: null } });
    expect(await topic()).not.toHaveProperty("description");
  });

  it("include keeps the chosen parts, list_limit cuts the lists", async () => {
    await s.addBasic(
      "D",
      [1, 2, 3].map((i) => ({ front: `f${i}`, back: `b${i}` })),
    );
    const brief = leanBrief(await s.sessionStart({ tz: TZ }), TZ);
    const b = pickBrief(brief, { include: ["due"], list_limit: 2 }) as never as Record<string, any>;
    expect(b.session_id).toBe(brief.session_id);
    expect(b.due.items).toHaveLength(2);
    expect(b.decks[0].due).toBeDefined();
    expect(b).not.toHaveProperty("recent_lessons");
    expect(b).not.toHaveProperty("patterns");
  });
});

describe("lessons", () => {
  it("lists each lesson with the notes added in it and its exercises", async () => {
    await s.addWords("D", [{ kana: "まえ", meaning: "before" }]);
    time.now += 60_000;
    const { session_id } = await s.sessionStart({ tz: TZ });
    time.now += 60_000;
    await s.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    time.now += 1_800_000;
    await s.sessionEnd(session_id, {
      lesson_note: "animals",
      add_words: [{ deck: "D", kana: "ねこ", meaning: "cat" }] as never,
      exercises: [{ prompt: "犬がいます", result: "right" }] as never,
    });
    const { lessons } = await s.lessonsView();
    expect(lessons).toHaveLength(1);
    expect(lessons[0]).toMatchObject({
      lesson_note: "animals",
      exercises: [{ prompt: "犬がいます", result: "right" }],
    });
    expect(lessons[0]!.added.map((n) => (n as { kana?: string }).kana)).toEqual(["いぬ", "ねこ"]);
  });
});
