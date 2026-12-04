import { describe, expect, it } from "vitest";
import {
  GERMAN_RULES,
  acceptedAnswersDe,
  answerPartsDe,
  checkAnswerDe,
  foldDe,
  formKeyDe,
  koelnerPhonetik,
  matchKeyDe,
  parseGermanEntry,
  umlautLast,
  type DeNote,
} from "../src/lang/de";

const schluessel: DeNote = { lemma: "Schlüssel", article: "der", plural: "die Schlüssel", pos: "noun", meaning: "key" };
const milch: DeNote = { lemma: "Milch", article: "die", meaning: "milk" };
const kuehlschrank: DeNote = {
  lemma: "Kühlschrank",
  article: "der",
  plural: "die Kühlschränke",
  meaning: "fridge, refrigerator (kitchen)",
  extra: { alt_meanings: ["cooler; icebox"] },
};
const lenient = { spelling: "lenient" } as const;
const strict = { spelling: "strict" } as const;

describe("fold", () => {
  it("folds case, spacing, umlauts and ß", () => {
    expect(foldDe("  Schlüssel ")).toBe("schluessel");
    expect(foldDe("Straße")).toBe("strasse");
    expect(foldDe("STRAẞE")).toBe("strasse");
    expect(foldDe("Ärger  Öl")).toBe("aerger oel");
    expect(foldDe("ü")).toBe("ue");
  });
  it("match and form keys", () => {
    expect(matchKeyDe("Der Schlüssel")).toBe("schluessel");
    expect(matchKeyDe("Schlüssel")).toBe("schluessel");
    expect(formKeyDe("der", "See")).not.toBe(formKeyDe("die", "See"));
    expect(formKeyDe(null, "essen")).not.toBe(formKeyDe("das", "Essen"));
    expect(formKeyDe(undefined, "Schlüssel")).toBe("||schluessel");
    expect(formKeyDe(null, "sein", "verb")).toBe("|verb|sein");
    expect(formKeyDe(null, "sein", "verb")).not.toBe(formKeyDe(null, "sein", "possessive"));
    expect(formKeyDe("der", "Morgen", "noun")).toBe("der|morgen");
  });
});

describe("koelnerPhonetik", () => {
  it.each([
    ["Müller-Lüdenscheidt", "65752682"],
    ["Breschnew", "17863"],
    ["Wikipedia", "3412"],
    ["Meier", "67"],
    ["Mayer", "67"],
    ["Maier", "67"],
    ["Schmidt", "862"],
    ["Xaver", "4837"],
    ["Christian", "47826"],
    ["", ""],
  ])("%s → %s", (s, code) => expect(koelnerPhonetik(s)).toBe(code));
  it("separates different words", () => {
    expect(koelnerPhonetik("Tisch")).not.toBe(koelnerPhonetik("Fisch"));
    expect(koelnerPhonetik("Schluessel")).toBe(koelnerPhonetik("Schlüssel"));
  });
});

