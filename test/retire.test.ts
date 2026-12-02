import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { DAY, makeUser, testClock } from "./helpers";

// Retiring sentence cards: a basic note with extra.retire_after_good = N has a card suspended once
// its last N counted reviews are good / easy; session_start lists it for a replacement.

const time = testClock("2026-12-01T18:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

const suspended = async (cardId: string) =>
  (await env.DB.prepare(`SELECT suspended FROM cards WHERE id = ?`).bind(cardId).first<{ suspended: number }>())!
    .suspended;

describe("retire_after_good", () => {
  it("suspends a sentence card after N goods in a row; a hard resets the streak; session_start lists it", async () => {
    const [kept, retire] = await ja.addBasic("S", [
      { front: "{犬|いぬ}がいます", back: "there is a dog" },
      { front: "{猫|ねこ}がいます", back: "there is a cat", extra: { retire_after_good: 2 } },
    ]);
    const card = async (noteId: string) => (await ja.getNote(noteId)).cards[0]!.card_id;
    const [k, r] = [await card(kept!.note_id), await card(retire!.note_id)];
    const rate = async (rating: "good" | "hard" | "easy") => {
      time.now += DAY;
      await ja.rate([
        { card_id: k, rating },
        { card_id: r, rating },
      ]);
    };
    await rate("good");
    await rate("hard"); // streak broken
    await rate("good");
    expect(await suspended(r)).toBe(0);
    const s0 = await ja.sessionStart({ include_due: false });
    await rate("easy"); // second in a row → retired; the note without the flag stays
    expect([await suspended(k), await suspended(r)]).toEqual([0, 1]);
    // A lesson's session_end retires too, and session_start lists what retired since the last lesson.
    await ja.sessionEnd(s0.session_id, { lesson_note: "x" });
    time.now += DAY;
    const s1 = await ja.sessionStart({ include_due: false });
    expect((s1 as Record<string, any>).retired_cards.cards).toEqual([
      expect.objectContaining({
        note_id: retire!.note_id,
        card_id: r,
        direction: "front>back",
        front: "{猫|ねこ}がいます",
      }),
    ]);
  });

  it("works in session_end and in a word language", async () => {
    const [b] = await de.addBasic("S", [
      { front: "Wie spät ist es?", back: "what time is it?", extra: { retire_after_good: 1 } },
    ]);
    const cardId = (await de.getNote(b!.note_id)).cards[0]!.card_id;
    const s = await de.sessionStart({ include_due: false });
    await de.sessionEnd(s.session_id, { reviews: [{ card_id: cardId, rating: "good" }] } as never);
    expect(
      (await env.DB.prepare(`SELECT suspended FROM de_cards WHERE id = ?`).bind(cardId).first<{ suspended: number }>())!
        .suspended,
    ).toBe(1);
  });
});
