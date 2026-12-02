// Accepted answers and answer checking for Arabic cards (English-speaking learner).
// Harakat are never needed: a word typed without them is right, contradicting ones are reported
// (not graded). Hamza seats, ة / ه, ى / ي and Persian letter shapes are reported as spelling, not
// graded. A leading ال is fine. Plural (nouns) and present (verbs) are graded as parts when the
// note has them. An answer in Latin letters is checked against the transliteration: close (hard).

import { meaningParts } from "../../model/directions";
import { checkAnswer, levenshtein } from "../../model/grading";
import { hasArabic, hasHarakat, matchKeyAr, phoneticAr, sameShapeAr, stripHarakat, translitKey } from "./fold";
import type { AnswerPartAr, ArNote, VerdictAr } from "./types";

const NO_PLURAL = /^[-‐-―−–]+$/;

/** What counts as right for the face asked: "ar" (the Arabic word) or "meaning" (English). */
export function acceptedAnswersAr(note: ArNote, askFace: string): string[] {
  const out: string[] = [];
  const push = (v: string | null | undefined) => {
    const t = (v ?? "").replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (askFace === "ar") {
    push(note.lemma);
    push(stripHarakat(note.lemma));
    // Last, in Latin letters: a transliterated answer shows the word but not the script (hard).
    push(note.translit);
  } else {
    meaningParts(note.meaning).forEach(push);
    for (const a of note.extra?.alt_meanings ?? []) if (typeof a === "string") meaningParts(a).forEach(push);
  }
  return out;
}

const withBare = (v: string) => [...new Set([v.trim(), stripHarakat(v)])];

/** Separately graded parts of the meaning>ar answer: word + plural (when stored) or present (verbs). */
export function answerPartsAr(note: ArNote): AnswerPartAr[] {
  const pl = note.plural?.trim();
  const pr = note.present?.trim();
  const parts: AnswerPartAr[] = [];
  if (pl && !NO_PLURAL.test(pl)) parts.push({ name: "plural", accept: withBare(pl) });
  if (pr) parts.push({ name: "present", accept: withBare(pr) });
  return parts.length ? [{ name: "word", accept: withBare(note.lemma) }, ...parts] : [];
}

// ---- comparing words --------------------------------------------------------

type WordMatch = { status: "exact" | "near"; expected: string; warnings: string[] } | { status: "wrong" };

const ARTICLE = "ال"; // ال

function compareWord(given: string, expecteds: string[]): WordMatch {
  const gk = matchKeyAr(given);
  if (!gk) return { status: "wrong" };
  let near: { expected: string; d: number } | null = null;
  for (const e of expecteds.filter(hasArabic)) {
    const ek = matchKeyAr(e);
    if (!ek) continue;
    const article = gk !== ek && !ek.startsWith(ARTICLE) && gk === ARTICLE + ek;
    if (gk === ek || article) {
      const warnings: string[] = [];
      const g = article ? stripHarakat(given).slice(2) : stripHarakat(given);
      if (g !== stripHarakat(e)) warnings.push(`spelling: ${e}`);
      if (hasHarakat(given) && !sameShapeAr(e, article ? given.replace(/^\s*ا\p{M}*ل\p{M}*/u, "") : given))
        warnings.push(`harakat: ${e}`);
      if (article) warnings.push(`without ال: ${e}`);
      return { status: "exact", expected: e, warnings };
    }
    if (ek.length < 4) continue;
    const d = levenshtein(gk, ek);
    if (d <= (ek.length >= 8 ? 2 : 1) && phoneticAr(gk) !== "" && phoneticAr(gk) === phoneticAr(ek)) {
      if (!near || d < near.d) near = { expected: e, d };
    }
  }
  return near ? { status: "near", expected: near.expected, warnings: [] } : { status: "wrong" };
}

/** A Latin-letter answer against the transliterations in accept: close at best. */
function checkTranslit(answer: string, accept: string[]): VerdictAr {
  const k = translitKey(answer);
  const script = accept.find(hasArabic);
  const hit =
    !!k &&
    accept
      .filter((a) => !hasArabic(a))
      .some((a) => {
        const ak = translitKey(a);
        return ak === k || (ak.length >= 5 && levenshtein(ak, k) <= 1);
      });
  return hit
    ? {
        correct: false,
        close: true,
        warnings: [`transliteration: write it in Arabic script${script ? `: ${script}` : ""}`],
      }
    : { correct: false, close: false, warnings: [] };
}

// ---- parsing an answer with several forms -----------------------------------------

/** "كتاب، كتب" / "كتاب ج كتب" / "كتب - يكتب" → the word and the other forms in order. */
function splitForms(answer: string): { word: string; plural: string | null; rest: string[] } {
  const s = answer.normalize("NFC").replace(/\s+/g, " ").trim();
  let plural: string | null = null;
  let head = s;
  const marked = /^(.+?)[\s,،]+(?:ج\.?|جمع:?)\s+(.+)$/.exec(s);
  if (marked) {
    head = marked[1]!;
    plural = marked[2]!.trim();
  }
  const [word = "", ...rest] = head
    .replace(/\s[-–—]\s/g, "،")
    .split(/[,،;؛/]/)
    .map((x) => x.trim())
    .filter(Boolean);
  return { word, plural, rest };
}

// ---- main ---------------------------------------------------------------------

export function checkAnswerAr(face: string, answer: string, accept: string[], parts: AnswerPartAr[] = []): VerdictAr {
  if (!answer.trim() || (accept.length === 0 && !parts.length)) return { correct: false, close: false, warnings: [] };
  if (face === "meaning") {
    const v = checkAnswer("meaning", answer, accept);
    return { correct: v.correct, close: v.close, warnings: v.warning ? [v.warning] : [] };
  }
  if (!hasArabic(answer)) return checkTranslit(answer, accept);

  if (parts.length) {
    const acc = (n: AnswerPartAr["name"]) => parts.find((p) => p.name === n)?.accept ?? [];
    const given = splitForms(answer);
    const out: NonNullable<VerdictAr["parts"]> = {};
    const warnings: string[] = [];
    const wm = compareWord(given.word, acc("word"));
    out.word = wm.status === "exact";
    if (wm.status === "exact") warnings.push(...wm.warnings);
    const rest = [...given.rest];
    for (const name of ["plural", "present"] as const) {
      if (!acc(name).length) continue;
      const g = name === "plural" && given.plural != null ? given.plural : rest.shift();
      if (g == null) {
        out[name] = false;
        continue;
      }
      const m = compareWord(g, acc(name));
      out[name] = m.status === "exact";
      if (m.status === "exact") warnings.push(...m.warnings.filter((w) => !warnings.includes(w)));
    }
    if (!out.word && wm.status !== "near") return { correct: false, close: false, warnings: [], parts: out };
    const allRight = Object.values(out).every(Boolean);
    return { correct: allRight, close: !allRight, warnings: allRight ? warnings : [], parts: out };
  }

  const m = compareWord(answer, accept);
  if (m.status === "exact") return { correct: true, close: false, warnings: m.warnings };
  if (m.status === "near") return { correct: false, close: true, warnings: [`spelling: ${m.expected}`] };
  return { correct: false, close: false, warnings: [] };
}
