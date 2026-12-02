// Accepted answers and answer checking for Brazilian Portuguese cards (French learner).
// Accents and the cedilla are not graded (a warning shows the right spelling); article and
// plural of nouns are graded as parts.

import { checkAnswerEn } from "../en/answers";
import { meaningPartsFr } from "../en/fr";
import { foldPt, phoneticPt, stripAccentsPt } from "./fold";
import type { AnswerPartPt, CheckOptsPt, PtNote, VerdictPt } from "./types";

const NO_PLURAL_ANSWERS = ["sem plural", "-", "–"];
const DASHES = "-‐-―−–";
const NONE_RE = new RegExp(`^[${DASHES}]+$|^sem\\s+plural$`);
const isNoPlural = (p: string | null | undefined) => !!p && NONE_RE.test(foldPt(p));
const INDEFINITE: Record<string, string> = { o: "um", a: "uma", os: "uns", as: "umas" };

/** What counts as right for the face asked: "pt" (the Portuguese word) or "meaning" (French). */
export function acceptedAnswersPt(note: PtNote, askFace: string): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    const t = v.replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (askFace === "pt") {
    push(note.lemma);
    if (note.article) {
      push(`${note.article} ${note.lemma}`);
      push(`${INDEFINITE[note.article]} ${note.lemma}`);
    }
  } else {
    meaningPartsFr(note.meaning).forEach(push);
    for (const a of note.extra?.alt_meanings ?? []) if (typeof a === "string") meaningPartsFr(a).forEach(push);
  }
  return out;
}

/** Separately graded parts of the meaning>pt answer. Only nouns (with an article) have parts. */
export function answerPartsPt(note: PtNote): AnswerPartPt[] {
  if (!note.article) return [];
  const parts: AnswerPartPt[] = [
    { name: "article", accept: [note.article, INDEFINITE[note.article]!] },
    { name: "word", accept: [note.lemma] },
  ];
  const pl = note.plural?.trim();
  if (pl && (note.article === "o" || note.article === "a")) {
    if (isNoPlural(pl)) parts.push({ name: "plural", accept: [...NO_PLURAL_ANSWERS] });
    else parts.push({ name: "plural", accept: [pl, pl.replace(/^(os|as)\s+/i, "")] });
  }
  return parts;
}

// ---- comparing words --------------------------------------------------------

/** Letters and digits only, no accents: "Guarda-Chuva" = "guardachuva". */
const key = (s: string) => stripAccentsPt(foldPt(s)).replace(/[^\p{L}\p{N}]/gu, "");
const loose = (s: string) => foldPt(s).replace(/[\s\-.,!?]+/g, "");
const stripArticle = (s: string) => s.trim().replace(/^(o|a|os|as|um|uma|uns|umas)\s+/i, "");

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

type WordMatch = { status: "exact" | "near"; expected: string; warnings: string[] } | { status: "wrong" };

function compareWord(given: string, expecteds: string[]): WordMatch {
  const gk = key(given);
  if (!gk) return { status: "wrong" };
  let near: { expected: string; d: number } | null = null;
  for (const e of expecteds) {
    const ek = key(e);
    if (!ek) continue;
    if (gk === ek) {
      const accents = loose(given) !== loose(e) ? [`accents: ${e}`] : [];
      return { status: "exact", expected: e, warnings: accents };
    }
    if (ek.length < 4) continue;
    const d = levenshtein(gk, ek);
    if (d <= (ek.length >= 8 ? 2 : 1) && phoneticPt(gk) !== "" && phoneticPt(gk) === phoneticPt(ek)) {
      if (!near || d < near.d) near = { expected: e, d };
    }
  }
  return near ? { status: "near", expected: near.expected, warnings: [] } : { status: "wrong" };
}

const nearWarning = (expected: string) => `spelling: ${expected}`;

// ---- parsing a typed/spoken noun answer ---------------------------------------

function parseNounAnswer(answer: string): { article: string | null; word: string; plural: string | null } {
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
    const m = /^(.+?)\s+((?:os|as)\s+\S.*|[-‐-―−–]+|sem\s+plural)$/i.exec(s);
    if (m) {
      first = m[1]!;
      plural = m[2]!;
    }
  }
  const am = /^(o|a|os|as|um|uma|uns|umas)\s+(.+)$/i.exec(first);
  return { article: am ? am[1]!.toLowerCase() : null, word: am ? am[2]! : first, plural };
}

function comparePlural(given: string, accept: string[]): WordMatch {
  const none = (p: string) => NONE_RE.test(foldPt(p));
  if (none(given)) {
    const a = accept.find(none);
    return a ? { status: "exact", expected: a, warnings: [] } : { status: "wrong" };
  }
  return compareWord(stripArticle(given), accept.filter((a) => !none(a)).map(stripArticle));
}

// ---- main ---------------------------------------------------------------------

export function checkAnswerPt(face: string, answer: string, accept: string[], opts: CheckOptsPt): VerdictPt {
  if (!answer.trim() || (accept.length === 0 && !opts.parts?.length))
    return { correct: false, close: false, warnings: [] };
  // French glosses: same rules as the English connector's meanings.
  if (face === "meaning") return checkAnswerEn("meaning", answer, accept, { spelling: opts.spelling });

  const lenient = opts.spelling === "lenient";
  if (opts.parts?.length) {
    const acc = (n: AnswerPartPt["name"]) => opts.parts!.find((p) => p.name === n)?.accept ?? [];
    const given = parseNounAnswer(answer);
    const parts: NonNullable<VerdictPt["parts"]> = {};
    const warnings: string[] = [];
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
    if (acc("article").length) parts.article = !!given.article && acc("article").some((a) => a === given.article);
    if (acc("plural").length) {
      if (given.plural == null) parts.plural = false;
      else {
        const pm = comparePlural(given.plural, acc("plural"));
        parts.plural = pm.status === "exact" || (pm.status === "near" && lenient);
        if (pm.status === "exact") warnings.push(...pm.warnings.filter((w) => !warnings.includes(w)));
        else if (pm.status === "near" && lenient) warnings.push(nearWarning(pm.expected));
      }
    }
    if (parts.word === false && !nearMiss) return { correct: false, close: false, warnings: [], parts };
    const allRight = Object.values(parts).every(Boolean);
    return { correct: allRight, close: !allRight, warnings: allRight ? warnings : [], parts };
  }

  const alts = [...new Set(accept.map(stripArticle).filter(Boolean))];
  const m = compareWord(stripArticle(answer), alts);
  if (m.status === "exact") return { correct: true, close: false, warnings: m.warnings };
  if (m.status === "near")
    return lenient
      ? { correct: true, close: false, warnings: [nearWarning(m.expected)] }
      : { correct: false, close: true, warnings: [] };
  return { correct: false, close: false, warnings: [] };
}
