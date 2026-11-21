import { describe, expect, it } from "vitest";
import {
  ENGLISH_RULES,
  acceptedAnswersEn,
  answerPartsEn,
  checkAnswerEn,
  foldEn,
  foldFr,
  formKeyEn,
  matchKeyEn,
  meaningPartsFr,
  normalizeMeaningFr,
  parseEnglishEntry,
  spellingVariantsEn,
  type EnNote,
} from "../src/lang/en";

const go: EnNote = { word: "go", pos: "verb", verb_forms: "went, gone", meaning: "aller" };
const be: EnNote = { word: "be", pos: "verb", verb_forms: "was/were, been", meaning: "être" };
const giveUp: EnNote = {
  word: "give up",
  pos: "phrasal verb",
  particle: "up",
  verb_forms: "gave, given",
  meaning: "abandonner, renoncer",
};
const colour: EnNote = { word: "colour", pos: "noun", variants: ["color"], meaning: "couleur" };
const write: EnNote = { word: "write", pos: "verb", meaning: "écrire (un texte)" };
const lenient = { spelling: "lenient" } as const;
const strict = { spelling: "strict" } as const;

describe("fold", () => {
  it("folds case, spacing and curly quotes", () => {
    expect(foldEn("  Hello   World ")).toBe("hello world");
    expect(foldEn("Don’t")).toBe("don't");
    expect(foldEn("“Hi”")).toBe('"hi"');
  });
  it("strips a leading 'to' only when asked", () => {
    expect(foldEn("To go")).toBe("to go");
    expect(foldEn("To go", { verb: true })).toBe("go");
    expect(foldEn("tomato", { verb: true })).toBe("tomato");
  });
  it("match and form keys", () => {
    expect(matchKeyEn("To give up")).toBe("give up");
    expect(matchKeyEn("Colour")).toBe("colour");
    expect(formKeyEn("Record", "noun")).not.toBe(formKeyEn("record", "verb"));
    expect(formKeyEn("Record", "noun")).toBe("record|noun");
    expect(formKeyEn("record")).toBe("record|");
  });
});

describe("spellingVariantsEn", () => {
  it.each([
    ["colour", ["color"]],
    ["color", ["colour"]],
    ["favourite", ["favorite"]],
    ["organise", ["organize"]],
    ["organization", ["organisation"]],
    ["organisation", ["organization"]],
    ["analyse", ["analyze"]],
    ["centre", ["center"]],
    ["theater", ["theatre"]],
    ["travelled", ["traveled"]],
    ["traveling", ["travelling"]],
    ["cancelled", ["canceled"]],
    ["catalogue", ["catalog"]],
    ["grey", ["gray"]],
    ["aluminium", ["aluminum"]],
    ["programme", ["program"]],
    ["tyre", ["tire"]],
  ])("%s → %j", (w, v) => expect(spellingVariantsEn(w)).toEqual(v));

  it("leaves look-alikes alone", () => {
    for (const w of [
      "acre",
      "genre",
      "ogre",
      "massacre",
      "advise",
      "exercise",
      "surprise",
      "size",
      "prize",
      "hour",
      "doctor",
      "error",
      "dog",
      "table",
    ]) {
      expect(spellingVariantsEn(w)).toEqual([]);
    }
  });
  it("handles phrases", () => {
    expect(spellingVariantsEn("colour blind")).toEqual(["color blind"]);
  });
});

