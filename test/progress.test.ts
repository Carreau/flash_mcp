import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { DAY, makeUser, testClock } from "./helpers";

// The app's Progress page: words by stability per direction, words started over time.

const time = testClock("2026-12-05T09:00:00Z");

describe("progressView", () => {
  it("counts words by stability and when they were started", async () => {
    const u = await makeUser();
    const s = new Store(env.DB, u, time.clock);
    await s.addWords("D", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kana: "これ", meaning: "this" },
    ]);
    const card = async (kana: string, direction: string) =>
      (await env.DB.prepare(
        `SELECT c.id FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.user_id = ? AND n.kana = ? AND c.direction = ?`,
      )
        .bind(u, kana, direction)
        .first<string>("id"))!;
    time.now -= 3 * DAY;
    await s.rate([{ card_id: await card("いぬ", "kana>meaning"), rating: "good" }]);
    time.now += 3 * DAY;
    await s.rate([{ card_id: await card("ねこ", "kana>meaning"), rating: "good" }]);
    await env.DB.prepare(`UPDATE cards SET stability = 40 WHERE id = ?`)
      .bind(await card("いぬ", "kana>meaning"))
      .run();
    const p = await s.progressView("Europe/Paris");
    expect(p).toMatchObject({
      words: 3,
      started: 2,
      this_week: { started: 2, reviews: 2 },
      topics: { known: 0, total: 0 },
    });
    expect(p.directions[0]).toMatchObject({ direction: "kana>meaning", words: 3, known: 1 });
    expect(p.directions[0]!.buckets[0]).toBe(1); // これ not started
    expect(p.directions[0]!.buckets[4]).toBe(1); // 犬 at 40 days
    expect(p.timeline).toEqual([
      { date: "2026-12-02", started: 1 },
      { date: "2026-12-05", started: 2 },
    ]);
  });

  it("works in the word languages and ignores a bad time zone", async () => {
    const u = await makeUser();
    const de = new StoreDe(env.DB, u, time.clock);
    await de.addWords("D", [{ lemma: "der Markt", meaning: "market" }]);
    const p = await de.progressView("Not/AZone");
    expect(p.directions.map((d) => d.direction)).toEqual(["de>meaning", "meaning>de"]);
    expect(p).toMatchObject({ words: 1, started: 0, timeline: [], milestones: [] });
  });
});
