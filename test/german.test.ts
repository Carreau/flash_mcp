import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { StoreDe } from "../src/db/store-de";
import { HOUR, makeUser, testClock } from "./helpers";

const time = testClock("2026-11-21T09:00:00Z");

let de: StoreDe;
let userId: string;
beforeEach(async () => {
  time.reset();
  userId = await makeUser();
  de = new StoreDe(env.DB, userId, time.clock);
});

describe("German decks and words", () => {
  it("splits a raw teacher entry into lemma, article and plural", async () => {
    const [k] = await de.addWords("German", [{ lemma: "der Kuchen, die Kuchen", meaning: "cake" }]);
    expect(k).toMatchObject({
      status: "created",
      lemma: "Kuchen",
      article: "der",
      cards: ["de>meaning", "meaning>de"],
    });
    const note = await de.getNote(k!.note_id!);
    expect(note).toMatchObject({ lemma: "Kuchen", article: "der", plural: "die Kuchen", pos: "noun", meaning: "cake" });
    // Same word again (also without article): exists.
    const again = await de.addWords("German", [
      { lemma: "Kuchen", meaning: "cake" },
      { entry: "der Kuchen, -", meaning: "cake" },
    ]);
    expect(again.map((a) => a.status)).toEqual(["exists", "exists"]);
    // Explicit fields + separable verb.
    const [v] = await de.addWords("German", [
      { lemma: "auf|stehen", meaning: "to get up", verb_forms: "steht auf, ist aufgestanden" },
    ]);
    expect(await de.getNote(v!.note_id!)).toMatchObject({ lemma: "aufstehen", separable: "auf|stehen", pos: "verb" });
  });

  it("lookup: folded match, then Kölner Phonetik marked fuzzy", async () => {
    await de.addWords("German", [
      { entry: "der Schlüssel, die Schlüssel", meaning: "key" },
      { lemma: "glücklich", meaning: "happy", trap: "happy, not lucky" },
    ]);
    const l = await de.lookup({
      words: [{ lemma: "schluessel" }, { lemma: "Schlüsel" }, { lemma: "Tisch" }, { lemma: "glücklich" }],
    });
    expect(l.words[0]).toMatchObject({ found: true, lemma: "Schlüssel", article: "der" });
    expect(l.words[0]).not.toHaveProperty("fuzzy");
    expect(l.words[1]).toMatchObject({ found: true, fuzzy: true, lemma: "Schlüssel" });
    expect(l.words[2]).toMatchObject({ found: false, status: "not_found" });
    expect(l.words[3]).toMatchObject({ found: true, trap: "happy, not lucky" });
  });
});

describe("German review", () => {
  it("rate accepts parts; update_note re-keys the word", async () => {
    const [k] = await de.addWords("German", [{ lemma: "Kuchen", article: "der", meaning: "cake" }]);
    const note = await de.getNote(k!.note_id!);
    const prod = note.cards.find((c) => c.direction === "meaning>de")!;
    const [r] = await de.rate([{ card_id: prod.card_id, rating: "hard", parts: { plural: false } }]);
    expect(r).toMatchObject({ rating: "hard", parts: { plural: false } });
    const [u] = await de.updateNotes([{ note_id: k!.note_id!, article: "das", plural: "Kuchen" }]);
    expect(u).toMatchObject({ article: "das", plural: "die Kuchen" });
    expect((await de.lookup({ words: [{ lemma: "das Kuchen" }] })).words[0]).toMatchObject({ found: true });
    expect((await de.addWords("German", [{ lemma: "Kuchen", article: "der", meaning: "cake" }]))[0]!.status).toBe(
      "created",
    );
  });
});

describe("lesson brief", () => {
  it("session_start lists recurring part mistakes with the notes behind them", async () => {
    const [k] = await de.addWords("German", [{ lemma: "Zeitung", article: "die", meaning: "newspaper" }]);
    const card = (await de.getNote(k!.note_id!)).cards.find((c) => c.direction === "meaning>de")!;
    await de.rate([{ card_id: card.card_id, rating: "hard", parts: { article: false, word: true } }]);
    time.now += HOUR;
    await de.rate([{ card_id: card.card_id, rating: "hard", parts: { article: false, word: true } }]);
    const s = await de.sessionStart({ include_due: false });
    expect(s.patterns.by_direction[0]).toMatchObject({ direction: "meaning>de", reviews: 2, hard: 2, fail_share: 1 });
    expect(s.patterns.parts?.[0]).toMatchObject({ part: "article", graded: 2, wrong: 2 });
    expect(s.patterns.parts?.[0]?.notes[0]).toMatchObject({ lemma: "Zeitung", article: "die", wrong: 2 });
  });
});

