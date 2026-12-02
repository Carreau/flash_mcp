// Parsing teacher-style Portuguese vocabulary entries:
//   "o gato, -s" / "o pão, os pães" / "a mão (as mãos)" / "fazer (fiz, feito)" / "um livro".
// "A; B" → the first part is the main entry; later parts become `related` entries.

import type { ParsedEntryPt, PtArticle } from "./types";

const ARTICLE_RE = /^(o|a|os|as|um|uma|uns|umas)\s+(.+)$/i;
const DASH_RE = /^[-‐-―−]+$/;
const NO_PLURAL_RE = /^(sem\s+plural|sans\s+pluriel|no\s+plural)$/i;
const INVARIABLE_RE = /^(invari[aá]vel|invariable|inv\.?)$/i;
const VERB_RE = /^\p{L}*(ar|er|ir|or|ôr)(-(se|me|te|nos))?$/u;
/** Fixed expressions that start like "article + noun". */
const PHRASES = new Set(["a gente", "a pé", "a fim de", "a partir de", "o que", "a não ser", "a respeito de"]);
/** After an article, several words are still a noun when hyphenated or "X de Y" (a máquina de lavar). */
const COMPOUND_NOUN_RE = /^\S+(\s+(de|do|da|dos|das|em)\s+\S+)?$/i;

type Shape = Omit<ParsedEntryPt, "related" | "warnings">;

/** um/uma → o/a, uns/umas → os/as. */
export function definiteArticle(a: string): PtArticle {
  const v = a.toLowerCase();
  if (v === "um") return "o";
  if (v === "uma") return "a";
  if (v === "uns") return "os";
  if (v === "umas") return "as";
  return v as PtArticle;
}
/** Plural article for a singular one: o → os, a → as. */
export const pluralArticle = (a: PtArticle | null | undefined) => (a === "a" || a === "as" ? "as" : "os");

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

/** "mês" + "es" → "meses": a stressed final syllable loses its written accent before -es (inglês → ingleses). */
function addEs(lemma: string): string {
  const m = /^(.*)([áâéêóô])([sz])$/u.exec(lemma);
  if (!m) return `${lemma}es`;
  const plain: Record<string, string> = { á: "a", â: "a", é: "e", ê: "e", ó: "o", ô: "o" };
  return `${m[1]}${plain[m[2]!]}${m[3]}es`;
}

/** "-s" / "-es" after "gato" / "flor"; "inv." or "-" after -s/-x = unchanged (o ônibus, os ônibus); else a full form ("os pães", "pães"). */
function pluralOf(lemma: string, article: PtArticle, tail: string, warnings: string[]): string | null {
  const t = tail.trim();
  const same = `${pluralArticle(article)} ${lemma}`;
  if (NO_PLURAL_RE.test(t)) return "–";
  if (INVARIABLE_RE.test(t)) return same;
  if (DASH_RE.test(t)) {
    if (/[sx]$/i.test(lemma)) {
      warnings.push(`"${t}" read as unchanged plural: ${same}`);
      return same;
    }
    warnings.push(`"${t}" read as no plural (give "inv." for an unchanged plural)`);
    return "–";
  }
  const sh = /^[-‐-―−](\p{L}+)$/u.exec(t);
  if (sh) {
    const suffix = sh[1]!.toLowerCase();
    if (suffix !== "s" && suffix !== "es") {
      warnings.push(`plural "${t}" not understood: give the full form (os pães)`);
      return null;
    }
    return `${pluralArticle(article)} ${suffix === "es" ? addEs(lemma) : lemma + suffix}`;
  }
  const full = /^(os|as)\s+(.+)$/i.exec(t);
  if (full) return `${full[1]!.toLowerCase()} ${full[2]!}`;
  return `${pluralArticle(article)} ${t}`;
}

function parseOne(seg: string, warnings: string[]): Shape {
  let text = seg.trim();
  const out: Shape = { lemma: "" };
  const parens: string[] = [];
  for (const m of [...text.matchAll(/\(([^)]*)\)/g)]) if (m[1]!.trim()) parens.push(m[1]!.trim());
  text = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const [head = "", ...tail] = splitTop(text, ",");
  let lemma = head;
  const am = ARTICLE_RE.exec(head);
  if (am && !/[?!.]$/.test(head) && !PHRASES.has(head.toLowerCase()) && COMPOUND_NOUN_RE.test(am[2]!.trim())) {
    out.article = definiteArticle(am[1]!);
    out.pos = "noun";
    lemma = am[2]!.trim();
  } else if (head.includes(" ")) out.pos = "phrase";

  if (out.pos === "noun") {
    const [first, ...others] = tail;
    if (first !== undefined && (out.article === "o" || out.article === "a")) {
      const p = pluralOf(lemma, out.article, first, warnings);
      if (p) out.plural = p;
    } else if (first !== undefined) warnings.push(`ignored "${first}" after a plural noun`);
    if (others.length) warnings.push(`ignored extra noun forms: ${others.join(", ")}`);
  } else if (out.pos === "phrase") {
    if (tail.length) lemma = [lemma, ...tail].join(", ");
  } else if (VERB_RE.test(lemma) && (tail.length || parens.some((p) => p.includes(",")))) {
    // Forms after a comma or in "(fiz, feito)"; "mar (mer)" is a gloss, not a verb.
    out.pos = "verb";
  } else if (tail.length) warnings.push(`unparsed extra forms for "${lemma}": ${tail.join(", ")}`);

  for (const p of parens) {
    const singular = out.article === "o" || out.article === "a";
    if (singular && out.plural === undefined && (/^(os|as|pl\.?)\s/i.test(p) || INVARIABLE_RE.test(p))) {
      const pl = pluralOf(lemma, out.article as PtArticle, p.replace(/^pl\.?\s*:?\s*/i, ""), warnings);
      if (pl) out.plural = pl;
    } else if (out.pos === "verb" && out.verb_forms === undefined && p.includes(",")) out.verb_forms = p;
    else if (/\s/.test(p) && out.example === undefined) out.example = p;
    else warnings.push(`parenthetical "${p}" ignored`);
  }
  if (out.pos === "verb" && out.verb_forms === undefined && tail.length) out.verb_forms = tail.join(", ");
  out.lemma = lemma;
  return out;
}

export function parsePortugueseEntry(input: string): ParsedEntryPt {
  const text = input.normalize("NFC").replace(/\s+/g, " ").trim();
  const warnings: string[] = [];
  const [main = "", ...rest] = splitTop(text, ";");
  const entry: ParsedEntryPt = { ...parseOne(main, warnings), related: [], warnings };
  for (const r of rest) entry.related.push({ ...parseOne(r, warnings), related: [], warnings: [] });
  if (!entry.lemma) warnings.push("empty entry");
  for (const e of [entry, ...entry.related])
    for (const k of Object.keys(e)) if ((e as never)[k] === undefined) delete (e as never)[k];
  return entry;
}
