import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { acceptedAnswers, answerSpec } from "../src/model/directions";
import {
  fillReadings,
  fullDisplay,
  normalizeBars,
  parseMarkup,
  plainText,
  readingText,
  rubySpans,
} from "../src/model/furigana";
import { checkAnswer } from "../src/model/grading";
import { makeUser, testClock } from "./helpers";

// Furigana word links ({行|い|行く}) and the one-answer display of sentence cards.

const time = testClock("2026-11-20T09:00:00Z");

async function makeStore() {
  return new Store(env.DB, await makeUser(), time.clock);
}

let store: Store;
beforeEach(async () => {
  time.reset();
  store = await makeStore();
});

type Problem = { field: string; text: string; status: string; candidates?: { kanji: string | null }[] };
const problemsOf = (r: unknown) => (r as { furigana_problems?: Problem[] }).furigana_problems ?? [];

describe("word links in furigana markup", () => {
  it("parses a third part and the full-width bar", () => {
    const want = [{ base: "行", reading: "い", word: "行く" }, { text: "きます" }];
    expect(parseMarkup("{行|い|行く}きます")).toEqual(want);
    expect(parseMarkup("{行｜い｜行く}きます")).toEqual(want);
    expect(parseMarkup("{今日｜きょう}")).toEqual([{ base: "今日", reading: "きょう" }]);
    expect(normalizeBars("{行｜い｜行く}きます｜")).toBe("{行|い|行く}きます｜");
    expect(plainText("{行|い|行く}きます")).toBe("行きます");
    expect(readingText("{行|い|行く}きます")).toBe("いきます");
    expect(fullDisplay("{行|い|行く}きます")).toBe("行(い)きます");
    // fillReadings keeps the link and fills bare spans.
    expect(fillReadings("{行|い|行く}きます、{雨}", new Map([["雨", "あめ"]]))).toBe("{行|い|行く}きます、{雨|あめ}");
    expect(rubySpans("{行|い|行く}く", (_b, x) => x.word === "行く")[0]).toEqual({
      text: "行",
      reading: "い",
      show: false,
    });
  });

  it("typed answers match a linked span in kanji or kana", () => {
    const marked = ["{明日|あした}{行|い|行く}きます"];
    for (const a of ["あしたいきます", "明日行きます", "あした行きます"])
      expect(checkAnswer("back", a, [plainText(marked[0]!)], undefined, marked).correct).toBe(true);
  });

  it("links a conjugated span to the single word it fits, at write time", async () => {
    await store.addWords("JP", [
      { kanji: "行く", kana: "いく", meaning: "to go" },
      { kanji: "来る", kana: "くる", meaning: "to come" },
      { kanji: "上がる", kana: "あがる", meaning: "to rise" },
      { kanji: "上げる", kana: "あげる", meaning: "to raise" },
    ]);
    const [b] = await store.addBasic("S", [
      {
        front: "I'll go, I'll come, it rises",
        back: "{行｜い}きます、{来|き}ます、{上|あ}がります",
        notes: "{来|き|来る}ます / {見|み|見える}ます",
      },
    ]);
    const note = await store.getNote(b!.note_id);
    // 行く: unique fit → linked (and the full-width bar normalised); 来る (くる ≠ き) is irregular: untouched;
    // 上: the が after the span fits 上がる, not 上げる → linked.
    expect(note.back).toBe("{行|い|行く}きます、{来|き}ます、{上|あ|上がる}がります");
    expect(note.notes).toBe("{来|き|来る}ます / {見|み|見える}ます");
    expect(problemsOf(b).map((p) => [p.field, p.text, p.status])).toEqual([
      ["notes", "{見|み|見える}", "unknown_link"],
    ]);
    // The text after the span fits two words (開け… is 開ける, or 開く's potential / imperative):
    // left unlinked and reported.
    await store.addWords("JP", [
      { kanji: "開く", kana: "あく", meaning: "to open (intr.)" },
      { kanji: "開ける", kana: "あける", meaning: "to open (tr.)" },
    ]);
    const [c] = await store.addBasic("S", [{ front: "open it", back: "{開|あ}けます" }]);
    expect(problemsOf(c).map((p) => [p.text, p.status])).toEqual([["{開|あ}", "ambiguous_link"]]);
    expect(problemsOf(c)[0]!.candidates!.map((x) => x.kanji)).toEqual(expect.arrayContaining(["開く", "開ける"]));
  });

  it("never links a span to a longer word that only starts with it ({私|わたし}は is not 私たち)", async () => {
    await store.addWords("JP", [
      { kanji: "私たち", kana: "わたしたち", meaning: "we" },
      { kanji: "少し", kana: "すこし", meaning: "a little" },
      { kanji: "高い", kana: "たかい", meaning: "high" },
      { kanji: "食べる", kana: "たべる", meaning: "to eat" },
    ]);
    const [b] = await store.addBasic("S", [
      {
        front: "{私|わたし}は {私|わたし}たち、{少|すこ}し {高|たか}かった {食|た}べた {高|たか}",
        back: "I, we, a little, it was high, ate",
      },
    ]);
    // Each occurrence is decided by the text after it: {私|わたし}たち is the word written in full.
    expect((await store.getNote(b!.note_id)).front).toBe(
      "{私|わたし}は {私|わたし|私たち}たち、{少|すこ|少し}し {高|たか|高い}かった {食|た|食べる}べた {高|たか}",
    );
  });

  it("links to a word added in the same call; a base that is itself a word isn't linked", async () => {
    const [w] = await store.addWords("JP", [
      { kanji: "飲む", kana: "のむ", meaning: "to drink", notes: "{飲|の}みます" },
    ]);
    expect((await store.getNote(w!.note_id)).notes).toBe("{飲|の|飲む}みます");
    await store.addWords("JP", [
      { kanji: "書", kana: "しょ", meaning: "writing" },
      { kanji: "書く", kana: "かく", meaning: "to write" },
    ]);
    const [b] = await store.addBasic("S", [{ front: "{書|か}きます", back: "I write" }]);
    expect((await store.getNote(b!.note_id)).front).toBe("{書|か}きます");
  });

  it("hides a linked span's reading once its word's reading card is known", async () => {
    const [iku, yuku] = await store.addWords("JP", [
      { kanji: "行く", kana: "いく", meaning: "to go" },
      { kanji: "行く", kana: "ゆく", meaning: "to go (literary)" },
    ]);
    await store.addBasic("S", [{ front: "{行|い|行く}きます、{行|ゆ|行く}きます", back: "I go" }]);
    const show = async () => (await store.getDue({ deck: "S" })).items[0]!.display!.front;
    expect(await show()).toBe("行(い)きます、行(ゆ)きます");
    const known = async (noteId: string) => {
      const card = (await store.getNote(noteId)).cards.find((c) => c.direction === "kanji>kana")!;
      await env.DB.prepare(`UPDATE cards SET state = 2, stability = 10 WHERE id = ?`).bind(card.card_id).run();
    };
    // Only いく is known: the span read い hides, the one read ゆ keeps its reading.
    await known(iku!.note_id);
    expect(await show()).toBe("行きます、行(ゆ)きます");
    await known(yuku!.note_id);
    expect(await show()).toBe("行きます、行きます");
  });
});

