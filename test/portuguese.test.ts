import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { StoreDe } from "../src/db/store-de";
import { StorePt } from "../src/db/store-pt";
import {
  acceptedAnswersPt,
  answerPartsPt,
  checkAnswerPt,
  formKeyPt,
  matchKeyPt,
  parsePortugueseEntry,
  phoneticPt,
  type PtNote,
} from "../src/lang/pt";
import { INSTRUCTIONS_PT } from "../src/mcp-pt";

const HOUR = 3_600_000;
let now = Date.parse("2026-12-02T09:00:00Z");
const clock = () => now;

let pt: StorePt;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-12-02T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  pt = new StorePt(env.DB, userId, clock);
});

const pao: PtNote = { lemma: "pão", article: "o", plural: "os pães", pos: "noun", meaning: "pain" };
const strict = { spelling: "strict" } as const;

describe("Portuguese language rules", () => {
  it("keys: accents and case out of match and identity keys; the article keeps pairs apart", () => {
    expect(matchKeyPt("A Mão")).toBe("mao");
    expect(matchKeyPt("você")).toBe("voce");
    expect(formKeyPt("o", "avô")).not.toBe(formKeyPt("a", "avó"));
    expect(formKeyPt("o", "Pão")).toBe(formKeyPt("o", "pao"));
    expect(formKeyPt("o", "capital")).not.toBe(formKeyPt("a", "capital"));
    expect(phoneticPt("cassa")).toBe(phoneticPt("caça"));
    expect(phoneticPt("chave")).toBe(phoneticPt("xave"));
    expect(phoneticPt("gato")).not.toBe(phoneticPt("pato"));
  });

  it("parses teacher entries", () => {
    expect(parsePortugueseEntry("o pão, os pães")).toMatchObject({
      lemma: "pão",
      article: "o",
      plural: "os pães",
      pos: "noun",
    });
    expect(parsePortugueseEntry("a flor, -es")).toMatchObject({ lemma: "flor", article: "a", plural: "as flores" });
    expect(parsePortugueseEntry("uma mesa")).toMatchObject({ lemma: "mesa", article: "a", pos: "noun" });
    expect(parsePortugueseEntry("a mão (as mãos)")).toMatchObject({ lemma: "mão", plural: "as mãos" });
    expect(parsePortugueseEntry("os óculos")).toMatchObject({ lemma: "óculos", article: "os" });
    expect(parsePortugueseEntry("fazer (fiz, feito)")).toMatchObject({
      lemma: "fazer",
      pos: "verb",
      verb_forms: "fiz, feito",
    });
    expect(parsePortugueseEntry("tudo bem")).toMatchObject({ lemma: "tudo bem", pos: "phrase" });
    expect(parsePortugueseEntry("Tudo bem?")).toMatchObject({ pos: "phrase" });
    // Review fixes: phrases starting with o/a, invariable plurals, ir, glosses in parentheses, -ês plurals.
    for (const p of ["a partir de", "a gente", "o que", "a pé", "a gente se vê"])
      expect(parsePortugueseEntry(p), p).toMatchObject({ lemma: p, pos: "phrase" });
    expect(parsePortugueseEntry("a máquina de lavar")).toMatchObject({ lemma: "máquina de lavar", article: "a" });
    expect(parsePortugueseEntry("o guarda-chuva, -s")).toMatchObject({
      lemma: "guarda-chuva",
      plural: "os guarda-chuvas",
    });
    expect(parsePortugueseEntry("o ônibus, -")).toMatchObject({ plural: "os ônibus" });
    expect(parsePortugueseEntry("o lápis, inv.")).toMatchObject({ plural: "os lápis" });
    expect(parsePortugueseEntry("o vírus (inv.)")).toMatchObject({ plural: "os vírus" });
    expect(parsePortugueseEntry("o mês, -es")).toMatchObject({ plural: "os meses" });
    expect(parsePortugueseEntry("o país, -es")).toMatchObject({ plural: "os países" });
    expect(parsePortugueseEntry("a luz, -es")).toMatchObject({ plural: "as luzes" });
    expect(parsePortugueseEntry("ir (fui, ido)")).toMatchObject({ lemma: "ir", pos: "verb", verb_forms: "fui, ido" });
    expect(parsePortugueseEntry("mar (mer)")).not.toHaveProperty("pos");
    expect(parsePortugueseEntry("mar (mer)")).not.toHaveProperty("verb_forms");
  });

  it("accepts and checks answers: accents not graded, article and plural as parts", () => {
    expect(acceptedAnswersPt(pao, "pt")).toEqual(["pão", "o pão", "um pão"]);
    expect(acceptedAnswersPt({ ...pao, meaning: "pain, baguette (long)" }, "meaning")).toEqual(
      expect.arrayContaining(["pain", "baguette"]),
    );
    const parts = answerPartsPt(pao);
    expect(parts.map((p) => p.name)).toEqual(["article", "word", "plural"]);
    expect(checkAnswerPt("pt", "o pão, os pães", [], { ...strict, parts })).toMatchObject({ correct: true });
    expect(checkAnswerPt("pt", "o pao os paes", [], { ...strict, parts })).toMatchObject({
      correct: true,
      warnings: ["accents: pão", "accents: pães"],
    });
    expect(checkAnswerPt("pt", "a pão, os pães", [], { ...strict, parts })).toMatchObject({
      correct: false,
      close: true,
      parts: { article: false, word: true, plural: true },
    });
    expect(checkAnswerPt("pt", "o pão, os pãos", [], { ...strict, parts })).toMatchObject({
      close: true,
      parts: { plural: false },
    });
    expect(checkAnswerPt("pt", "o queijo", [], { ...strict, parts })).toMatchObject({ correct: false, close: false });
    // No plural on the note: only article and word.
    expect(answerPartsPt({ lemma: "gato", article: "o", meaning: "chat" }).map((p) => p.name)).toEqual([
      "article",
      "word",
    ]);
    // Simple mode (pt>meaning would be French; this is a non-noun pt answer).
    expect(checkAnswerPt("pt", "voce", ["você"], strict)).toMatchObject({ correct: true, warnings: ["accents: você"] });
    expect(checkAnswerPt("meaning", "Le pain", ["pain"], strict)).toMatchObject({ correct: true });
  });

  it("instructions say French meanings and Portuguese, nothing German", () => {
    expect(INSTRUCTIONS_PT).toMatch(/Brazilian Portuguese/);
    expect(INSTRUCTIONS_PT).toMatch(/French/);
    for (const bad of [/German/, /\bder\b/, /Kölner/, /umlaut/i, /separable/]) expect(INSTRUCTIONS_PT).not.toMatch(bad);
  });
});

