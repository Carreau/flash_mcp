// Accepted answers and answer checking for German cards.

import { checkAnswer } from "../../model/grading";
import { foldDe } from "./fold";
import { koelnerPhonetik } from "./phonetic";
import type { AnswerPartDe, DeNote, VerdictDe } from "./types";

/** Parts of a multi-answer meaning, split on , and ; (each also without parentheticals). Copy of model/directions meaningParts. */
function meaningParts(m: string): string[] {
  const out: string[] = [];
  const add = (v: string) => {
    const t = v.replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const strip = (v: string) =>
    v
      .replace(/\([^)]*\)|（[^）]*）/g, " ")
      .replace(/\s+([,;])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .trim();
  const parts = m.split(/[,;、；]/);
  if (parts.length > 1) parts.forEach(add);
  add(strip(m));
  if (parts.length > 1) parts.forEach((p) => add(strip(p)));
  return out;
}

const NO_PLURAL_ANSWERS = ["kein Plural", "-", "–", "keine Mehrzahl"];
const DASHES = "-‐-―−";
const NONE_RE = new RegExp(`^[${DASHES}]+$|^kein(e)?\\s*(plural|mehrzahl)$`);

const isNoPlural = (p: string | null | undefined) => !!p && NONE_RE.test(foldDe(p));

/** Stored plural of a plural-only noun (die Ferien, die Eltern): the word is already plural. */
export const PLURAL_ONLY = "(pl.)";
export const isPluralOnly = (p: string | null | undefined) => p?.trim() === PLURAL_ONLY;

/** What counts as right for the face asked: "de" (the German word) or "meaning". */
export function acceptedAnswersDe(note: DeNote, askFace: string): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    const t = v.replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (askFace === "de") {
    push(note.lemma);
    if (note.article) push(`${note.article} ${note.lemma}`);
    if (note.separable) {
      push(note.separable);
      push(note.separable.replace("|", ""));
    }
  } else if (askFace === "meaning") {
    meaningParts(note.meaning).forEach(push);
    for (const a of note.extra?.alt_meanings ?? []) if (typeof a === "string") meaningParts(a).forEach(push);
  }
  return out;
}

/** Separately graded parts of the meaning>de answer. Only nouns (with an article) have parts. */
export function answerPartsDe(note: DeNote): AnswerPartDe[] {
  if (!note.article) return [];
  const parts: AnswerPartDe[] = [
    { name: "article", accept: [note.article] },
    { name: "word", accept: [note.lemma] },
  ];
  const pl = note.plural?.trim();
  if (pl && !isPluralOnly(pl)) {
    if (isNoPlural(pl)) parts.push({ name: "plural", accept: [...NO_PLURAL_ANSWERS] });
    else parts.push({ name: "plural", accept: [pl, pl.replace(/^die\s+/i, "")] });
  }
  return parts;
}

// ---- comparing words --------------------------------------------------------

/** Letters and digits only, folded: spaces, hyphens and punctuation vanish ("Kühl-Schrank" = "kuehl schrank"). */
const key = (s: string) => foldDe(s).replace(/[^\p{L}\p{N}]/gu, "");
const stripArticle = (s: string) => s.trim().replace(/^(der|die|das)\s+/i, "");

const FOLD_PAIRS: [string, string][] = [
  ["ä", "ae"],
  ["ö", "oe"],
  ["ü", "ue"],
  ["ß", "ss"],
];

function foldWarnings(given: string, expected: string): string[] {
  const squash = (s: string) =>
    s
      .normalize("NFC")
      .toLowerCase()
      .replace(/[\s-]+/g, "");
  const g = squash(given);
  const e = squash(expected);
  const out: string[] = [];
  for (const [u, a] of FOLD_PAIRS) if (e.includes(u) && !g.includes(u)) out.push(`${a} for ${u} accepted`);
  return out;
}

type WordMatch = { status: "exact" | "near"; expected: string; warnings: string[] } | { status: "wrong" };