describe("German identity (teacher feedback 2026-11-22)", () => {
  it("a lowercase lemma never matches a noun; pos keeps homographs apart", async () => {
    await de.addWords("Lessons", [{ lemma: "Morgen", article: "der", meaning: "morning" }]);
    const res = (await de.bulkImport({
      deck: "Lessons",
      rows: [{ lemma: "morgen", pos: "adv", meaning: "tomorrow" }],
    })) as any;
    expect(res).toMatchObject({ created: 1, existing: 0 });
    expect(res.parse_warnings[0].warnings.join(" ")).toMatch(/der Morgen \(morning\).*capitalization/);

    await de.addWords("Lessons", [{ lemma: "sein", pos: "verb", meaning: "to be" }]);
    const [poss] = await de.addWords("Lessons", [{ lemma: "sein", pos: "possessive", meaning: "his" }]);
    expect(poss).toMatchObject({ status: "created" });
    // Same pos again: exists, and says what it matched and why.
    const [again] = (await de.addWords("Lessons", [{ lemma: "sein", pos: "possessive", meaning: "his" }])) as any[];
    expect(again).toMatchObject({ status: "exists", matched: { lemma: "sein", pos: "possessive", meaning: "his" } });
    expect(again.reason).toBeTruthy();
    // No pos with two candidates: ambiguous, both listed.
    const [amb] = (await de.addWords("Lessons", [{ lemma: "sein", meaning: "x" }])) as any[];
    expect(amb.status).toBe("ambiguous");
    expect(amb.candidates.map((c: any) => c.pos).sort()).toEqual(["possessive", "verb"]);
    // The noun shortcut still works: "Schlüssel" without article updates der Schlüssel.
    await de.addWords("Lessons", [{ lemma: "Schlüssel", article: "der", meaning: "key" }]);
    const [k] = (await de.addWords("Lessons", [{ lemma: "Schlüssel", meaning: "key" }])) as any[];
    expect(k).toMatchObject({
      status: "exists",
      matched: { article: "der" },
      reason: "no article given, matched by lemma",
    });
  });

  it("session_end reviews: homographs need pos; case mismatch is a problem, not a new word", async () => {
    await de.addWords("Lessons", [
      { lemma: "zu", pos: "prep", meaning: "to" },
      { lemma: "zu", pos: "adv", meaning: "too" },
      { lemma: "Morgen", article: "der", meaning: "morning" },
    ]);
    const s = await de.sessionStart({ include_due: false });
    const out = (await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "zu", direction: "de>meaning", rating: "good" },
        { lemma: "zu", pos: "adverb", direction: "de>meaning", rating: "good" },
        { lemma: "morgen", direction: "de>meaning", rating: "good", meaning: "tomorrow" },
      ],
    })) as any;
    const byIndex = Object.fromEntries(out.problems.map((p: any) => [p.index, p]));
    expect(byIndex[0]).toMatchObject({ status: "ambiguous" });
    expect(byIndex[0].candidates).toHaveLength(2);
    expect(byIndex[1]).toBeUndefined();
    expect(byIndex[2]).toMatchObject({ status: "case_mismatch" });
  });

  it("plural-only nouns: die Ferien (pl.), no plural part", async () => {
    const res = (await de.bulkImport({
      deck: "Lessons",
      csv: "lemma,plural_only,meaning\nFerien,true,holidays",
    })) as any;
    expect(res.created).toBe(1);
    const [f] = await de.searchNotes({ query: "Ferien" });
    const note = await de.getNote(f!.note_id);
    expect(note).toMatchObject({ article: "die", plural: "(pl.)", pos: "noun" });
    const due = await de.getDue({ deck: "Lessons", all_prompts: true, include_new: true });
    const item = due.items.find((i: any) => i.note_id === f!.note_id) as any;
    expect(item.faces.de).toBe("die Ferien (pl.)");
    const prod = item.prompts.flatMap((p: any) => p.ask).find((a: any) => a.face === "de");
    expect(prod.parts.map((p: any) => p.name)).toEqual(["article", "word"]);
  });
});

describe("German lookup and updates (follow-up 2026-11-22)", () => {
  it("lookup prefers the lemma as written; pos narrows; candidates carry pos", async () => {
    await de.addWords("Lessons", [
      { lemma: "Morgen", article: "der", meaning: "morning" },
      { lemma: "morgen", pos: "adv", meaning: "tomorrow" },
      { lemma: "sein", pos: "verb", meaning: "to be" },
      { lemma: "sein", pos: "possessive", meaning: "his" },
    ]);
    const r = (await de.lookup({
      verbose: true,
      words: [
        { lemma: "morgen" },
        { lemma: "Morgen" },
        { lemma: "MORGEN" },
        { lemma: "sein", pos: "verb" },
        { lemma: "sein" },
      ],
    })) as any;
    const [low, cap, upper, seinVerb, sein] = r.words;
    expect(low).toMatchObject({ found: true });
    expect(JSON.stringify(low)).toContain("tomorrow");
    expect(cap).toMatchObject({ found: true });
    expect(JSON.stringify(cap)).toContain("morning");
    expect(upper.status).toBe("ambiguous");
    expect(seinVerb).toMatchObject({ found: true });
    expect(JSON.stringify(seinVerb)).toContain("to be");
    expect(sein.status).toBe("ambiguous");
    expect(sein.candidates.map((c: any) => c.pos).sort()).toEqual(["possessive", "verb"]);
  });

  it("session_end: morgen and Morgen resolve to their own notes", async () => {
    await de.addWords("Lessons", [
      { lemma: "Morgen", article: "der", meaning: "morning" },
      { lemma: "morgen", pos: "adv", meaning: "tomorrow" },
    ]);
    const s = await de.sessionStart({ include_due: false });
    const out = (await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "morgen", direction: "de>meaning", rating: "good" },
        { lemma: "Morgen", direction: "de>meaning", rating: "good" },
      ],
    })) as any;
    expect(out.problems).toEqual([]);
  });

  it("on_conflict update returns the note after the change, and before", async () => {
    await de.addWords("Lessons", [{ lemma: "Ferien", article: "die", plural: "die Ferien", meaning: "holidays" }]);
    const [u] = (await de.addWords(
      "Lessons",
      [{ lemma: "Ferien", article: "die", plural_only: true, meaning: "holidays" }],
      {
        on_conflict: "update",
      },
    )) as any[];
    expect(u).toMatchObject({ status: "updated", matched: { plural: "(pl.)" }, before: { plural: "die Ferien" } });
  });
});