describe("parseGermanEntry", () => {
  it("noun with full plural", () => {
    const r = parseGermanEntry("der Kuchen, die Kuchen");
    expect(r).toMatchObject({ lemma: "Kuchen", article: "der", plural: "die Kuchen", pos: "noun" });
    expect(r.related).toEqual([]);
    expect(parseGermanEntry("das Schloss, die Schlösser")).toMatchObject({
      lemma: "Schloss",
      article: "das",
      plural: "die Schlösser",
    });
    expect(parseGermanEntry("die Freundin, die Freundinnen")).toMatchObject({
      article: "die",
      plural: "die Freundinnen",
    });
  });
  it("noun without plural", () => {
    const r = parseGermanEntry("die Milch");
    expect(r).toMatchObject({ lemma: "Milch", article: "die", pos: "noun" });
    expect(r.plural).toBeUndefined();
  });
  it("dash plural: unchanged for -el/-er/-en, none otherwise", () => {
    for (const d of ["-", "–", "—"]) {
      const r = parseGermanEntry(`der Schlüssel, ${d}`);
      expect(r.plural).toBe("die Schlüssel");
      expect(r.warnings.length).toBeGreaterThan(0);
    }
    expect(parseGermanEntry("die Milch, –").plural).toBe("–");
    expect(parseGermanEntry("die Milch, kein Plural").plural).toBe("–");
  });
  it("shorthand plurals", () => {
    expect(parseGermanEntry("der Tisch, -e").plural).toBe("die Tische");
    expect(parseGermanEntry("das Buch, ¨-er").plural).toBe("die Bücher");
    expect(parseGermanEntry("der Baum, ¨-e").plural).toBe("die Bäume");
    expect(parseGermanEntry("die Mutter, ¨-").plural).toBe("die Mütter");
    expect(parseGermanEntry("die Freundin, -nen").plural).toBe("die Freundinnen");
    expect(parseGermanEntry("das Haus, ¨-er").plural).toBe("die Häuser");
    expect(parseGermanEntry("der Bus, -se").plural).toBe("die Busse");
    expect(parseGermanEntry("das Auto, -s").plural).toBe("die Autos");
    expect(parseGermanEntry("die Tasche, -n").plural).toBe("die Taschen");
    expect(parseGermanEntry("der Apfel, ¨").plural).toBe("die Äpfel");
  });
  it("umlaut helper and uncertainty warning", () => {
    expect(umlautLast("Buch")).toEqual({ word: "Büch", candidates: 1 });
    expect(umlautLast("Haus")?.word).toBe("Häus");
    expect(umlautLast("Frei")).toBeNull();
    const r = parseGermanEntry("das Hochhaus, ¨-er");
    expect(r.plural).toBe("die Hochhäuser");
    expect(r.warnings.some((w) => /umlaut position guessed/.test(w))).toBe(true);
    expect(parseGermanEntry("der Tisch, ¨-e").warnings.some((w) => /guessed/.test(w))).toBe(false);
  });
  it("verbs", () => {
    expect(parseGermanEntry("lesen, gelesen")).toMatchObject({ lemma: "lesen", pos: "verb", verb_forms: "gelesen" });
    expect(parseGermanEntry("backen, er backt, hat gebacken")).toMatchObject({
      lemma: "backen",
      verb_forms: "er backt, hat gebacken",
    });
  });
  it("separable verbs", () => {
    expect(parseGermanEntry("auf|stehen")).toMatchObject({ lemma: "aufstehen", separable: "auf|stehen", pos: "verb" });
    const r = parseGermanEntry("aufstehen (sep.)");
    expect(r).toMatchObject({ lemma: "aufstehen", separable: "auf|stehen", pos: "verb" });
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(parseGermanEntry("auf|stehen (er steht auf, ist aufgestanden)")).toMatchObject({
      lemma: "aufstehen",
      verb_forms: "er steht auf, ist aufgestanden",
    });
  });
  it("parenthetical usage notes", () => {
    expect(parseGermanEntry("noch (sie schläft noch)")).toMatchObject({ lemma: "noch", example: "sie schläft noch" });
    expect(parseGermanEntry("das Schloss (castle)")).toMatchObject({
      lemma: "Schloss",
      article: "das",
      extra_meaning_hint: "castle",
    });
  });
  it("phrases", () => {
    expect(parseGermanEntry("aus dem Haus gehen")).toMatchObject({ lemma: "aus dem Haus gehen", pos: "phrase" });
    expect(parseGermanEntry("zu Hause")).toMatchObject({ lemma: "zu Hause", pos: "phrase" });
    expect(parseGermanEntry("das ist gut")).toMatchObject({ lemma: "das ist gut", pos: "phrase" });
    expect(parseGermanEntry("das ist gut").article).toBeUndefined();
  });
  it("';' gives related entries", () => {
    const r = parseGermanEntry("die Arbeit; zur Arbeit gehen");
    expect(r).toMatchObject({ lemma: "Arbeit", article: "die", pos: "noun" });
    expect(r.related).toHaveLength(1);
    expect(r.related[0]).toMatchObject({ lemma: "zur Arbeit gehen", pos: "phrase", related: [] });
  });
  it("warns on guesses", () => {
    expect(parseGermanEntry("Tisch").warnings.length).toBe(1);
    expect(parseGermanEntry("der Tisch, Tische").plural).toBe("die Tische");
    expect(parseGermanEntry("der Tisch, Tische").warnings.length).toBeGreaterThan(0);
    expect(parseGermanEntry("gut, besser, am besten").warnings.length).toBeGreaterThan(0);
  });
  it("empty", () => {
    expect(parseGermanEntry("  ").warnings).toContain("empty entry");
  });
});

