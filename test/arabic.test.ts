import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { StoreAr } from "../src/db/store-ar";
import { StorePt } from "../src/db/store-pt";
import {
  type ArNote,
  acceptedAnswersAr,
  answerPartsAr,
  checkAnswerAr,
  formKeyAr,
  matchKeyAr,
  parseArabicEntry,
  phoneticAr,
  sameShapeAr,
  stripHarakat,
  translitKey,
} from "../src/lang/ar";
import { INSTRUCTIONS_AR } from "../src/mcp-ar";

const HOUR = 3_600_000;
let now = Date.parse("2026-12-02T09:00:00Z");
const clock = () => now;

let ar: StoreAr;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-12-02T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  ar = new StoreAr(env.DB, userId, clock);
});

const kitab: ArNote = {
  lemma: "كِتَاب",
  pos: "noun",
  gender: "m",
  plural: "كُتُب",
  translit: "kitāb",
  meaning: "book",
};

describe("Arabic language rules", () => {
  it("folds harakat, tatweel, alef / hamza variants, ة, ى, Persian letters and digits", () => {
    expect(matchKeyAr("كِتَابٌ")).toBe("كتاب");
    expect(matchKeyAr("كـتـاب")).toBe("كتاب");
    expect(matchKeyAr("أَكَلَ")).toBe(matchKeyAr("اكل"));
    expect(matchKeyAr("إِلَى")).toBe(matchKeyAr("الي"));
    expect(matchKeyAr("آمن")).toBe(matchKeyAr("امن"));
    expect(matchKeyAr("مدرسة")).toBe(matchKeyAr("مدرسه"));
    expect(matchKeyAr("کتاب")).toBe("كتاب"); // keheh
    expect(matchKeyAr("علی")).toBe(matchKeyAr("على")); // Persian yeh
    expect(matchKeyAr("ﻻ")).toBe("لا"); // presentation form
    expect(matchKeyAr("٣٤ ۵")).toBe("34 5");
    expect(stripHarakat("مَدْرَسَةٌ")).toBe("مدرسة");
    expect(phoneticAr("صباح")).toBe(phoneticAr("سباه"));
    expect(phoneticAr("kitab")).toBe("");
    expect(translitKey("kitāb")).toBe(translitKey("Kitaab"));
    expect(translitKey("3arabi")).toBe(translitKey("ʿarabī"));
  });

  it("harakat are optional for identity but contradicting ones make another word", () => {
    expect(sameShapeAr("كتاب", "كِتَابٌ")).toBe(true);
    expect(sameShapeAr("كِتَابٌ", "كِتَابُ")).toBe(true); // case endings ignored
    expect(sameShapeAr("عِلْم", "عَلَم")).toBe(false);
    expect(sameShapeAr("عَلَّمَ", "عَلِمَ")).toBe(false);
    expect(sameShapeAr("عَلَّمَ", "علّم")).toBe(true); // partial vowelling
    expect(formKeyAr("كِتَاب", "noun")).not.toBe(formKeyAr("كتب", "noun"));
    expect(formKeyAr("كتب", "verb")).not.toBe(formKeyAr("كتب", "noun"));
  });

  it("parses teacher entries", () => {
    for (const e of ["كِتَاب ج كُتُب", "كِتَاب، ج كُتُب", "كِتَاب (ج كُتُب)", "كِتَاب، كُتُب"])
      expect(parseArabicEntry(e), e).toMatchObject({ lemma: "كِتَاب", plural: "كُتُب", pos: "noun" });
    expect(parseArabicEntry("بَيْت (bayt, m)")).toMatchObject({ lemma: "بَيْت", translit: "bayt", gender: "m" });
    expect(parseArabicEntry("كَتَبَ، يَكْتُبُ (ك ت ب)")).toMatchObject({
      lemma: "كَتَبَ",
      present: "يَكْتُبُ",
      root: "ك ت ب",
      pos: "verb",
    });
    expect(parseArabicEntry("كَتَبَ - يَكْتُبُ")).toMatchObject({ present: "يَكْتُبُ", pos: "verb" });
    expect(parseArabicEntry("درس، يدرس", "noun")).toMatchObject({ plural: "يدرس" });
    expect(parseArabicEntry("مَعَ السَّلَامَة")).toMatchObject({ lemma: "مَعَ السَّلَامَة", pos: "phrase" });
    expect(parseArabicEntry("قلم (root: ق-ل-م)")).toMatchObject({ root: "ق ل م" });
    expect(parseArabicEntry("قلم (؟؟)").warnings).toEqual(['parenthetical "؟؟" ignored']);
  });

  it("accepts and checks answers: harakat, spelling and ال reported, plural / present as parts, transliteration close", () => {
    expect(acceptedAnswersAr(kitab, "ar")).toEqual(["كِتَاب", "كتاب", "kitāb"]);
    expect(acceptedAnswersAr({ ...kitab, meaning: "book (bound)" }, "meaning")).toEqual(
      expect.arrayContaining(["book"]),
    );
    const accept = acceptedAnswersAr(kitab, "ar");
    const parts = answerPartsAr(kitab);
    expect(parts.map((p) => p.name)).toEqual(["word", "plural"]);
    expect(checkAnswerAr("ar", "كتاب، كتب", accept, parts)).toMatchObject({ correct: true, warnings: [] });
    expect(checkAnswerAr("ar", "كتاب ج كتب", accept, parts)).toMatchObject({ correct: true });
    expect(checkAnswerAr("ar", "كَتَاب، كتب", accept, parts)).toMatchObject({
      correct: true,
      warnings: ["harakat: كِتَاب"],
    });
    expect(checkAnswerAr("ar", "الكتاب، كتب", accept, parts)).toMatchObject({
      correct: true,
      warnings: ["without ال: كِتَاب"],
    });
    expect(checkAnswerAr("ar", "كتاب", accept, parts)).toMatchObject({
      correct: false,
      close: true,
      parts: { word: true, plural: false },
    });
    expect(checkAnswerAr("ar", "قلم", accept, parts)).toMatchObject({ correct: false, close: false });
    expect(checkAnswerAr("ar", "kitaab", accept, parts)).toMatchObject({ correct: false, close: true });
    expect(checkAnswerAr("ar", "qalam", accept, parts)).toMatchObject({ correct: false, close: false });
    // Verbs: the present is a part.
    const kataba: ArNote = { lemma: "كَتَبَ", present: "يَكْتُبُ", pos: "verb", meaning: "to write" };
    const vp = answerPartsAr(kataba);
    expect(vp.map((p) => p.name)).toEqual(["word", "present"]);
    expect(checkAnswerAr("ar", "كتب، يكتب", acceptedAnswersAr(kataba, "ar"), vp)).toMatchObject({ correct: true });
    // No parts: single word, spelling slips reported.
    expect(checkAnswerAr("ar", "مدرسه", ["مَدْرَسَة"])).toMatchObject({
      correct: true,
      warnings: ["spelling: مَدْرَسَة"],
    });
    expect(checkAnswerAr("ar", "مدرصة", ["مَدْرَسَة"])).toMatchObject({ correct: false, close: true });
    expect(checkAnswerAr("meaning", "a book", ["book"])).toMatchObject({ correct: true });
    expect(checkAnswerAr("meaning", "to write", ["write"])).toMatchObject({ correct: true });
  });

  it("instructions say English meanings and Arabic, nothing Portuguese or German", () => {
    expect(INSTRUCTIONS_AR).toMatch(/Modern Standard Arabic/);
    expect(INSTRUCTIONS_AR).toMatch(/English/);
    for (const bad of [/French/, /Portug/, /German/, /\bder\b/, /article \(o/])
      expect(INSTRUCTIONS_AR).not.toMatch(bad);
  });
});

describe("Arabic store", () => {
  it("adds words from raw entries; harakat optional for identity; tables are separate", async () => {
    const out = await ar.addWords("العربية", [
      { lemma: "كِتَاب ج كُتُب", meaning: "book", translit: "kitāb", gender: "m" },
      { entry: "كَتَبَ، يَكْتُبُ (ك ت ب)", meaning: "to write" },
      { lemma: "عِلْم", pos: "noun", meaning: "knowledge" },
      { lemma: "عَلَم", pos: "noun", meaning: "flag" },
      { lemma: "مَدْرَسَة", gender: "مؤنث", meaning: "school" },
    ]);
    expect(out.map((o) => o.status)).toEqual(["created", "created", "created", "created", "created"]);
    expect(out[0]).toMatchObject({ lemma: "كِتَاب", pos: "noun", cards: ["ar>meaning", "meaning>ar"] });
    expect(await ar.getNote(out[1]!.note_id!)).toMatchObject({
      lemma: "كَتَبَ",
      pos: "verb",
      present: "يَكْتُبُ",
      root: "ك ت ب",
    });
    expect(await ar.getNote(out[4]!.note_id!)).toMatchObject({ gender: "f", pos: "noun" });
    // Without harakat, with pos, with an alef / ة variant: the same notes.
    const again = await ar.addWords("العربية", [
      { lemma: "كتاب", pos: "noun", meaning: "book" },
      { lemma: "كتاب", meaning: "book" },
      { lemma: "مدرسه", pos: "noun", meaning: "school" },
      { lemma: "عَلَم", pos: "noun", meaning: "flag" },
    ]);
    expect(again.map((o) => o.status)).toEqual(["exists", "exists", "exists", "exists"]);
    // Bare علم matches both: ambiguous unless the meaning narrows (lookup).
    expect((await ar.addWords("العربية", [{ lemma: "علم", meaning: "science" }]))[0]!.status).toBe("ambiguous");
    expect((await new StorePt(env.DB, userId, clock).listDecks()).length).toBe(0);
    const l = await ar.lookup({
      words: [
        { lemma: "الكتاب" },
        { lemma: "كتب", pos: "verb" },
        { lemma: "علم" },
        { lemma: "علم", meaning: "flag" },
        { lemma: "مدرصة" },
        { lemma: "قلم" },
      ],
    });
    expect(l.words.map((w) => w.status)).toEqual(["found", "found", "ambiguous", "found", "found", "not_found"]);
    expect(l.words[3]).toMatchObject({ lemma: "عَلَم" });
    expect(l.words[4]).toMatchObject({ fuzzy: true, lemma: "مَدْرَسَة" });
    // Search finds the vowelled word from a bare query (through the folded column).
    expect((await ar.searchNotes({ query: "مدرسه" })).map((n) => (n as { lemma?: string }).lemma)).toEqual([
      "مَدْرَسَة",
    ]);
  });

  it("get_due shows the word with parts on meaning>ar; session_end matches by content", async () => {
    await ar.addWords("العربية", [{ entry: "كِتَاب ج كُتُب (kitāb)", meaning: "book", trap: "كُتُب is the plural" }]);
    const due = await ar.getDue({ deck: "العربية", all_prompts: true });
    const item = due.items[0]!;
    expect(item.faces).toEqual({ ar: "كِتَاب", meaning: "book" });
    expect(item.after_answer).toMatchObject({ full: "كِتَاب ج كُتُب", translit: "kitāb", trap: "كُتُب is the plural" });
    const prompts = item.prompts as { show: string; ask: { face: string; parts?: { name: string }[] }[] }[];
    const prod = prompts.find((p) => p.show === "meaning")!;
    expect(prod.ask[0]!.parts!.map((p) => p.name)).toEqual(["word", "plural"]);

    const s = await ar.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const end = await ar.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "كتاب", direction: "meaning>ar", rating: "hard", parts: { plural: false } },
        { lemma: "شُكْرًا", pos: "phrase", meaning: "thank you", direction: "ar>meaning", rating: "good" },
      ],
      lesson_note: "First lesson",
    });
    expect(end.summary).toMatchObject({ reviews_applied: 2, notes_created: 1 });
    expect(end.reviews[0]).toMatchObject({ lemma: "كِتَاب", parts: { plural: false } });
    const sessions = await env.DB.prepare(`SELECT language FROM study_sessions WHERE user_id = ?`)
      .bind(userId)
      .all<{ language: string }>();
    expect(sessions.results.map((r) => r.language)).toEqual(["ar"]);
  });

  it("update_note re-keys and normalises gender / root", async () => {
    const [n] = await ar.addWords("العربية", [{ lemma: "قلم", meaning: "pen" }]);
    await ar.updateNote(n!.note_id!, { lemma: "قَلَم", pos: "n.", gender: "masc", root: "ق-ل-م" });
    expect(await ar.getNote(n!.note_id!)).toMatchObject({
      lemma: "قَلَم",
      pos: "noun",
      gender: "m",
      root: "ق ل م",
    });
    const l = await ar.lookup({ words: [{ lemma: "قلم", pos: "noun" }] });
    expect(l.words[0]).toMatchObject({ status: "found", lemma: "قَلَم" });
    await expect(ar.updateNote(n!.note_id!, { gender: "x" })).rejects.toThrow(/gender/);
  });
});
