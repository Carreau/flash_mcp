import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { leanBrief, leanDryRun, leanNotes, leanPending, leanRate, leanUpdates } from "../src/lean";
import { makeUser, testClock } from "./helpers";

// Lean tool results (teacher request 2 of 2026-12-02), made from the stores' full results.

const time = testClock("2026-12-01T18:00:00Z");
const TZ = "Europe/Paris";
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
  await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
  await ja.addBasic("D", [{ front: "{犬|いぬ}がいます", back: "there is a dog" }]);
});

describe("lean results", () => {
  it("search_notes: faces, tags and one line per card", async () => {
    const [word] = leanNotes(await ja.searchNotes({ type: "word" }), TZ);
    const card = (await ja.searchNotes({ type: "word" }))[0]!.cards.find((c) => c.direction === "kanji>kana")!;
    expect(word).toEqual({
      note_id: expect.any(String),
      type: "word",
      deck: "D",
      kanji: "犬",
      kana: "いぬ",
      meaning: "dog",
      cards: expect.objectContaining({ "kanji>kana": `new (${card.card_id})` }),
    });
    await ja.rate([{ card_id: card.card_id, rating: "good" }] as never, { tz: TZ });
    const after = leanNotes(await ja.searchNotes({ type: "word" }), TZ)[0]!;
    expect(after.cards["kanji>kana"]).toBe(`learning, due 2026-12-01 19:10 (${card.card_id})`);
  });

  it("rate: card_id, rating and local next_due", async () => {
    await de.addWords("D", [{ lemma: "der Tisch, -e", meaning: "table" }] as never);
    const card_id = (await de.searchNotes({}))[0]!.cards[0]!.card_id;
    const res = await de.rate([{ card_id, rating: "good" }] as never, { tz: TZ });
    expect(leanRate(res, TZ)).toEqual([{ card_id, rating: "good", next_due: "2026-12-01 19:10" }]);
  });

  it("update_notes: the named fields and warnings only", async () => {
    const [note] = await ja.searchNotes({ type: "basic" });
    const updates = [{ note_id: note!.note_id, notes: "polite", remove_tags: ["x"] }];
    expect(leanUpdates(await ja.updateNotes(updates as never), updates)).toEqual([
      { note_id: note!.note_id, notes: "polite", tags: [] },
    ]);
  });

  it("get_pending_grading: shown text and expected answer, no display forms", async () => {
    const [note] = await ja.searchNotes({ type: "basic" });
    const card = note!.cards[0]!;
    await ja.gradeLater([{ card_id: card.card_id, answer: "いぬがいる" }]);
    const lean = leanPending(await ja.pendingGrading(), TZ);
    expect(lean).toEqual({
      pending: 1,
      items: [
        {
          card_id: card.card_id,
          direction: "front>back",
          shown_text: "{犬|いぬ}がいます",
          expected: expect.objectContaining({ answer: "there is a dog" }),
          answer: "いぬがいる",
          answered_at: "2026-12-01 19:00",
        },
      ],
    });
    expect(JSON.stringify(lean)).not.toMatch(/display|ruby/);
  });

  it("session_end dry_run: one line per nudge, skips explained", async () => {
    const s = await ja.sessionStart({ include_due: false });
    const dry = await ja.sessionEndDryRun(s.session_id, {
      nudges: [
        { kanji: "犬", kana: "いぬ", direction: "kanji>kana", action: "later" },
        { kanji: "犬", kana: "いぬ", direction: "kana>meaning", action: "suspend" },
      ],
    } as never);
    expect((leanDryRun(dry, TZ) as unknown as { nudges: string[] }).nudges).toEqual([
      expect.stringMatching(/^#0 later kanji>kana: would be skipped \(new card: /),
      expect.stringMatching(/^#1 suspend kana>meaning: suspended \(.+\)$/),
    ]);
  });

  it("session_start: one line per card, answers only in ask and after_answer", async () => {
    const card = (await ja.searchNotes({ type: "word" }))[0]!.cards.find((c) => c.direction === "meaning>kana")!;
    await ja.rate([{ card_id: card.card_id, rating: "again", answer: "ねこ" }], { tz: TZ });
    time.now += 3_600_000;
    const b = leanBrief(await ja.sessionStart({ tz: TZ }), TZ) as any;
    expect(b.since).toMatch(/^2026-11-\d\d \d\d:\d\d$/);
    expect(b.decks[0].struggled_since).toEqual([
      `犬 (いぬ) = dog [meaning>kana: 1 again; answered "ねこ"] (card_id ${card.card_id})`,
    ]);
    const sentence = b.due.items.find((i: any) => i.prompts[0].show.startsWith("犬(いぬ)"));
    expect(sentence.prompts[0].ask[0]).toMatchObject({ direction: "front>back", answer: "there is a dog" });
    expect(JSON.stringify(b)).not.toMatch(/_local|"ruby"|"display"/);
  });
});
