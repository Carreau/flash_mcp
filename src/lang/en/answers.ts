// Accepted answers and answer checking for English cards (French learner).

import { foldEn } from "./fold";
import { foldFr, meaningPartsFr, normalizeMeaningFr } from "./fr";
import { PARTICLES } from "./parse";
import { variantsDirEn } from "./variants";
import type { AnswerPartEn, CheckOptsEn, EnNote, VerdictEn } from "./types";

const isVerbNote = (n: EnNote) => n.pos === "verb" || n.pos === "phrasal verb" || !!n.verb_forms?.trim();

/** What counts as right for the face asked: "en" (the English word) or "meaning" (French). */
export function acceptedAnswersEn(note: EnNote, askFace: "en" | "meaning"): string[] {
  const out: string[] = [];
  const push = (v: string) => {
    const t = v.replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (askFace === "en") {
    push(note.word);
    for (const v of note.variants ?? []) if (typeof v === "string") push(v);
    if (isVerbNote(note)) push(`to ${note.word}`);
  } else {
    meaningPartsFr(note.meaning).forEach(push);
    for (const a of note.extra?.alt_meanings ?? []) if (typeof a === "string") meaningPartsFr(a).forEach(push);
  }
  return out;
}

function formAlternatives(form: string): string[] {
  const f = form
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!f) return [];
  const alts = f
    .split("/")
    .map((x) => x.trim())
    .filter(Boolean);
  return alts.length > 1 ? [...alts, f.replace(/\s*\/\s*/g, "/")] : alts;
}

/** Separately graded parts of the meaning>en answer. Only verbs with verb_forms have parts. */
export function answerPartsEn(note: EnNote): AnswerPartEn[] {
  const vf = note.verb_forms?.trim();
  if (!vf) return [];
  const forms = vf
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!forms.length) return [];
  const word = [note.word, ...(note.variants ?? [])].flatMap((w) => [w, `to ${w}`]);
  return [
    { name: "word", accept: word },
    { name: "past", accept: formAlternatives(forms[0]!) },
    { name: "participle", accept: formAlternatives(forms[1] ?? forms[0]!) },
  ];
}

// ---- comparing ------------------------------------------------------------------

const key = (s: string) => foldEn(s, { verb: true }).replace(/^[\s.,!?]+|[\s.,!?]+$/g, "");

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

/** ≤1 edit, ≤2 for long words; very short words never count as near misses ("go" vs "do"). */
function near(a: string, b: string): boolean {
  if (b.length < 4) return false;
  return levenshtein(a, b) <= (b.length >= 8 ? 2 : 1);
}

const nearWarning = (expected: string) => `spelling: ${expected}`;

/** "give it up" for "give up": verb + 1–2 words + particle. */
function phrasalSeparated(given: string, expected: string): boolean {
  const g = given.split(" ");
  const e = expected.split(" ");
  if (e.length < 2 || !PARTICLES.has(e[e.length - 1]!)) return false;
  const prefix = e.slice(0, -1);
  const mid = g.length - prefix.length - 1;
  if (mid < 1 || mid > 2) return false;
  return prefix.every((t, i) => g[i] === t) && g[g.length - 1] === e[e.length - 1];
}

type WordMatch = { status: "exact" | "near"; expected: string; warnings: string[] } | { status: "wrong" };

function ukUsWarning(primary: string, matched: string): string[] {
  const p = key(primary);
  const m = key(matched);
  if (p === m) return [];
  const v = variantsDirEn(p).find((x) => x.variant === m);
  return v ? [`${v.dir} spelling accepted`] : [];
}

function compareWord(given: string, expecteds: string[], fuzzy: boolean): WordMatch {
  const gk = key(given);
  if (!gk) return { status: "wrong" };
  const primary = expecteds[0] ?? "";
  let best: { expected: string; d: number } | null = null;
  for (const e of expecteds) {
    const ek = key(e);
    if (!ek) continue;
    if (gk === ek) return { status: "exact", expected: e, warnings: ukUsWarning(primary, e) };
    if (phrasalSeparated(gk, ek)) return { status: "exact", expected: e, warnings: [] };
    if (fuzzy && near(gk, ek)) {
      const d = levenshtein(gk, ek);
      if (!best || d < best.d) best = { expected: e, d };
    }
  }
  return best ? { status: "near", expected: best.expected, warnings: [] } : { status: "wrong" };
}