describe("Portuguese store", () => {
  it("adds words from raw entries; o capital and a capital coexist; tables are separate from German", async () => {
    const out = await pt.addWords("Português", [
      { lemma: "o pão, os pães", meaning: "pain" },
      { lemma: "capital", article: "o", meaning: "capital (argent)" },
      { lemma: "capital", article: "a", meaning: "capitale" },
      { lemma: "gata", article: "feminino", plural: "gatas", meaning: "chatte" },
    ]);
    expect(out.map((o) => o.status)).toEqual(["created", "created", "created", "created"]);
    expect(out[0]).toMatchObject({ lemma: "pão", article: "o", cards: ["pt>meaning", "meaning>pt"] });
    expect(await pt.getNote(out[3]!.note_id!)).toMatchObject({ article: "a", plural: "as gatas", pos: "noun" });
    const again = await pt.addWords("Português", [{ entry: "o pao", meaning: "pain" }]);
    expect(again[0]!.status).toBe("exists");
    expect((await new StoreDe(env.DB, userId, clock).listDecks()).length).toBe(0);
    const l = await pt.lookup({
      words: [{ lemma: "capital" }, { lemma: "a capital" }, { lemma: "pao" }, { lemma: "pau" }, { lemma: "queijo" }],
    });
    expect(l.words.map((w) => w.status)).toEqual(["ambiguous", "found", "found", "found", "not_found"]);
    expect(l.words[3]).toMatchObject({ fuzzy: true, lemma: "pão" });
  });

  it("non-nouns keep accents in their identity; explicit pos/article: null keep phrases whole", async () => {
    const out = await pt.addWords("Português", [
      { lemma: "está", pos: "verb", meaning: "est (estar)" },
      { lemma: "esta", pos: "determiner", meaning: "cette" },
      { lemma: "a partir de", meaning: "à partir de" },
      { lemma: "a pé", pos: "phrase", meaning: "à pied" },
      { lemma: "a toa", article: null, meaning: "au hasard" },
    ]);
    expect(out.map((o) => o.status)).toEqual(["created", "created", "created", "created", "created"]);
    expect(out.slice(2).map((o) => [o.lemma, o.article ?? null])).toEqual([
      ["a partir de", null],
      ["a pé", null],
      ["a toa", null],
    ]);
    // Typed with accents: only the same word; the plain form still matches its own note.
    const again = await pt.addWords("Português", [
      { lemma: "está", meaning: "est" },
      { lemma: "esta", pos: "determiner", meaning: "cette" },
    ]);
    expect(again.map((o) => o.status)).toEqual(["exists", "exists"]);
    // A plural set without its article is shown with it.
    const [gato] = await pt.addWords("Português", [{ lemma: "gata", article: "a", meaning: "chatte" }]);
    await pt.updateNote(gato!.note_id!, { plural: "gatas" });
    const due = await pt.getDue({ deck: "Português", include_not_due: true, limit: 50 });
    const item = due.items.find((i) => (i.faces as { pt?: string }).pt === "a gata")!;
    expect(item.after_answer).toMatchObject({ full: "a gata, as gatas" });
  });

  it("get_due shows 'o pão' with parts on meaning>pt; session_end matches by content", async () => {
    await pt.addWords("Português", [{ entry: "o pão, os pães", meaning: "pain", trap: "pão, pas pau" }]);
    const due = await pt.getDue({ deck: "Português", all_prompts: true });
    const item = due.items[0]!;
    expect(item.faces).toEqual({ pt: "o pão", meaning: "pain" });
    expect(item.after_answer).toMatchObject({ full: "o pão, os pães", trap: "pão, pas pau" });
    const prompts = item.prompts as { show: string; ask: { face: string; parts?: { name: string }[] }[] }[];
    const prod = prompts.find((p) => p.show === "meaning")!;
    expect(prod.ask[0]!.parts!.map((p) => p.name)).toEqual(["article", "word", "plural"]);

    const s = await pt.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const end = await pt.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "pao", direction: "meaning>pt", rating: "hard", parts: { article: false } },
        { lemma: "obrigado", meaning: "merci", direction: "pt>meaning", rating: "good" },
      ],
      lesson_note: "Primeira aula",
    });
    expect(end.summary).toMatchObject({ reviews_applied: 2, notes_created: 1 });
    expect(end.reviews[0]).toMatchObject({ lemma: "pão", parts: { article: false } });
    const sessions = await env.DB.prepare(`SELECT language FROM study_sessions WHERE user_id = ?`)
      .bind(userId)
      .all<{ language: string }>();
    expect(sessions.results.map((r) => r.language)).toEqual(["pt"]);
  });
});
