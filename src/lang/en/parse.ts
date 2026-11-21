// Parsing teacher-style English vocabulary entries ("go, went, gone", "to give up", "colour (US color)",
// "still (she is still asleep)"). "A; B" → B becomes a `related` entry (one level only).

import type { ParsedEntryEn } from "./types";

export const PARTICLES = new Set(
  (
    "up down out off on in over away back along around about through apart aside ahead across by for after into with to at from " +
    "forward behind together of"
  ).split(" "),
);

const POS_MAP: Record<string, string> = {
  n: "noun",
  noun: "noun",
  v: "verb",
  verb: "verb",
  adj: "adjective",
  adjective: "adjective",
  adv: "adverb",
  adverb: "adverb",
  prep: "preposition",
  preposition: "preposition",
  conj: "conjunction",
  conjunction: "conjunction",
  pron: "pronoun",
  pronoun: "pronoun",
  interj: "interjection",
  interjection: "interjection",
  phrasal: "phrasal verb",
  "phrasal verb": "phrasal verb",
  "phr v": "phrasal verb",
  phr: "phrase",
  phrase: "phrase",
  expr: "phrase",
};
const VARIANT_PAREN = /^(?:US|UK|AmE|BrE|also|or)\s*[:=]?\s+(.+)$/i;

function posFromParen(p: string): string | undefined {
  return POS_MAP[p.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim()];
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

type Shape = Omit<ParsedEntryEn, "related" | "warnings">;

function parseOne(text: string, warnings: string[]): Shape {
  const parens: string[] = [];
  const parts = splitTop(text, ",").map((p) =>
    p
      .replace(/\(([^)]*)\)/g, (_, inner: string) => {
        parens.push(inner.trim());
        return " ";
      })
      .replace(/\s+/g, " ")
      .trim(),
  );
  let word = (parts[0] ?? "").normalize("NFC");
  let pos: string | undefined;
  let verb_forms: string | undefined;
  let particle: string | undefined;
  let variants: string[] | undefined;
  let example: string | undefined;
  let explicitPhrasal = false;

  let hasTo = false;
  const tm = /^to\s+(\S.*)$/i.exec(word);
  if (tm) {
    hasTo = true;
    word = tm[1]!;
  }

  for (const p of parens) {
    if (!p) continue;
    const ps = posFromParen(p);
    const vm = VARIANT_PAREN.exec(p);
    if (ps) {
      pos = ps;
      if (ps === "phrasal verb") explicitPhrasal = true;
    } else if (vm) {
      variants = [
        ...(variants ?? []),
        ...vm[1]!
          .split(/\s*(?:\/|,|\bor\b)\s*/i)
          .map((v) => v.trim())
          .filter(Boolean),
      ];
    } else if (!example) example = p;
    else warnings.push(`extra parenthetical dropped: (${p})`);
  }

  if (parts.length === 3 && parts.slice(1).every((f) => /^[\p{L}'/ -]+$/u.test(f))) {
    verb_forms = `${parts[1]}, ${parts[2]}`;
    warnings.push(`read "${parts[1]}, ${parts[2]}" as past and past participle of "${word}"`);
    pos ??= "verb";
  } else if (parts.length > 1) {
    warnings.push(`dropped after "${parts[0]}": ${parts.slice(1).join(", ")}`);
  }

  const tokens = word.split(" ");
  const last = tokens[tokens.length - 1]!.toLowerCase();
  const verbish = hasTo || !!verb_forms || pos === "verb" || explicitPhrasal;
  if (tokens.length >= 2 && verbish && (explicitPhrasal || PARTICLES.has(last))) {
    particle = last;
    if (!explicitPhrasal) warnings.push(`phrasal verb guessed: "${word}", particle "${last}"`);
    else if (!PARTICLES.has(last)) warnings.push(`unusual particle "${last}" in "${word}"`);
    pos = "phrasal verb";
  } else if (verbish) {
    pos ??= "verb";
  } else if (tokens.length > 1 && !pos) {
    pos = "phrase";
    warnings.push(`multi-word entry "${word}" treated as a phrase`);
  }
  if (!word) warnings.push("empty entry");

  const out: Shape = { word };
  if (pos) out.pos = pos;
  if (verb_forms) out.verb_forms = verb_forms;
  if (particle) out.particle = particle;
  if (variants?.length) out.variants = variants;
  if (example) out.example = example;
  return out;
}

export function parseEnglishEntry(text: string): ParsedEntryEn {
  const warnings: string[] = [];
  const segs = splitTop(text.normalize("NFC"), ";");
  const first = parseOne(segs[0] ?? "", warnings);
  const related: ParsedEntryEn[] = segs.slice(1).map((s) => ({ ...parseOne(s, warnings), related: [], warnings: [] }));
  return { ...first, related, warnings };
}
