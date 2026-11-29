import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";

// Words linked from furigana markup: the note detail's `links`, the cards browser's
// links=missing|any filter and search_notes missing_links.

const clock = () => Date.parse("2026-11-20T09:00:00Z");

async function makeUser() {
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(id, `${id}@example.com`)
    .run();
  return new Store(env.DB, id, clock);
}

let store: Store;
let ids: Record<string, string>;
beforeEach(async () => {
  store = await makeUser();
  const words = await store.addWords("JP", [
    { kanji: "今日", kana: "きょう", meaning: "today" },
    { kanji: "行く", kana: "いく", meaning: "to go" },
    { kanji: "方", kana: "かた", meaning: "person (polite)" },
    { kanji: "方", kana: "ほう", meaning: "direction, side" },
    {
      kanji: "雨",
      kana: "あめ",
      meaning: "rain",
      notes: "{雨|あめ}が{降|ふ|降る}る",
      extra: { example: "{今日|きょう}は{雨|あめ}" },
    },
  ]);
  ids = Object.fromEntries(words.map((w) => [`${w.kanji}:${w.kana}`, w.note_id]));
  const basics = await store.addBasic("JP", [
    // linked word, conjugation link, missing word (explicit link and plain base), duplicate span
    {
      front: "{今日|きょう}は{学校|がっこう}に{行|い|行く}きます。{今日|きょう}も{泳|およ|泳ぐ}ぐ",
      back: "Today I go to school.",
    },
    // ambiguous (bare span, two notes 方), reading picks one (ほう)
    { front: "{方}と{方|ほう}", back: "person and side", notes: "no {noun} markup here" },
    // no markup at all
    { front: "こんにちは", back: "hello" },
    // literal braces only
    { front: "{noun}が好き", back: "like {noun}" },
  ]);
  ids.sentence = basics[0]!.note_id;
  ids.ambiguous = basics[1]!.note_id;
  ids.plain = basics[2]!.note_id;
  ids.braces = basics[3]!.note_id;
});

describe("note links", () => {
  it("lists linked, conjugation-linked and missing words once each", async () => {
    const d = await store.noteDetail(ids.sentence!);
    expect(d.history).toEqual([]); // still noteHistory's shape
    expect(d.links).toEqual([
      {
        base: "今日",
        reading: "きょう",
        word: null,
        note_id: ids["今日:きょう"],
        kana: "きょう",
        meaning: "today",
        field: "front",
      },
      { base: "学校", reading: "がっこう", word: null, note_id: null, kana: null, meaning: null, field: "front" },
      {
        base: "行",
        reading: "い",
        word: "行く",
        note_id: ids["行く:いく"],
        kana: "いく",
        meaning: "to go",
        field: "front",
      },
      { base: "泳", reading: "およ", word: "泳ぐ", note_id: null, kana: null, meaning: null, field: "front" },
    ]);
  });

  it("reports ambiguous targets with candidates; the reading disambiguates", async () => {
    const d = await store.noteDetail(ids.ambiguous!);
    expect(d.links).toHaveLength(2);
    expect(d.links[0]).toMatchObject({ base: "方", reading: null, note_id: null });
    expect(new Set(d.links[0]!.candidates)).toEqual(new Set([ids["方:かた"], ids["方:ほう"]]));
    expect(d.links[1]).toMatchObject({
      base: "方",
      reading: "ほう",
      note_id: ids["方:ほう"],
      meaning: "direction, side",
    });
    expect(d.links[1]!.candidates).toBeUndefined();
  });

  it("reads notes and extra.example of word notes, skipping the note itself", async () => {
    const d = await store.noteDetail(ids["雨:あめ"]!);
    expect(d.links.map((l) => [l.word ?? l.base, l.field, l.note_id])).toEqual([
      ["降る", "notes", null],
      ["今日", "extra.example", ids["今日:きょう"]],
    ]);
    expect((await store.noteDetail(ids.plain!)).links).toEqual([]);
    expect((await store.noteDetail(ids.braces!)).links).toEqual([]);
  });
});

describe("finding notes with missing word links", () => {
  const browseIds = async (links: "any" | "missing", query?: string) =>
    new Set((await store.browseNotes({ links, query, sort: "added" })).notes.map((n) => n.note_id));

  it("browse filters links=missing and links=any", async () => {
    expect(await browseIds("missing")).toEqual(new Set([ids.sentence, ids["雨:あめ"]]));
    expect(await browseIds("any")).toEqual(new Set([ids.sentence, ids.ambiguous, ids["雨:あめ"]]));
    // combines with the other filters
    expect(await browseIds("missing", "school")).toEqual(new Set([ids.sentence]));
    expect((await store.browseNotes({ links: "missing" })).total).toBe(2);
    // a word added later fixes the link
    await store.addWords("JP", [
      { kanji: "学校", kana: "がっこう", meaning: "school" },
      { kanji: "泳ぐ", kana: "およぐ", meaning: "to swim" },
    ]);
    expect(await browseIds("missing")).toEqual(new Set([ids["雨:あめ"]]));
  });

  it("search_notes missing_links lists the missing targets per note", async () => {
    const res = await store.searchNotes({ missing_links: true, type: "basic" });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      note_id: ids.sentence,
      missing_links: [
        { base: "学校", reading: "がっこう", word: null, field: "front" },
        { base: "泳", reading: "およ", word: "泳ぐ", field: "front" },
      ],
    });
    // without the flag the output is unchanged
    const plain = await store.searchNotes({ type: "basic" });
    expect(plain.every((n) => !("missing_links" in n))).toBe(true);
  });
});