describe("parseEnglishEntry", () => {
  it("irregular verb forms", () => {
    const r = parseEnglishEntry("go, went, gone");
    expect(r).toMatchObject({ word: "go", pos: "verb", verb_forms: "went, gone", related: [] });
    expect(r.warnings.length).toBeGreaterThan(0);
  });
  it("phrasal verb with to", () => {
    const r = parseEnglishEntry("to give up");
    expect(r).toMatchObject({ word: "give up", particle: "up", pos: "phrasal verb" });
    expect(r.warnings.some((w) => /phrasal/.test(w))).toBe(true);
  });
  it("phrasal verb marked explicitly, no guess warning", () => {
    const r = parseEnglishEntry("give up (phrasal)");
    expect(r).toMatchObject({ word: "give up", particle: "up", pos: "phrasal verb" });
    expect(r.warnings).toEqual([]);
  });
  it("phrasal verb with forms", () => {
    expect(parseEnglishEntry("give up, gave, given")).toMatchObject({
      word: "give up",
      verb_forms: "gave, given",
      pos: "phrasal verb",
      particle: "up",
    });
  });
  it("variants from a parenthetical", () => {
    expect(parseEnglishEntry("colour (US color)")).toMatchObject({ word: "colour", variants: ["color"] });
    expect(parseEnglishEntry("color (UK colour)").variants).toEqual(["colour"]);
  });
  it("part of speech", () => {
    expect(parseEnglishEntry("record (n.)")).toMatchObject({ word: "record", pos: "noun" });
    expect(parseEnglishEntry("record (v.)")).toMatchObject({ word: "record", pos: "verb" });
    expect(parseEnglishEntry("quickly (adv.)").pos).toBe("adverb");
  });
  it("parenthetical example", () => {
    const r = parseEnglishEntry("still (she is still asleep)");
    expect(r).toMatchObject({ word: "still", example: "she is still asleep" });
    expect(r.pos).toBeUndefined();
  });
  it("multi-word without verb marker is a phrase", () => {
    const r = parseEnglishEntry("ice cream");
    expect(r).toMatchObject({ word: "ice cream", pos: "phrase" });
    expect(r.warnings.length).toBe(1);
  });
  it("to + single word is a verb", () => {
    expect(parseEnglishEntry("to run")).toMatchObject({ word: "run", pos: "verb" });
  });
  it("related entries after ';'", () => {
    const r = parseEnglishEntry("still (she is still asleep); to stand still");
    expect(r.word).toBe("still");
    expect(r.related).toHaveLength(1);
    expect(r.related[0]).toMatchObject({ word: "stand still", pos: "verb", related: [], warnings: [] });
  });
  it("plain word has no extras", () => {
    expect(parseEnglishEntry("apple")).toEqual({ word: "apple", related: [], warnings: [] });
  });
});

describe("French gloss", () => {
  it("normalises articles, pronouns, case and punctuation", () => {
    expect(normalizeMeaningFr("Le chat")).toBe("chat");
    expect(normalizeMeaningFr("l’eau")).toBe("eau");
    expect(normalizeMeaningFr("de la farine")).toBe("farine");
    expect(normalizeMeaningFr("s'asseoir")).toBe("asseoir");
    expect(normalizeMeaningFr("Se souvenir.")).toBe("souvenir");
    expect(normalizeMeaningFr("une maison")).toBe("maison");
  });
  it("foldFr removes accents", () => {
    expect(foldFr("écrire")).toBe("ecrire");
    expect(foldFr("Garçon")).toBe("garcon");
    expect(foldFr("cœur")).toBe("coeur");
    expect(foldFr("æther")).toBe("aether");
  });
  it("splits alternatives and strips parentheticals", () => {
    expect(meaningPartsFr("abandonner, renoncer")).toEqual(["abandonner", "renoncer", "abandonner, renoncer"]);
    expect(meaningPartsFr("écrire (un texte)")).toEqual(["écrire"]);
    expect(meaningPartsFr("voiture/auto")).toContain("auto");
  });
});

describe("acceptedAnswersEn", () => {
  it("en face: word, variants, 'to' for verbs", () => {
    expect(acceptedAnswersEn(go, "en")).toEqual(["go", "to go"]);
    expect(acceptedAnswersEn(colour, "en")).toEqual(["colour", "color"]);
    expect(acceptedAnswersEn(giveUp, "en")).toEqual(["give up", "to give up"]);
  });
  it("meaning face: French parts and alt meanings", () => {
    expect(acceptedAnswersEn(giveUp, "meaning")).toContain("renoncer");
    expect(acceptedAnswersEn({ ...colour, extra: { alt_meanings: ["teinte; nuance"] } }, "meaning")).toEqual([
      "couleur",
      "teinte",
      "nuance",
      "teinte; nuance",
    ]);
  });
});