describe("acceptedAnswersDe", () => {
  it("de face: lemma and article+lemma, separable forms", () => {
    expect(acceptedAnswersDe(schluessel, "de")).toEqual(["Schlüssel", "der Schlüssel"]);
    expect(acceptedAnswersDe({ lemma: "aufstehen", separable: "auf|stehen", meaning: "to get up" }, "de")).toEqual([
      "aufstehen",
      "auf|stehen",
    ]);
  });
  it("meaning face: split, strip parentheticals, alt meanings", () => {
    const a = acceptedAnswersDe(kuehlschrank, "meaning");
    expect(a).toEqual(expect.arrayContaining(["fridge", "refrigerator (kitchen)", "refrigerator", "cooler", "icebox"]));
    expect(acceptedAnswersDe(schluessel, "meaning")).toEqual(["key"]);
    expect(acceptedAnswersDe(schluessel, "other")).toEqual([]);
  });
});

describe("answerPartsDe", () => {
  it("noun with plural", () => {
    expect(answerPartsDe(schluessel)).toEqual([
      { name: "article", accept: ["der"] },
      { name: "word", accept: ["Schlüssel"] },
      { name: "plural", accept: ["die Schlüssel", "Schlüssel"] },
    ]);
  });
  it("plural omitted when not stored", () => {
    expect(answerPartsDe(milch).map((p) => p.name)).toEqual(["article", "word"]);
  });
  it("no plural", () => {
    const p = answerPartsDe({ ...milch, plural: "–" }).find((x) => x.name === "plural")!;
    expect(p.accept).toEqual(["kein Plural", "-", "–", "keine Mehrzahl"]);
  });
  it("non-nouns have no parts", () => {
    expect(answerPartsDe({ lemma: "lesen", meaning: "to read" })).toEqual([]);
  });
});

describe("checkAnswerDe: simple words", () => {
  const acc = ["Schlüssel", "der Schlüssel"];
  it("exact, case, folding with one-line warnings", () => {
    expect(checkAnswerDe("de", "Schlüssel", acc, lenient)).toEqual({ correct: true, close: false, warnings: [] });
    expect(checkAnswerDe("de", "schlüssel", acc, strict).correct).toBe(true);
    expect(checkAnswerDe("de", "SCHLÜSSEL", acc, strict).warnings).toEqual([]);
    expect(checkAnswerDe("de", "Schluessel", acc, strict)).toEqual({
      correct: true,
      close: false,
      warnings: ["ue for ü accepted"],
    });
    expect(checkAnswerDe("de", "Strasse", ["Straße"], strict).warnings).toEqual(["ss for ß accepted"]);
    expect(checkAnswerDe("de", "Aepfel", ["Äpfel"], strict).warnings).toEqual(["ae for ä accepted"]);
    expect(checkAnswerDe("de", "Boese", ["Böse"], strict).warnings).toEqual(["oe for ö accepted"]);
  });
  it("articles are ignored without parts", () => {
    expect(checkAnswerDe("de", "der Schlüssel", acc, strict).correct).toBe(true);
    expect(checkAnswerDe("de", "die Schlüssel", acc, strict).correct).toBe(true);
  });
  it("compounds ignore spaces and hyphens", () => {
    expect(checkAnswerDe("de", "Kühl-Schrank", ["Kühlschrank"], strict).correct).toBe(true);
    expect(checkAnswerDe("de", "kuehl schrank", ["Kühlschrank"], strict)).toMatchObject({
      correct: true,
      warnings: ["ue for ü accepted"],
    });
  });
  it("wrong word", () => {
    expect(checkAnswerDe("de", "Tisch", acc, lenient)).toEqual({ correct: false, close: false, warnings: [] });
    expect(checkAnswerDe("de", "Tisch", ["Fisch"], lenient).correct).toBe(false); // 1 edit but different sound
    expect(checkAnswerDe("de", "", acc, lenient).correct).toBe(false);
    expect(checkAnswerDe("de", "x", [], lenient).correct).toBe(false);
  });
  it("near misses: lenient accepts with the right spelling, strict says close", () => {
    expect(checkAnswerDe("de", "Schlüssl", acc, lenient)).toEqual({
      correct: true,
      close: false,
      warnings: ["spelling: Schlüssel"],
    });
    expect(checkAnswerDe("de", "Schlüssl", acc, strict)).toMatchObject({ correct: false, close: true });
    // length >= 8 allows two edits
    expect(checkAnswerDe("de", "Kuehlschrnk", ["Kühlschrank"], lenient).correct).toBe(true);
    // short word: only one edit
    expect(checkAnswerDe("de", "Meir", ["Meier"], lenient).correct).toBe(true);
    expect(checkAnswerDe("de", "Mr", ["Meier"], lenient).correct).toBe(false);
  });
  it("meaning face goes through English matching", () => {
    expect(checkAnswerDe("meaning", "the key", ["key"], strict).correct).toBe(true);
    expect(checkAnswerDe("meaning", "fridge", acceptedAnswersDe(kuehlschrank, "meaning"), strict).correct).toBe(true);
    expect(checkAnswerDe("meaning", "icebox", acceptedAnswersDe(kuehlschrank, "meaning"), strict).correct).toBe(true);
    expect(checkAnswerDe("meaning", "door", ["key"], strict)).toEqual({ correct: false, close: false, warnings: [] });
  });
});

