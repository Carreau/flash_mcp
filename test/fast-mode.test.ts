import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { makeUser, testClock } from "./helpers";

// The app's fast mode asks only well-known cards: get_due min_stability.

const stable = (user: string, t: string, where: string, days: number) =>
  env.DB.prepare(
    `UPDATE ${t}cards SET state = 2, stability = ?, last_review = 1, due = 0 WHERE user_id = ?
     AND note_id IN (SELECT id FROM ${t}notes WHERE ${where})`,
  )
    .bind(days, user)
    .run();

describe("min_stability", () => {
  const clock = testClock("2026-12-05T10:00:00Z");

  it("keeps only cards in review that are at least that stable", async () => {
    const u = await makeUser();
    const s = new Store(env.DB, u, clock.clock);
    await s.addWords("D", [
      { kana: "いぬ", meaning: "dog" },
      { kana: "ねこ", meaning: "cat" },
      { kana: "とり", meaning: "bird" },
    ]);
    await stable(u, "", "kana = 'いぬ'", 30);
    await stable(u, "", "kana = 'ねこ'", 5);
    const ids = async (o: object) =>
      (await s.getDue({ limit: 50, include_not_due: true, directions: ["meaning>kana"], ...o })).items.map(
        (i: any) => i.faces?.kana ?? i.note_id,
      );
    expect(await ids({ min_stability: 21 })).toEqual(["いぬ"]);
    expect((await ids({})).length).toBe(3);
  });

  it("works in the word languages", async () => {
    const u = await makeUser();
    const s = new StoreDe(env.DB, u, clock.clock);
    await s.addWords("D", [
      { lemma: "der Hund", meaning: "dog" },
      { lemma: "die Katze", meaning: "cat" },
    ]);
    await stable(u, "de_", "lemma = 'Hund'", 40);
    const r = await s.getDue({ limit: 50, include_not_due: true, min_stability: 21 });
    expect(r.items).toHaveLength(1);
  });
});