describe("answerPartsEn", () => {
  it("verbs with forms", () => {
    const p = answerPartsEn(go);
    expect(p.map((x) => x.name)).toEqual(["word", "past", "participle"]);
    expect(p[1]!.accept).toEqual(["went"]);
    expect(p[2]!.accept).toEqual(["gone"]);
  });
  it("was/were accepts either and the combined form", () => {
    expect(answerPartsEn(be)[1]!.accept).toEqual(["was", "were", "was/were"]);
  });
  it("non-verbs and verbs without forms have no parts", () => {
    expect(answerPartsEn(colour)).toEqual([]);
    expect(answerPartsEn(write)).toEqual([]);
  });
});

describe("checkAnswerEn: en face", () => {
  const acc = acceptedAnswersEn(go, "en");
  it("exact, case and 'to'", () => {
    expect(checkAnswerEn("en", "Go", acc, strict)).toEqual({ correct: true, close: false, warnings: [] });
    expect(checkAnswerEn("en", "to go", ["go"], strict).correct).toBe(true);
  });
  it("wrong and empty", () => {
    expect(checkAnswerEn("en", "come", acc, lenient)).toEqual({ correct: false, close: false, warnings: [] });
    expect(checkAnswerEn("en", "  ", acc, lenient).correct).toBe(false);
  });
  it("UK/US spelling accepted with a warning", () => {
    const a = acceptedAnswersEn(colour, "en");
    expect(checkAnswerEn("en", "color", a, strict)).toEqual({
      correct: true,
      close: false,
      warnings: ["US spelling accepted"],
    });
    expect(checkAnswerEn("en", "colour", a, strict).warnings).toEqual([]);
    expect(checkAnswerEn("en", "colour", ["color", "colour"], strict).warnings).toEqual(["UK spelling accepted"]);
  });
  it("phrasal verb with the object in the middle", () => {
    const a = acceptedAnswersEn(giveUp, "en");
    expect(checkAnswerEn("en", "give it up", a, strict)).toEqual({ correct: true, close: false, warnings: [] });
    expect(checkAnswerEn("en", "give the idea up", a, strict).correct).toBe(true);
    expect(checkAnswerEn("en", "give it up now please", a, strict).correct).toBe(false);
    expect(checkAnswerEn("en", "give in", a, lenient).correct).toBe(false);
    expect(checkAnswerEn("en", "give it in", a, lenient).correct).toBe(false);
  });
  it("lenient accepts a typo with a warning; strict says close", () => {
    expect(checkAnswerEn("en", "begining", ["beginning"], lenient)).toEqual({
      correct: true,
      close: false,
      warnings: ["spelling: beginning"],
    });
    expect(checkAnswerEn("en", "begining", ["beginning"], strict)).toEqual({
      correct: false,
      close: true,
      warnings: [],
    });
    expect(checkAnswerEn("en", "recieve", ["receive"], lenient).correct).toBe(false); // 2 edits on a short word
    expect(checkAnswerEn("en", "acommodation", ["accommodation"], lenient).correct).toBe(true);
  });
  it("short words are never near misses", () => {
    expect(checkAnswerEn("en", "do", ["go"], lenient).correct).toBe(false);
  });
});

