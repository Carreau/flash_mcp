import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { DAY, makeUser, testClock } from "./helpers";

// session_start reading_first: production cards that keep failing, with what to suggest.

const time = testClock("2026-12-05T09:00:00Z");
type Brief = { reading_first?: { note: string; words: Record<string, unknown>[] } };

/** Put the note's cards of this direction in review with this stability. */
const settle = (user: string, t: string, direction: string, days: number, where: string) =>
  env.DB.prepare(
    `UPDATE ${t}cards SET state = 2, stability = ?, last_review = ?, due = ? WHERE user_id = ? AND direction = ?
     AND note_id IN (SELECT id FROM ${t}notes WHERE ${where})`,
  )
    .bind(days, time.now - DAY, time.now + 30 * DAY, user, direction)
    .run();

const fail = async (s: Store | StoreDe, cardId: string, times: number) => {
  for (let i = 0; i < times; i++) {
    time.now += DAY;
    await s.rate([{ card_id: cardId, rating: "again" }]);
  }
};

describe("reading_first", () => {
  it("suggests reset while reading is weak, suspend once it holds", async () => {
    const u = await makeUser({ staged: true });
    const s = new Store(env.DB, u, time.clock);
    await s.addWords("D", [
      { kanji: "食洗機", kana: "しょくせんき", meaning: "dishwasher" },
      { kanji: "市場", kana: "いちば", meaning: "market" },
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
    ]);
    await settle(u, "", "kana>meaning", 10, "kana = 'しょくせんき'");
    await settle(u, "", "kana>meaning", 2, "kana IN ('いちば', 'いぬ')");
    const card = async (kana: string) =>
      (await env.DB.prepare(
        `SELECT c.id FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.user_id = ? AND n.kana = ? AND c.direction = 'meaning>kana'`,
      )
        .bind(u, kana)
        .first<string>("id"))!;
    await fail(s, await card("しょくせんき"), 5);
    await fail(s, await card("いちば"), 4);
    await fail(s, await card("いぬ"), 3); // not enough
    const brief = (await s.sessionStart({ include_due: false })) as unknown as Brief;
    expect(brief.reading_first?.words.map((w) => [w.kana, w.again, w.suggest])).toEqual([
      ["しょくせんき", 5, "suspend"],
      ["いちば", 4, "reset"],
    ]);
    expect(brief.reading_first?.words[0]).toMatchObject({
      card_id: await card("しょくせんき"),
      reading_stability_days: 10,
    });
  });

  it("is left out when nothing qualifies, and works in the word languages", async () => {
    const u = await makeUser({ staged: true });
    const de = new StoreDe(env.DB, u, time.clock);
    expect(((await de.sessionStart({ include_due: false })) as unknown as Brief).reading_first).toBeUndefined();
    await de.addWords("D", [{ lemma: "der Markt", meaning: "market" }]);
    await settle(u, "de_", "de>meaning", 1, "1");
    const id = (await env.DB.prepare(`SELECT id FROM de_cards WHERE user_id = ? AND direction = 'meaning>de'`)
      .bind(u)
      .first<string>("id"))!;
    await fail(de, id, 4);
    const words = ((await de.sessionStart({ include_due: false })) as unknown as Brief).reading_first?.words;
    expect(words?.map((w) => w.suggest)).toEqual(["reset"]);
  });
});
