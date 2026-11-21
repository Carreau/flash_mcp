// Parsing teacher-style German vocabulary entries ("der Tisch, -e", "auf|stehen", "noch (sie schläft noch)").
//
// "A; B" → the first part is the main entry; later parts become `related` entries
// (each parsed like a standalone entry, typically phrases). Warnings are collected on the
// top-level result only.

import type { DeArticle, ParsedEntryDe } from "./types";

const ARTICLE_RE = /^(der|die|das)\s+(.+)$/i;
const DASH_RE = /^[-‐-―−]+$/;
const NO_PLURAL_RE = /^(kein(e)?\s+(plural|mehrzahl)|nur\s+(singular|sg\.?)|no\s+plural|sg\.?|x)$/i;
const SEP_NOTE_RE = /^(sep\.?|separable|trennbar)$/i;
const VERB_FORMS_PAREN_RE = /\b(hat|ist)\s+\S+/i;
// Prefixes that are usually separable, longest first.
const SEP_PREFIXES = [
  "zusammen",
  "zurück",
  "voran",
  "weiter",
  "heraus",
  "hinaus",
  "herein",
  "hinein",
  "heim",
  "fest",
  "fort",
  "statt",
  "nach",
  "mit",
  "vor",
  "weg",
  "auf",
  "aus",
  "ein",
  "bei",
  "her",
  "hin",
  "ab",
  "an",
  "zu",
].sort((a, b) => b.length - a.length);

type Shape = Omit<ParsedEntryDe, "related" | "warnings">;

/** Umlaut the last a/o/u/au vowel group ("Buch" → "Büch", "Baum" → "Bäum"). null when there is none. */
export function umlautLast(word: string): { word: string; candidates: number } | null {
  const re = /(au|a|o|u)/gi;
  const found: { index: number; text: string }[] = [];
  for (const m of word.matchAll(re)) {
    // "eu" is a different diphthong: that u doesn't take an umlaut.
    if (m[0].toLowerCase() === "u" && /e$/i.test(word.slice(0, m.index))) continue;
    found.push({ index: m.index, text: m[0] });
  }
  const last = found[found.length - 1];
  if (!last) return null;
  const map: Record<string, string> = { a: "ä", o: "ö", u: "ü", au: "äu", A: "Ä", O: "Ö", U: "Ü", Au: "Äu", AU: "ÄU" };
  const rep = map[last.text] ?? last.text;
  return {
    word: word.slice(0, last.index) + rep + word.slice(last.index + last.text.length),
    candidates: found.length,
  };
}

