import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { buildUnifiedServer } from "../src/mcp-unified";
import { makeUser } from "./helpers";

// session_end on /mcp: one `words` list (src/session-end.ts); the older lists still work.

type Handler = (a: unknown, c: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }>;
let tools: Record<string, { handler: Handler }>;
const raw = async (name: string, args: object) => {
  const r = await tools[name]!.handler(args, {});
  return { error: !!r.isError, text: r.content[0]!.text };
};
const call = async (name: string, args: object) => {
  const r = await raw(name, args);
  expect(r.error, r.text).toBe(false);
  return JSON.parse(r.text);
};
const start = async (language: string) => (await call("session_start", { language })).session_id as string;

beforeEach(async () => {
  const server = await buildUnifiedServer(env.DB, await makeUser());
  tools = (server as unknown as { _registeredTools: typeof tools })._registeredTools;
});

describe("session_end words", () => {
  it("rates, nudges, marks seen and adds, in one list (ja)", async () => {
    const language = "ja";
    await call("add_words", {
      language,
      deck: "D",
      words: [
        { kanji: "犬", kana: "いぬ", meaning: "dog" },
        { kana: "パン", meaning: "bread" },
        { kanji: "水", kana: "みず", meaning: "water" },
      ],
    });
    await call("add_basic", { language, deck: "D", cards: [{ front: "犬がいます", back: "there is a dog" }] });
    const session_id = await start(language);
    const words = [
      { word: "水", result: "seen" },
      { word: "犬", reading: "いぬ", direction: "kana>meaning", result: "hard", answer: "cat", feedback: "dog" },
      { word: "ねこ", result: "good", direction: "kana>meaning" },
      { word: "猫", reading: "ねこ", meaning: "cat", result: "new" },
      { sentence_part: "がいます", result: "good" },
      { word: "パン", result: "used_well" },
      { sentence: "水です", back: "it is water", result: "new" },
      { word: "ない", result: "used_badly" },
    ];
    const end = { language, session_id, words, lesson_note: "animals" };
    const dry = await call("session_end", { ...end, dry_run: true });
    const rated = dry.words.filter((w: any) => w.as === "rated").map((w: any) => w.index);
    expect(rated).toEqual([1, 2, 4]);
    expect(dry.words.map((w: any) => [w.index, w.as])).toContainEqual([5, "nudged"]);
    const order = dry.words.map((w: any) => w.index);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(dry.add_words).toBeUndefined();
    const r = await call("session_end", end);
    expect(r.summary).toMatchObject({ ratings: { hard: 1 } });
    expect(r.nudge_problems.map((p: any) => p.index)).toContain(7);
    const found = await call("search_notes", { language });
    expect(found.map((n: any) => n.kana ?? n.front)).toEqual(expect.arrayContaining(["ねこ", "水です"]));
    expect((await call("session_end", end)).duplicate_request).toBe(true);
  });

  it("takes a word as written in the other languages", async () => {
    const cases = [
      ["de", "der Tisch, -e", "der Tisch", "meaning>de", { article: false }],
      ["en", "go, went, gone", "go", "meaning>en", { past: false }],
      ["pt", "o pão, os pães", "o pão", "meaning>pt", { article: false }],
      ["ar", "كِتَاب ج كُتُب", "كتاب", "meaning>ar", { plural: false }],
    ] as const;
    for (const [language, add, word, direction, parts] of cases) {
      const session_id = await start(language);
      const first = { language, session_id, deck: "D", words: [{ word: add, meaning: "x", result: "new" }] };
      expect((await call("session_end", first)).notes_created).toHaveLength(1);
      const next = { language, session_id: await start(language), words: [{ word, direction, result: "hard", parts }] };
      const r = await call("session_end", next);
      expect(r.problems ?? [], language).toEqual([]);
      expect(r.summary, language).toMatchObject({ ratings: { hard: 1 } });
      expect(r.notes_created).toEqual([]);
    }
  });

  it("says which entry is wrong and writes nothing", async () => {
    const session_id = await start("ja");
    const bad = async (words: object[]) => (await raw("session_end", { language: "ja", session_id, words })).text;
    expect(await bad([{ word: "犬", result: "good" }])).toContain("words[0]: give the reading of 犬");
    expect(await bad([{ word: "いぬ", result: "new" }])).toContain("words[0]: new needs meaning");
    expect(await bad([{ result: "good" }])).toContain("words[0]: give card_id, word or sentence");
    expect(await bad([{ word: "いぬ", result: "good", anser: "x" }])).toContain("did you mean answer?");
  });

  it("shapes new notes, suspends, and names words in messages", async () => {
    const language = "ja";
    await call("add_words", {
      language,
      deck: "D",
      words: [
        { kana: "パン", meaning: "bread" },
        { kana: "みず", meaning: "water" },
      ],
    });
    const session_id = await start(language);
    const words = [
      {
        word: "犬",
        reading: "いぬ",
        meaning: "dog",
        result: "good",
        direction: "kana>meaning",
        directions: ["kana>meaning"],
      },
      { sentence: "犬です", back: "it is a dog", result: "new", accept: ["いぬです"], extra: { retire_after_good: 2 } },
      { word: "パン", result: "used_well" },
      { word: "みず", result: "suspend", reason: "retired" },
    ];
    const r = await call("session_end", { language, session_id, deck: "D", words });
    expect(r.nudge_problems.map((p: any) => [p.index, p.reason])).toEqual([
      [2, expect.stringContaining("send the word as seen")],
      [2, expect.stringContaining("send the word as seen")],
    ]);
    const notes = await call("search_notes", { language, verbose: true });
    const dog = notes.find((n: any) => n.kana === "いぬ");
    expect(Object.keys(dog.cards ?? dog.directions ?? {}).length || dog.directions?.length).toBe(1);
    const bad = await raw("session_end", {
      language,
      session_id: await start(language),
      words: [{ word: "ねこ", meaning: "cat", result: "new", directions: ["nope"] }],
    });
    expect(bad.error).toBe(true);
    expect(bad.text).not.toMatch(/add_words/);
  });

  it("still takes the older lists", async () => {
    const session_id = await start("ja");
    const reviews = [{ kana: "いぬ", meaning: "dog", direction: "kana>meaning", rating: "good" }];
    const r = await call("session_end", { language: "ja", session_id, deck: "D", reviews });
    expect(r.notes_created).toHaveLength(1);
  });
});

describe("session_end words and teaching items", () => {
  it("items' note_refs find words this call creates", async () => {
    const language = "ja";
    const session_id = await start(language);
    const r = await call("session_end", {
      language,
      session_id,
      deck: "D",
      words: [{ word: "図書館", reading: "としょかん", meaning: "library", result: "new" }],
      items: [
        { id: "lib", kind: "word_check", title: "library", note_refs: [{ kanji: "図書館", kana: "としょかん" }] },
      ],
    });
    expect(JSON.stringify(r.teaching ?? r)).not.toMatch(/unmatched|not found/i);
    const items = await call("teaching_items", { language, ids: ["lib"] });
    expect(JSON.stringify(items)).toMatch(/note_ids":\["[0-9a-f-]{36}"\]|図書館/);
  });
});

describe("grading rules", () => {
  it("reach each language in language_rules, not in the shared tool texts", async () => {
    const de = await call("session_start", { language: "de" });
    expect(de.language_rules).toContain("Article and plural do matter");
    const ja = await call("session_start", { language: "ja" });
    expect(ja.language_rules).not.toContain("Article and plural");
  });
});