describe("checkAnswerEn: verb parts", () => {
  const parts = answerPartsEn(go);
  const acc = acceptedAnswersEn(go, "en");
  const ask = (a: string, o: { spelling: "strict" | "lenient" } = lenient) =>
    checkAnswerEn("en", a, acc, { ...o, parts });
  it("all right, in several notations", () => {
    for (const a of ["go, went, gone", "go went gone", "go - went - gone", "to go, went, gone", "Go; Went; Gone"]) {
      expect(ask(a), a).toMatchObject({
        correct: true,
        close: false,
        parts: { word: true, past: true, participle: true },
      });
    }
  });
  it("wrong participle is close", () => {
    expect(ask("go, went, goed")).toEqual({
      correct: false,
      close: true,
      warnings: [],
      parts: { word: true, past: true, participle: false },
    });
    expect(ask("go, went, done").parts).toEqual({ word: true, past: true, participle: false });
  });
  it("only the base given is close", () => {
    expect(ask("go")).toMatchObject({
      correct: false,
      close: true,
      parts: { word: true, past: false, participle: false },
    });
  });
  it("wrong base is not close", () => {
    expect(ask("come, went, gone")).toMatchObject({ correct: false, close: false, parts: { word: false } });
  });
  it("was/were", () => {
    const bp = answerPartsEn(be);
    const bacc = acceptedAnswersEn(be, "en");
    for (const a of ["be, was, been", "be, were, been", "be, was/were, been", "be was been"]) {
      expect(checkAnswerEn("en", a, bacc, { ...lenient, parts: bp }).correct, a).toBe(true);
    }
  });
  it("phrasal verb parts with the base spaced", () => {
    const pp = answerPartsEn(giveUp);
    const a = acceptedAnswersEn(giveUp, "en");
    expect(checkAnswerEn("en", "give up gave given", a, { ...lenient, parts: pp }).correct).toBe(true);
    expect(checkAnswerEn("en", "give up, gave, gived", a, { ...lenient, parts: pp }).close).toBe(true);
  });
  it("typo in the base: lenient ok, strict close", () => {
    const w = answerPartsEn({ word: "begin", verb_forms: "began, begun", meaning: "commencer" });
    const wa = ["begin", "to begin"];
    expect(checkAnswerEn("en", "begn, began, begun", wa, { ...lenient, parts: w })).toMatchObject({
      correct: true,
      warnings: ["spelling: begin"],
    });
    expect(checkAnswerEn("en", "begn, began, begun", wa, { ...strict, parts: w })).toMatchObject({
      correct: false,
      close: true,
    });
  });
});

describe("checkAnswerEn: meaning face (French)", () => {
  const acc = acceptedAnswersEn(write, "meaning");
  it("exact, articles and case", () => {
    expect(checkAnswerEn("meaning", "écrire", acc, strict)).toEqual({ correct: true, close: false, warnings: [] });
    expect(checkAnswerEn("meaning", "Écrire", acc, strict).correct).toBe(true);
    expect(checkAnswerEn("meaning", "le chat", ["chat"], strict).correct).toBe(true);
    expect(checkAnswerEn("meaning", "s'asseoir", ["asseoir"], strict).correct).toBe(true);
    expect(checkAnswerEn("meaning", "asseoir", ["s'asseoir"], strict).correct).toBe(true);
  });
  it("missing accents are right with a warning, even under strict", () => {
    expect(checkAnswerEn("meaning", "ecrire", acc, strict)).toEqual({
      correct: true,
      close: false,
      warnings: ["accents: écrire"],
    });
  });
  it("lenient typo vs strict close", () => {
    expect(checkAnswerEn("meaning", "ecrir", acc, lenient)).toMatchObject({
      correct: true,
      warnings: ["spelling: écrire"],
    });
    expect(checkAnswerEn("meaning", "ecrir", acc, strict)).toMatchObject({ correct: false, close: true });
  });
  it("wrong", () => {
    expect(checkAnswerEn("meaning", "lire", acc, lenient)).toEqual({ correct: false, close: false, warnings: [] });
  });
});

describe("ENGLISH_RULES", () => {
  it("is a short paragraph about the main rules", () => {
    expect(ENGLISH_RULES.length).toBeGreaterThan(200);
    expect(ENGLISH_RULES).toMatch(/phrasal/i);
    expect(ENGLISH_RULES).toMatch(/past participle/i);
  });
});
