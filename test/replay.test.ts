import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { DAY, HOUR, makeUser, testClock } from "./helpers";

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;
beforeEach(async () => {
  time.reset();
  const user = await makeUser();
  ja = new Store(env.DB, user, time.clock);
  de = new StoreDe(env.DB, user, time.clock);
});

interface Row {
  id: string;
  note_id: string;
  suspended: number;
  stability: number;
  lapses: number;
  reps: number;
  state: number;
  due: number;
}
const card = (noteId: string, direction: string, table = "cards") =>
  env.DB.prepare(`SELECT * FROM ${table} WHERE note_id = ? AND direction = ?`)
    .bind(noteId, direction)
    .first<Row>()
    .then((c) => c!);
const addTree = async () => (await ja.addWords("D", [{ kanji: "木", kana: "き", meaning: "tree" }]))[0]!.note_id;

describe("cards set aside stay set aside", () => {
  it("a Japanese note edit doesn't bring them back, an explicit set_directions does", async () => {
    const note = await addTree();
    const c = await card(note, "kanji>meaning");
    await ja.nudgeCards([{ card_id: c.id, action: "suspend", reason: "group:tree" }]);
    await ja.updateNotes([{ note_id: note, notes: "a typo fixed", tags: ["x"], meaning: "tree, wood" }]);
    expect((await card(note, "kanji>meaning")).suspended).toBe(1);
    await ja.addWords("D", [{ kanji: "木", kana: "き", meaning: "tree" }], { on_conflict: "merge" });
    expect((await card(note, "kanji>meaning")).suspended).toBe(1);
    await ja.setDirections(note, ["kanji>meaning"], []);
    expect((await card(note, "kanji>meaning")).suspended).toBe(0);
  });

  it("a face that comes back brings its cards back", async () => {
    const note = await addTree();
    await ja.updateNotes([{ note_id: note, kanji: null }]);
    expect((await card(note, "kanji>meaning")).suspended).toBe(1);
    await ja.updateNotes([{ note_id: note, kanji: "木" }]);
    expect((await card(note, "kanji>meaning")).suspended).toBe(0);
  });

  it("de: switching another direction off doesn't, nor does apply_to_existing", async () => {
    const [w] = await de.addWords("D", [{ lemma: "Baum", article: "der", meaning: "tree" }]);
    const note = w!.note_id as string;
    const c = await card(note, "de>meaning", "de_cards");
    await de.nudgeCards([{ card_id: c.id, action: "suspend" }]);
    await de.setDirections(note, [], ["meaning>de"]);
    await de.updateDeck("D", { apply_to_existing: true });
    expect((await card(note, "de>meaning", "de_cards")).suspended).toBe(1);
    expect((await card(note, "meaning>de", "de_cards")).suspended).toBe(0);
  });
});

describe("reviews and nudges are replayed together", () => {
  /** Three reviews of kanji>meaning, the last one "again", then `between`, then that one regraded to good. */
  const regraded = async (between: (note: string, id: string) => Promise<unknown>) => {
    const note = await addTree();
    const c = await card(note, "kanji>meaning");
    for (const rating of ["good", "good", "again"] as const) {
      time.now += 3 * DAY;
      await ja.rate([{ card_id: c.id, rating }]);
    }
    time.now += 2 * DAY;
    await between(note, c.id);
    const r = await env.DB.prepare(`SELECT id FROM review_log WHERE card_id = ? AND rating = 1`)
      .bind(c.id)
      .first<{ id: string }>();
    await ja.regradeReviews([{ review_id: r!.id, rating: "good" }]);
    return card(note, "kanji>meaning");
  };

  it("a regrade counts the same after a sooner nudge, which still makes the card due", async () => {
    const plain = await regraded(() => Promise.resolve());
    time.reset();
    ja = new Store(env.DB, await makeUser(), time.clock);
    const nudged = await regraded((_, id) => ja.nudgeCards([{ card_id: id, action: "sooner" }]));
    expect(nudged).toMatchObject({ lapses: 0, reps: plain.reps });
    expect(nudged.stability).toBeCloseTo(plain.stability);
    expect(nudged.due).toBeLessThanOrEqual(time.now);
  });

  it("a regrade counts after a sibling's Easy pushed the card", async () => {
    const pushed = await regraded(async (note) =>
      ja.rate([{ card_id: (await card(note, "kana>meaning")).id, rating: "easy" }]),
    );
    expect(pushed.lapses).toBe(0);
  });

  it("a lesson saved late still counts after a sibling's Easy", async () => {
    const note = await addTree();
    const c = await card(note, "kanji>meaning");
    for (let i = 0; i < 3; i++) {
      time.now += 5 * DAY;
      await ja.rate([{ card_id: c.id, rating: "good" }]);
    }
    time.now += 5 * DAY;
    const lesson = time.now;
    time.now += 2 * HOUR;
    await ja.rate([{ card_id: (await card(note, "kana>meaning")).id, rating: "easy" }]);
    const before = await card(note, "kanji>meaning");
    time.now += HOUR;
    await ja.rate([{ card_id: c.id, rating: "again", reviewed_at: lesson }]);
    const after = await card(note, "kanji>meaning");
    expect(after.lapses).toBe(1);
    expect(after.stability).toBeLessThan(before.stability);
  });

  it("reviews before a reset don't come back with a late one", async () => {
    const note = await addTree();
    const c = await card(note, "kanji>meaning");
    time.now += DAY;
    await ja.rate([{ card_id: c.id, rating: "good" }]);
    time.now += DAY;
    await ja.nudgeCards([{ card_id: c.id, action: "reset" }]);
    time.now += HOUR;
    await ja.rate([{ card_id: c.id, rating: "good", reviewed_at: time.now - 5 * HOUR }]);
    expect(await card(note, "kanji>meaning")).toMatchObject({ state: 0, reps: 0 });
  });
});

describe("session_end append", () => {
  it("adds to the lesson note and next steps; a corrected full note replaces", async () => {
    const s = await ja.sessionStart({});
    const read = () =>
      env.DB.prepare(`SELECT lesson_note, next_steps FROM study_sessions WHERE id = ?`).bind(s.session_id).first();
    await ja.sessionEnd(s.session_id, { lesson_note: "Note A.", next_steps: "Step 1." });
    await ja.sessionEnd(s.session_id, { append: true, lesson_note: "Note B." });
    expect(await read()).toEqual({ lesson_note: "Note A.\n\nNote B.", next_steps: "Step 1." });
    await ja.sessionEnd(s.session_id, { append: true, lesson_note: "Note A.\n\nNote B. And C." });
    expect(await read()).toMatchObject({ lesson_note: "Note A.\n\nNote B. And C." });
  });
});

describe("session_end input", () => {
  it("reports every bad entry at once, and the open sessions for a wrong session id", async () => {
    const s = await ja.sessionStart({});
    const word = { kana: "き", rating: "good" as const };
    await expect(
      ja.sessionEnd(s.session_id, { reviews: [word, { rating: "good" }, { ...word, reviewed_at: "soon" }] }),
    ).rejects.toThrow(/reviews\[0\][^]*reviews\[1\][^]*reviews\[2\]/);
    await expect(ja.sessionEnd("nope", {})).rejects.toThrow(s.session_id);
  });

  it("a deck name that differs only in capitals is the same deck", async () => {
    await ja.addWords("Lessons", [{ kanji: "木", kana: "き", meaning: "tree" }]);
    await ja.addWords("lessons", [{ kana: "ねこ", meaning: "cat" }]);
    expect((await ja.listDecks()).map((d) => d.name)).toEqual(["Lessons"]);
  });
});