// ---- parsing a typed/spoken verb answer ------------------------------------------------

function parseVerbAnswer(
  answer: string,
  wordTokens: number,
): { word: string; past: string | null; participle: string | null } {
  const s = answer.normalize("NFC").replace(/\s+/g, " ").trim();
  let segs = s.split(/\s*[,;→]\s*|\s*[–—]\s*|\s+-\s+|\s*->\s*/).filter(Boolean);
  if (segs.length < 2) {
    const tokens = s.replace(/^to\s+/i, "").split(" ");
    if (tokens.length === wordTokens + 2) {
      segs = [tokens.slice(0, wordTokens).join(" "), tokens[wordTokens]!, tokens[wordTokens + 1]!];
    } else segs = [s];
  }
  return { word: segs[0] ?? "", past: segs[1] ?? null, participle: segs[2] ?? null };
}

// ---- main ---------------------------------------------------------------------

export function checkAnswerEn(face: "en" | "meaning", answer: string, accept: string[], opts: CheckOptsEn): VerdictEn {
  if (!answer.trim() || (accept.length === 0 && !opts.parts?.length))
    return { correct: false, close: false, warnings: [] };
  const lenient = opts.spelling === "lenient";

  if (face === "meaning") {
    const g = normalizeMeaningFr(answer);
    const gf = foldFr(answer);
    if (!g) return { correct: false, close: false, warnings: [] };
    let accents: string | null = null;
    let nearest: { expected: string; d: number } | null = null;
    for (const e of accept) {
      const n = normalizeMeaningFr(e);
      if (!n) continue;
      if (g === n) return { correct: true, close: false, warnings: [] };
      const f = foldFr(e);
      if (gf === f) accents ??= n;
      else if (near(gf, f)) {
        const d = levenshtein(gf, f);
        if (!nearest || d < nearest.d) nearest = { expected: n, d };
      }
    }
    if (accents) return { correct: true, close: false, warnings: [`accents: ${accents}`] };
    if (nearest) {
      return lenient
        ? { correct: true, close: false, warnings: [nearWarning(nearest.expected)] }
        : { correct: false, close: true, warnings: [] };
    }
    return { correct: false, close: false, warnings: [] };
  }

  if (opts.parts?.length) {
    const acc = (n: AnswerPartEn["name"]) => opts.parts!.find((p) => p.name === n)?.accept ?? [];
    const wordAcc = acc("word").length ? acc("word") : accept;
    const wn = key(wordAcc[0] ?? "").split(" ").length;
    const given = parseVerbAnswer(answer, wn);
    const warnings: string[] = [];
    const parts: Record<string, boolean> = {};
    const wm = compareWord(given.word, wordAcc, true);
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
    const forms: [AnswerPartEn["name"], string | null][] = [
      ["past", given.past],
      ["participle", given.participle],
    ];
    for (const [name, val] of forms) {
      if (!acc(name).length) continue;
      // Irregular forms must be exact: "done" for "gone" is one edit away but a different verb form.
      const m: WordMatch = val == null ? { status: "wrong" } : compareWord(val, acc(name), false);
      parts[name] = m.status === "exact";
      if (m.status === "exact") warnings.push(...m.warnings.filter((w) => !warnings.includes(w)));
    }
    if (parts.word === false && !nearMiss) return { correct: false, close: false, warnings: [], parts };
    const allRight = Object.values(parts).every(Boolean);
    return { correct: allRight, close: !allRight, warnings: allRight ? warnings : [], parts };
  }

  const m = compareWord(answer, accept, true);
  if (m.status === "exact") return { correct: true, close: false, warnings: m.warnings };
  if (m.status === "near") {
    return lenient
      ? { correct: true, close: false, warnings: [nearWarning(m.expected)] }
      : { correct: false, close: true, warnings: [] };
  }
  return { correct: false, close: false, warnings: [] };
}
