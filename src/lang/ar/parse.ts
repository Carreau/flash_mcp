// Parsing teacher-style Arabic vocabulary entries:
//   "كِتَاب ج كُتُب" / "كتاب، ج كتب" / "كِتَاب (ج كُتُب)" / "كتاب (kitāb, m)" / "كَتَبَ، يَكْتُبُ (ك ت ب)"
//   "كَتَبَ - يَكْتُبُ". "A; B" → the first part is the main entry; later parts become `related` entries.

import { hasArabic, normGenderAr, stripHarakat } from "./fold";
import type { ParsedEntryAr } from "./types";

type Shape = Omit<ParsedEntryAr, "related" | "warnings">;

/** "ج" / "ج." / "جمع" / "جمع:" / "pl." / "pl:" announce a plural. */
const PLURAL_MARK = /^(ج\.?|جمع:?|pl\.?:?|plural:?)$/i;
const ROOT_MARK = /^(root|racine|جذر|الجذر)\s*:?\s*/i;
const NO_PLURAL_RE = /^([-‐-―−–]+|لا جمع|no plural|sans pluriel)$/i;
/** Single Arabic letters separated by spaces, dashes or dots: "ك ت ب", "ك-ت-ب", "ك.ت.ب". */
const ROOT_RE = /^[ء-ي](\s*[-.\s]\s*[ء-ي]){2,3}$/;

/** Top-level split that ignores separators inside (…). */
function splitTop(s: string, seps: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (seps.test(ch) && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/** "ك-ت-ب" → "ك ت ب". */
export const normRootAr = (r: string) =>
  stripHarakat(r)
    .replace(/[-.\s]+/g, " ")
    .trim();

/** A present (imperfect) form: starts with ي / ت / أ / ن after the harakat. Only ي is taken without pos. */
const looksPresent = (s: string) => /^ي/.test(stripHarakat(s));

function plainPlural(t: string): string {
  return NO_PLURAL_RE.test(t.trim()) ? "–" : t.trim();
}

function parseOne(seg: string, warnings: string[], pos?: string | null): Shape {
  let text = seg.trim();
  const out: Shape = { lemma: "" };
  const parens: string[] = [];
  for (const m of [...text.matchAll(/\(([^)]*)\)/g)]) if (m[1]!.trim()) parens.push(m[1]!.trim());
  text = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Comma, Arabic comma or a spaced dash separate the extra forms.
  let [head = "", ...tail] = splitTop(text.replace(/\s[-–—]\s/g, "،"), /[,،]/);
  // "كتاب ج كتب" without a comma
  const inline = /^(.+?)\s+(ج\.?|جمع:?)\s+(.+)$/.exec(head);
  if (inline) {
    head = inline[1]!;
    tail = [`ج ${inline[3]!}`, ...tail];
  }
  out.lemma = head;
  if (head.includes(" ")) out.pos = "phrase";

  for (const t of tail) {
    const words = t.split(" ");
    if (PLURAL_MARK.test(words[0]!) && words.length > 1) {
      if (out.plural === undefined) out.plural = plainPlural(words.slice(1).join(" "));
      else warnings.push(`ignored extra plural "${t}"`);
    } else if (NO_PLURAL_RE.test(t)) out.plural = "–";
    else if (out.present === undefined && (pos === "verb" || (pos == null && looksPresent(t)))) out.present = t;
    else if (out.plural === undefined && pos !== "verb") out.plural = plainPlural(t);
    else warnings.push(`unparsed extra form "${t}"`);
  }

  for (const p of parens) {
    for (const bit of p.includes(",") || p.includes("،") ? splitTop(p, /[,،]/) : [p]) {
      const words = bit.split(" ");
      const gender = normGenderAr(bit);
      if (gender) {
        out.gender ??= gender;
      } else if (PLURAL_MARK.test(words[0]!) && words.length > 1 && out.plural === undefined)
        out.plural = plainPlural(words.slice(1).join(" "));
      else if (ROOT_MARK.test(bit) || ROOT_RE.test(stripHarakat(bit)))
        out.root = normRootAr(bit.replace(ROOT_MARK, ""));
      else if (!hasArabic(bit) && /\p{L}/u.test(bit) && out.translit === undefined) out.translit = bit;
      else if (hasArabic(bit) && /\s/.test(bit) && out.example === undefined) out.example = bit;
      else warnings.push(`parenthetical "${bit}" ignored`);
    }
  }
  if (out.present !== undefined && out.pos !== "phrase") out.pos = "verb";
  else if ((out.plural !== undefined || out.gender !== undefined) && out.pos !== "phrase") out.pos = "noun";
  return out;
}

/** Parse a teacher entry. `pos` (when given) decides whether a form after the comma is a present or a plural. */
export function parseArabicEntry(input: string, pos?: string | null): ParsedEntryAr {
  const text = input.normalize("NFC").replace(/\s+/g, " ").trim();
  const warnings: string[] = [];
  const [main = "", ...rest] = splitTop(text, /[;؛]/);
  const entry: ParsedEntryAr = { ...parseOne(main, warnings, pos), related: [], warnings };
  for (const r of rest) entry.related.push({ ...parseOne(r, warnings), related: [], warnings: [] });
  if (!entry.lemma) warnings.push("empty entry");
  for (const e of [entry, ...entry.related])
    for (const k of Object.keys(e)) if ((e as never)[k] === undefined) delete (e as never)[k];
  return entry;
}
