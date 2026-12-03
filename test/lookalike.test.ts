import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { makeUser, testClock } from "./helpers";

// Look-alike groups (teacher, 3 Dec): a card suspended with reason group:<name> is parked until another
// note joins the group (tag group:<name>); then it comes back and session_start lists it.

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

const suspended = async (s: Store, kana: string, direction: string) => {
  const note = (await s.searchNotes({ type: "word" })).find((n) => (n as { kana?: string }).kana === kana)!;
  return note.cards.find((c) => c.direction === direction)!.suspended;
};
type Unparked = { unparked_cards?: { cards: Record<string, unknown>[] } };

describe("look-alike groups", () => {
  it("a parked card comes back when another note joins its group, and session_start lists it", async () => {
    await ja.addWords("D", [{ kanji: "木", kana: "き", meaning: "tree", tags: ["group:木"] }]);
    await ja.nudgeCards([
      { kanji: "木", kana: "き", direction: "kanji>meaning", action: "suspend", reason: "group:木 no look-alike yet" },
    ]);
    // Another unrelated suspension stays.
    await ja.nudgeCards([{ kanji: "木", kana: "き", direction: "kanji>kana", action: "suspend", reason: "too easy" }]);
    // A note joining another group changes nothing.
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["group:犬"] }]);
    expect(await suspended(ja, "き", "kanji>meaning")).toBe(true);

    const s = await ja.sessionStart({ include_due: false });
    time.now += 60_000;
    await ja.sessionEnd(s.session_id, {
      add_words: [{ kanji: "本", kana: "ほん", meaning: "book", deck: "D", tags: ["group:木"] }],
    });
    expect(await suspended(ja, "き", "kanji>meaning")).toBe(false);
    expect(await suspended(ja, "き", "kanji>kana")).toBe(true);

    time.now += 60_000;
    const next = (await ja.sessionStart({ include_due: false })) as unknown as Unparked;
    expect(next.unparked_cards!.cards).toEqual([
      {
        kanji: "木",
        kana: "き",
        meaning: "tree",
        direction: "kanji>meaning",
        group: "group:木",
        card_id: expect.any(String),
        note_id: expect.any(String),
      },
    ]);
  });

  it("an unsuspend in between cancels the parking", async () => {
    await ja.addWords("D", [{ kanji: "木", kana: "き", meaning: "tree" }]);
    await ja.nudgeCards([
      { kanji: "木", kana: "き", direction: "kanji>meaning", action: "suspend", reason: "group:木" },
    ]);
    await ja.nudgeCards([{ kanji: "木", kana: "き", direction: "kanji>meaning", action: "unsuspend" }]);
    await ja.nudgeCards([{ kanji: "木", kana: "き", direction: "kanji>meaning", action: "suspend", reason: "leech" }]);
    await ja.addWords("D", [{ kanji: "本", kana: "ほん", meaning: "book", tags: ["group:木"] }]);
    expect(await suspended(ja, "き", "kanji>meaning")).toBe(true);
  });

  it("works for word languages, through update_notes", async () => {
    await de.addWords("D", [
      { lemma: "die Stadt", meaning: "city" },
      { lemma: "der Staat", meaning: "state" },
    ]);
    await de.nudgeCards([
      { lemma: "Stadt", article: "die", direction: "de>meaning", action: "suspend", reason: "group:stadt" },
    ]);
    const staat = (await de.searchNotes({ type: "word" })).find((n) => (n as { lemma?: string }).lemma === "Staat")!;
    await de.updateNotes([{ note_id: staat.note_id, tags: ["group:stadt"] }]);
    const stadt = (await de.searchNotes({ type: "word" })).find((n) => (n as { lemma?: string }).lemma === "Stadt")!;
    expect(stadt.cards.find((c) => c.direction === "de>meaning")!.suspended).toBe(false);
  });
});
