import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { StoreEn, phoneticEn } from "../src/db/store-en";
import { makeUser, testClock } from "./helpers";

const time = testClock("2026-11-21T09:00:00Z");

let en: StoreEn;

beforeEach(async () => {
  time.reset();
  en = new StoreEn(env.DB, await makeUser(), time.clock);
});

describe("English phonetic key", () => {
  it("groups common misspellings and sound-alikes", () => {
    const same = [
      ["phone", "fone"],
      ["knight", "nite"],
      ["receive", "recieve"],
      ["colour", "color"],
      ["through", "thru"],
      ["separate", "seperate"],
      ["write", "rite"],
      ["accommodate", "acommodate"],
    ];
    for (const [a, b] of same) expect(phoneticEn(a!), `${a} / ${b}`).toBe(phoneticEn(b!));
    expect(phoneticEn("cat")).not.toBe(phoneticEn("dog"));
    expect(phoneticEn("ship")).not.toBe(phoneticEn("sip"));
    expect(phoneticEn("")).toBe("");
  });
});

describe("English decks and words", () => {
  it('parses "go, went, gone" into verb_forms', async () => {
    const [g] = await en.addWords("English", [{ word: "go, went, gone", meaning: "aller" }]);
    expect(g).toMatchObject({ status: "created", word: "go", cards: ["en>meaning", "meaning>en"] });
    expect(await en.getNote(g!.note_id!)).toMatchObject({
      word: "go",
      verb_forms: "went, gone",
      pos: "verb",
      meaning: "aller",
    });
    // Same word again, plain: exists.
    expect((await en.addWords("English", [{ word: "go", meaning: "aller" }]))[0]!.status).toBe("exists");
  });

  it("colour/color: either spelling finds the word", async () => {
    await en.addWords("English", [
      { word: "colour (US color)", meaning: "couleur" },
      { word: "organise", meaning: "organiser" },
    ]);
    const l = await en.lookup({
      words: [{ word: "color" }, { word: "Colour" }, { word: "organize" }, { word: "table" }],
    });
    expect(l.words[0]).toMatchObject({ found: true, word: "colour" });
    expect(l.words[0]).not.toHaveProperty("fuzzy");
    expect(l.words[1]).toMatchObject({ found: true, word: "colour" });
    expect(l.words[2]).toMatchObject({ found: true, word: "organise" });
    expect(l.words[3]).toMatchObject({ found: false, status: "not_found" });
    // A typo is found by sound, flagged fuzzy.
    await en.addWords("English", [{ word: "receive", meaning: "recevoir" }]);
    expect((await en.lookup({ words: [{ word: "recieve" }] })).words[0]).toMatchObject({
      found: true,
      fuzzy: true,
      word: "receive",
    });
  });
});

describe("English review", () => {
  it("UK/US spellings are in the accept list of production prompts", async () => {
    await en.addWords("English", [{ word: "colour", meaning: "couleur" }]);
    const all = await en.getDue({ deck: "English", all_prompts: true });
    const prod = (all.items[0]!.prompts as { show: string; ask: { accept: string[] }[] }[]).find(
      (p) => p.show === "meaning",
    )!;
    expect(prod.ask[0]!.accept[0]).toBe("colour");
    expect(prod.ask[0]!.accept).toContain("color");
  });

  it("update_note re-keys on pos; variants are editable", async () => {
    const [r] = await en.addWords("English", [{ word: "record", meaning: "disque" }]);
    const [u] = await en.updateNotes([{ note_id: r!.note_id!, pos: "n.", variants: ["recording"] }]);
    expect(u).toMatchObject({ pos: "noun", variants: ["recording"] });
    expect((await en.lookup({ words: [{ word: "record (noun)" }] })).words[0]).toMatchObject({ found: true });
    expect((await en.addWords("English", [{ word: "record", pos: "verb", meaning: "enregistrer" }]))[0]!.status).toBe(
      "created",
    );
  });
});