describe("sentence answers: one furigana answer + variants", () => {
  const note = {
    type: "basic" as const,
    front: "It rains today",
    back: "{今日|きょう}は {雨|あめ}です",
    extra: { alt_backs: ["{今日|きょう}、{雨|あめ}が{降|ふ}ります", "今日は 雨です"] },
  };

  it("answerSpec gives the marked answer, its display and the real variants once", () => {
    expect(answerSpec(note, "back", "front")).toEqual({
      answer: "{今日|きょう}は {雨|あめ}です",
      answer_display: "今日(きょう)は 雨(あめ)です",
      variants: ["{今日|きょう}、{雨|あめ}が{降|ふ}ります"],
    });
    expect(answerSpec(note, "front", "back")).toEqual({ answer: "It rains today" });
    // Word faces keep their accept lists.
    expect(answerSpec({ type: "word", kanji: "雨", kana: "あめ", meaning: "rain" }, "kana", "meaning")).toEqual({
      accept: ["あめ", "雨"],
    });
  });

  it("every {kanji|kana} segment of the back and of alt_backs may be typed either way; spaces don't matter", () => {
    const accept = acceptedAnswers(note, "back", "front");
    const marked = [note.back, ...note.extra.alt_backs];
    const ok = (a: string) => checkAnswer("back", a, accept, note.front, marked).correct;
    for (const a of ["きょうは あめです", "今日は 雨です", "今日は あめです", "きょうは雨です", "今日はあめです"])
      expect(ok(a), a).toBe(true);
    for (const a of ["きょう、雨がふります", "今日、あめが降ります", "今日 、 雨が 降ります"])
      expect(ok(a), a).toBe(true);
    expect(ok("きのうは あめです")).toBe(false);
  });

  it("get_due and get_pending_grading show answer/answer_display/variants, no flat spelling list", async () => {
    const [b] = await store.addBasic("S", [
      {
        front: "It rains today",
        back: "{今日|きょう}は{雨|あめ}です",
        accept: ["{今日|きょう}、{雨|あめ}が{降|ふ}ります"],
      },
    ]);
    const ask = (await store.getDue({ deck: "S" })).items[0]!.prompts[0]!.ask[0]!;
    expect(ask).toEqual({
      face: "back",
      card_id: expect.any(String),
      direction: "front>back",
      answer: "{今日|きょう}は{雨|あめ}です",
      answer_display: "今日(きょう)は雨(あめ)です",
      variants: ["{今日|きょう}、{雨|あめ}が{降|ふ}ります"],
    });
    const card = (await store.getNote(b!.note_id)).cards[0]!.card_id;
    await store.gradeLater([{ card_id: card, answer: "きょうはあめです" }]);
    const item = (await store.pendingGrading({})).items[0]!;
    expect(item).toMatchObject({
      answer: "きょうはあめです",
      expected: {
        answer: "{今日|きょう}は{雨|あめ}です",
        answer_display: "今日(きょう)は雨(あめ)です",
        variants: ["{今日|きょう}、{雨|あめ}が{降|ふ}ります"],
      },
    });
    expect(item).not.toHaveProperty("accept");
  });
});

describe("Japanese connector instructions", async () => {
  const { INSTRUCTIONS_JA } = await import("../src/mcp");
  it("stay short enough for the client (it truncates around 4000 characters)", () => {
    expect(INSTRUCTIONS_JA.length).toBeLessThan(3300);
    expect(INSTRUCTIONS_JA.indexOf("session_end")).toBeLessThan(600);
  });
});