function compareWord(given: string, expecteds: string[]): WordMatch {
  const gk = key(given);
  if (!gk) return { status: "wrong" };
  let near: { expected: string; d: number } | null = null;
  for (const e of expecteds) {
    const ek = key(e);
    if (!ek) continue;
    if (gk === ek) return { status: "exact", expected: e, warnings: foldWarnings(given, e) };
    const d = levenshtein(gk, ek);
    const limit = ek.length >= 8 ? 2 : 1;
    if (d <= limit && koelnerPhonetik(gk) !== "" && koelnerPhonetik(gk) === koelnerPhonetik(ek)) {
      if (!near || d < near.d) near = { expected: e, d };
    }
  }
  return near ? { status: "near", expected: near.expected, warnings: [] } : { status: "wrong" };
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

const nearWarning = (expected: string) => `spelling: ${expected}`;

// ---- parsing a typed/spoken noun answer ---------------------------------------

interface ParsedAnswer {
  article: string | null;
  word: string;
  plural: string | null;
}

function parseNounAnswer(answer: string): ParsedAnswer {
  const s = answer.normalize("NFC").replace(/\s+/g, " ").trim();
  let first = s;
  let plural: string | null = null;
  const comma = s
    .split(/[,;]/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (comma.length > 1) {
    first = comma[0]!;
    plural = comma.slice(1).join(", ");
  } else {
    const m = /^(.+?)\s+(die\s+\S.*|[-‐-―−]+|kein(?:e)?\s+\S+)$/i.exec(s);
    if (m) {
      first = m[1]!;
      plural = m[2]!;
    }
  }
  const am = /^(der|die|das)\s+(.+)$/i.exec(first);
  return { article: am ? am[1]!.toLowerCase() : null, word: am ? am[2]! : first, plural };
}

function normPlural(p: string): string {
  const f = foldDe(p).replace(/^die\s+/, "");
  return NONE_RE.test(f) ? "-" : f;
}

function comparePlural(given: string, accept: string[]): WordMatch {
  const g = normPlural(given);
  for (const a of accept) if (g === "-" && normPlural(a) === "-") return { status: "exact", expected: a, warnings: [] };
  if (g === "-") return { status: "wrong" };
  return compareWord(stripArticle(given), accept.filter((a) => normPlural(a) !== "-").map(stripArticle));
}

// ---- main ---------------------------------------------------------------------

export interface CheckOptsDe {
  spelling: "strict" | "lenient";
  /** From answerPartsDe(note): grade a noun answer as article / word / plural. */
  parts?: AnswerPartDe[];
}

export function checkAnswerDe(face: string, answer: string, accept: string[], opts: CheckOptsDe): VerdictDe {
  if (!answer.trim() || (accept.length === 0 && !opts.parts?.length))
    return { correct: false, close: false, warnings: [] };

  if (face === "meaning") {
    const v = checkAnswer("meaning", answer, accept);
    return { correct: v.correct, close: v.close, warnings: v.warning ? [v.warning] : [] };
  }

  const lenient = opts.spelling === "lenient";
  const warnings: string[] = [];

  if (opts.parts?.length) {
    const acc = (n: AnswerPartDe["name"]) => opts.parts!.find((p) => p.name === n)?.accept ?? [];
    const given = parseNounAnswer(answer);
    const parts: NonNullable<VerdictDe["parts"]> = {};
    const wm = compareWord(given.word, acc("word"));
    let nearMiss = false;
    if (wm.status === "exact") {
      parts.word = true;
      warnings.push(...wm.warnings);
    } else if (wm.status === "near" && lenient) {
      parts.word = true;
      warnings.push(nearWarning(wm.expected));
    } else {
      parts.word = false;
      nearMiss = wm.status === "near";
    }
    if (acc("article").length) {
      parts.article = !!given.article && acc("article").some((a) => foldDe(a) === foldDe(given.article!));
    }
    if (acc("plural").length) {
      if (given.plural == null) parts.plural = false;
      else {
        const pm = comparePlural(given.plural, acc("plural"));
        if (pm.status === "exact") {
          parts.plural = true;
          warnings.push(...pm.warnings.filter((w) => !warnings.includes(w)));
        } else if (pm.status === "near" && lenient) {
          parts.plural = true;
          warnings.push(nearWarning(pm.expected));
        } else parts.plural = false;
      }
    }
    if (parts.word === false && !nearMiss) return { correct: false, close: false, warnings: [], parts };
    const allRight = Object.values(parts).every(Boolean);
    // The article is part of the word: a wrong (or missing) one is a miss, a wrong plural only "almost".
    const close = !allRight && parts.article !== false;
    return { correct: allRight, close, warnings: allRight ? warnings : [], parts };
  }

  // Simple mode: any accepted form, articles ignored on both sides.
  const alts = [...new Set(accept.map(stripArticle).filter(Boolean))];
  const m = compareWord(stripArticle(answer), alts);
  if (m.status === "exact") return { correct: true, close: false, warnings: m.warnings };
  if (m.status === "near") {
    return lenient
      ? { correct: true, close: false, warnings: [nearWarning(m.expected)] }
      : { correct: false, close: true, warnings };
  }
  return { correct: false, close: false, warnings };
}