/** Top-level split that ignores separators inside (…). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function splitSeparable(lemma: string, warnings: string[]): string | null {
  const l = lemma.toLowerCase();
  if (!/(en|ln|rn)$/.test(l)) return null;
  for (const p of SEP_PREFIXES) {
    if (l.startsWith(p) && l.length - p.length >= 4) {
      warnings.push(`separable split guessed: ${p}|${lemma.slice(p.length)}`);
      return `${lemma.slice(0, p.length)}|${lemma.slice(p.length)}`;
    }
  }
  warnings.push(`"${lemma}" marked separable but the split is unknown`);
  return null;
}

function pluralFromShorthand(lemma: string, tail: string, warnings: string[]): string | null {
  const m = /^(¨|"|=|¨)?\s*-?\s*(e|er|n|en|s|se|nen)?$/i.exec(tail);
  if (!m || (!m[1] && !m[2])) return null;
  let base = lemma;
  if (m[1]) {
    const u = umlautLast(lemma);
    if (!u) warnings.push(`no vowel to umlaut in "${lemma}" for plural "${tail}"`);
    else {
      base = u.word;
      if (u.candidates > 1) warnings.push(`umlaut position guessed for plural of "${lemma}": ${base}${m[2] ?? ""}`);
    }
  }
  return `die ${base}${m[2] ?? ""}`;
}

function parseOne(seg: string, warnings: string[]): Shape {
  let text = seg.trim();
  const out: Shape = { lemma: "" };
  let sepNote = false;

  // Parenthetical notes, anywhere in the entry.
  for (const m of [...text.matchAll(/\(([^)]*)\)/g)]) {
    const p = m[1]!.trim();
    if (!p) continue;
    if (SEP_NOTE_RE.test(p)) sepNote = true;
    else if (VERB_FORMS_PAREN_RE.test(p)) out.verb_forms = p;
    else if (/\s/.test(p)) out.example = p;
    else {
      out.extra_meaning_hint = p;
      warnings.push(`parenthetical "${p}" kept as a hint`);
    }
  }
  text = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const [head = "", ...tail] = splitTop(text, ",");
  let lemma = head;
  const am = ARTICLE_RE.exec(head);
  if (am) {
    const rest = am[2]!.trim();
    const words = rest.split(" ");
    const lastWord = words[words.length - 1]!;
    if (words.length === 1 || /^\p{Lu}/u.test(lastWord)) {
      out.article = am[1]!.toLowerCase() as DeArticle;
      out.pos = "noun";
      lemma = rest;
      if (words.length > 1) warnings.push(`multi-word noun "${rest}"`);
    } else {
      // "das ist gut": a sentence, not a noun.
      out.pos = "phrase";
    }
  }

  if (out.pos === "noun") {
    const [first, ...others] = tail;
    if (first !== undefined) {
      if (DASH_RE.test(first)) {
        if (/(el|er|en|chen|lein)$/i.test(lemma)) {
          out.plural = `die ${lemma}`;
          warnings.push(`"${first}" read as unchanged plural: die ${lemma}`);
        } else {
          out.plural = "–";
          warnings.push(`"${first}" read as no plural (lemma doesn't end in -el/-er/-en)`);
        }
      } else if (NO_PLURAL_RE.test(first)) out.plural = "–";
      else {
        const sh = pluralFromShorthand(lemma, first, warnings);
        if (sh) out.plural = sh;
        else if (/^die\s+/i.test(first)) out.plural = first.replace(/^die/i, "die");
        else {
          out.plural = `die ${first}`;
          warnings.push(`plural "${first}" assumed to be a full form: die ${first}`);
        }
      }
    }
    if (others.length) warnings.push(`ignored extra noun forms: ${others.join(", ")}`);
  } else if (out.pos !== "phrase") {
    const single = !lemma.includes(" ");
    if (lemma.includes("|")) {
      out.separable = lemma;
      lemma = lemma.replace("|", "");
      out.pos = "verb";
    } else if (sepNote) {
      const sp = splitSeparable(lemma, warnings);
      if (sp) out.separable = sp;
      out.pos = "verb";
    }
    if (!single) out.pos = "phrase";
    else if (tail.length && /^\p{Ll}/u.test(lemma) && /(en|ln|rn)$/.test(lemma)) {
      out.pos = "verb";
      out.verb_forms = [out.verb_forms, ...tail].filter(Boolean).join(", ");
    } else if (tail.length) {
      warnings.push(`unparsed extra forms for "${lemma}": ${tail.join(", ")}`);
    } else if (/^\p{Lu}/u.test(lemma) && out.pos === undefined) {
      out.pos = "noun";
      warnings.push(`capitalised word "${lemma}" without article: noun? article missing`);
    }
    if (out.pos === "verb" && out.verb_forms === undefined && tail.length) out.verb_forms = tail.join(", ");
  }
  if (out.pos === "phrase" && tail.length) {
    lemma = [lemma, ...tail].join(", ");
  }
  out.lemma = lemma;
  return out;
}

export function parseGermanEntry(input: string): ParsedEntryDe {
  const text = input.normalize("NFC").replace(/\s+/g, " ").trim();
  const warnings: string[] = [];
  const [main = "", ...rest] = splitTop(text, ";");
  const entry: ParsedEntryDe = { ...parseOne(main, warnings), related: [], warnings };
  for (const r of rest) {
    const sub = parseOne(r, warnings);
    if (!sub.pos && sub.lemma.includes(" ")) sub.pos = "phrase";
    entry.related.push({ ...sub, related: [], warnings: [] });
  }
  if (!entry.lemma) warnings.push("empty entry");
  // Drop undefined keys so results compare cleanly.
  for (const e of [entry, ...entry.related])
    for (const k of Object.keys(e)) if ((e as never)[k] === undefined) delete (e as never)[k];
  return entry;
}