describe("checkAnswerDe: noun parts", () => {
  const parts = answerPartsDe(schluessel);
  const check = (a: string, o: { spelling: "strict" | "lenient" } = lenient) =>
    checkAnswerDe("de", a, [], { ...o, parts });

  it("all right", () => {
    expect(check("der Schlüssel, die Schlüssel")).toEqual({
      correct: true,
      close: false,
      warnings: [],
      parts: { word: true, article: true, plural: true },
    });
    expect(check("Der Schluessel die Schluessel").correct).toBe(true);
    expect(check("der Schlüssel, die Schlüssel").parts).toEqual({ word: true, article: true, plural: true });
  });
  it("unchanged-plural words: 'der Schlüssel, -' is wrong only if the stored plural isn't unchanged", () => {
    expect(check("der Schlüssel, Schlüssel").correct).toBe(true);
  });
  it("wrong article is a miss (again)", () => {
    const v = check("die Schlüssel, die Schlüssel");
    expect(v).toMatchObject({ correct: false, close: false, parts: { word: true, article: false, plural: true } });
  });
  it("missing article is a miss", () => {
    expect(check("Schlüssel, die Schlüssel")).toMatchObject({
      correct: false,
      close: false,
      parts: { article: false },
    });
  });
  it("wrong plural or missing plural is close", () => {
    expect(check("der Schlüssel, die Schlüsseln")).toMatchObject({
      correct: false,
      close: true,
      parts: { plural: false },
    });
    expect(check("der Schlüssel")).toMatchObject({
      correct: false,
      close: true,
      parts: { word: true, article: true, plural: false },
    });
  });
  it("wrong word is again, even with the right article", () => {
    expect(check("der Tisch, die Tische")).toMatchObject({
      correct: false,
      close: false,
      parts: { word: false, article: true },
    });
  });
  it("near-miss word: lenient correct with warning, strict close", () => {
    const l = check("der Schlüssl, die Schlüssel");
    expect(l).toMatchObject({ correct: true, warnings: ["spelling: Schlüssel"] });
    expect(check("der Schlüssl, die Schlüssel", strict)).toMatchObject({
      correct: false,
      close: true,
      parts: { word: false },
    });
  });
  it("no plural variants", () => {
    const p = answerPartsDe({ ...milch, plural: "–" });
    for (const a of ["kein Plural", "-", "–", "keine Mehrzahl", "Kein plural"]) {
      expect(checkAnswerDe("de", `die Milch, ${a}`, [], { ...lenient, parts: p }).correct, a).toBe(true);
    }
    expect(checkAnswerDe("de", "die Milch", [], { ...lenient, parts: p })).toMatchObject({
      correct: false,
      close: true,
    });
    expect(checkAnswerDe("de", "die Milch, die Milche", [], { ...lenient, parts: p })).toMatchObject({
      correct: false,
      close: true,
    });
  });
  it("no plural part asked: article and word only", () => {
    const p = answerPartsDe(milch);
    expect(checkAnswerDe("de", "die Milch", [], { ...strict, parts: p })).toMatchObject({
      correct: true,
      parts: { word: true, article: true },
    });
    expect(checkAnswerDe("de", "der Milch", [], { ...strict, parts: p })).toMatchObject({
      correct: false,
      close: false,
    });
  });
  it("compound spacing in parts mode", () => {
    const p = answerPartsDe(kuehlschrank);
    expect(checkAnswerDe("de", "der Kühl Schrank, die Kühlschränke", [], { ...strict, parts: p }).correct).toBe(true);
    expect(checkAnswerDe("de", "der Kuehl-Schrank, die Kuehlschraenke", [], { ...strict, parts: p })).toMatchObject({
      correct: true,
      warnings: expect.arrayContaining(["ue for ü accepted", "ae for ä accepted"]),
    });
  });
});

describe("GERMAN_RULES", () => {
  it("is short and covers the key rules", () => {
    expect(GERMAN_RULES.length).toBeLessThan(900);
    expect(GERMAN_RULES).toMatch(/article/);
    expect(GERMAN_RULES).toMatch(/hard/);
    expect(GERMAN_RULES).toMatch(/ae\/oe\/ue\/ss/);
  });
});
