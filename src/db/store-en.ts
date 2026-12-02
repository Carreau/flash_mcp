import {
  type AnswerPartEn,
  type EnNote,
  acceptedAnswersEn,
  answerPartsEn,
  checkAnswerEn,
  foldEn,
  foldFr,
  formKeyEn,
  matchKeyEn,
  meaningPartsFr,
  parseEnglishEntry,
  spellingVariantsEn,
} from "../lang/en";
import { splitTags } from "../model/csv";
import { FALLBACK_TZ } from "../model/time";
import { UserError, clean, parseJson } from "./core";
import { EN_SCHEMA } from "./schema";
import type { BaseNoteFieldUpdate, BaseNoteInsert } from "./writes";
import {
  type BulkRowBase,
  type NoteUpdateBase,
  type Rec,
  type ReviewInputBase,
  WORD_ASK_MODES,
  type WordInputBase,
  type WordLang,
  type WordRow,
  WordStore,
  text,
} from "./store-word";

// The English store (French-speaking learner): WordStore on the en_* tables with the
// English adapter. Faces en / meaning (French); identity = folded word + part of speech
// (record (noun) / record (verb) are two notes); lookup by folded word or UK/US spelling
// variant, then a compact English phonetic key + edit distance (flagged fuzzy).

export const EN_WORD_DIRECTIONS = ["en>meaning", "meaning>en"] as const;
export const EN_BASIC_DIRECTIONS = ["front>back", "back>front"] as const;
export const EN_DIRECTIONS = [...EN_WORD_DIRECTIONS, ...EN_BASIC_DIRECTIONS] as const;
export type EnDirection = (typeof EN_DIRECTIONS)[number];
const DEFAULT_EN_WORD_DIRECTIONS: readonly EnDirection[] = ["en>meaning", "meaning>en"];
export const EN_ASK_MODES = WORD_ASK_MODES;

interface EnNoteInsert extends BaseNoteInsert {
  word: string | null;
  word_fold: string | null;
  word_phon: string | null;
  form_key: string | null;
  pos: string | null;
  ipa: string | null;
  verb_forms: string | null;
  particle: string | null;
  /** JSON array */
  variants: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}
type EnNoteUpdate = BaseNoteFieldUpdate & Partial<Omit<EnNoteInsert, keyof BaseNoteInsert>>;

/** An English word. `word` may be raw teacher text ("go, went, gone", "give up (phrasal)", "colour (US color)"), or give `entry`. */
export interface WordInputEn extends WordInputBase<EnDirection> {
  word?: string | null;
  pos?: string | null;
  ipa?: string | null;
  verb_forms?: string | null;
  particle?: string | null;
  variants?: string[] | string | null;
}
interface NoteUpdateEn extends NoteUpdateBase {
  word?: string;
  pos?: string | null;
  ipa?: string | null;
  verb_forms?: string | null;
  particle?: string | null;
  variants?: string[] | null;
}
interface SessionReviewEn extends ReviewInputBase<EnDirection> {
  word?: string;
  pos?: string | null;
  verb_forms?: string | null;
  parts?: { word?: boolean; past?: boolean; participle?: boolean } | null;
}
interface BulkRowEn extends BulkRowBase {
  word?: string | null;
  pos?: string | null;
  ipa?: string | null;
  verb_forms?: string | null;
  particle?: string | null;
  variants?: string[] | string | null;
}
type LookupEn = { word: string; pos?: string | null; meaning?: string | null };

// ---------- phonetic key ----------

/**
 * Compact English phonetic key (a Metaphone subset): silent initial letters (kn, gn, wr, ps),
 * ph→f, ck/q/hard c→k, soft c→s, soft g→j, sh/ch→X, th→0, silent gh, v→f, z→s; vowels dropped
 * after the first letter, h/w/y kept only before a vowel, repeats collapsed.
 * Only used together with a small edit distance, so collisions (cat/cut) don't match on their own.
 */
export function phoneticEn(s: string): string {
  let w = s.toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w
    .replace(/^(kn|gn|pn|wr|ps)/, (m) => m[1]!)
    .replace(/^x/, "s")
    .replace(/^wh/, "w")
    .replace(/mb$/, "m")
    .replace(/ph/g, "f")
    .replace(/tch/g, "ch")
    .replace(/sch/g, "sk")
    .replace(/(sh|ch)/g, "X")
    .replace(/th/g, "0")
    .replace(/gh(?![aeiou])/g, "")
    .replace(/dg(?=[eiy])/g, "j")
    .replace(/ck/g, "k")
    .replace(/q/g, "k")
    .replace(/x/g, "ks")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/z/g, "s")
    .replace(/v/g, "f")
    .replace(/[hwy](?![aeiou])/g, "");
  const head = /^[aeiouy]/.test(w) ? "A" : w[0]!;
  const tail = w.slice(1).replace(/[aeiouy]/g, "");
  return (head + tail).replace(/(.)\1+/g, "$1").toUpperCase();
}

// ---------- English rules ----------

const cleanEn = (v: string | null | undefined) => clean(v)?.normalize("NFC") ?? null;

const POS: Record<string, string> = {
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
  expression: "phrase",
};
/** "n." / "Noun" → "noun"; unknown values lowercased as given. */
function normPos(p: unknown): string | null {
  const v = clean(p as string | null | undefined)
    ?.toLowerCase()
    .replace(/\./g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!v) return null;
  return POS[v] ?? v;
}
function variantList(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : typeof v === "string" ? splitTags(v) : [];
  return [...new Set(list.map((x) => x.normalize("NFC").trim()).filter(Boolean))];
}
function storedVariants(n: WordRow): string[] {
  return variantList(parseJson<unknown>((n.variants as string | null) ?? null, null));
}

function meaningSet(m: string | null | undefined) {
  return new Set(
    meaningPartsFr(m ?? "")
      .map(foldFr)
      .filter(Boolean),
  );
}
function meaningOverlaps(a: string | null | undefined, b: string | null | undefined) {
  const x = meaningSet(a);
  for (const y of meaningSet(b)) for (const v of x) if (v === y || v.includes(y) || y.includes(v)) return true;
  return false;
}

/** Full form given after the answer: "go, went, gone", else the word. */
function fullForm(n: WordRow) {
  return n.verb_forms ? `${text(n.word)}, ${text(n.verb_forms)}` : text(n.word);
}
/** The note for src/lang/en, with the UK/US spellings of the word added to its variants (primary spelling stays first). */
function asEnNote(n: WordRow, extra: Rec | null): EnNote {
  const word = (n.word as string | null) ?? "";
  return {
    word,
    pos: n.pos as string | null,
    ipa: n.ipa as string | null,
    verb_forms: n.verb_forms as string | null,
    particle: n.particle as string | null,
    variants: [...new Set([...storedVariants(n), ...spellingVariantsEn(word)])],
    meaning: n.meaning ?? "",
    extra: { alt_meanings: Array.isArray(extra?.alt_meanings) ? (extra.alt_meanings as string[]) : undefined },
  };
}

const WORD_FIELDS = ["word", "pos", "ipa", "verb_forms", "particle", "variants", "meaning"] as const;
const PAREN_POS = /\s*\(([^)]*)\)\s*$/;

export const ENGLISH: WordLang<EnDirection> = {
  schema: EN_SCHEMA,
  name: "English",
  wordDirections: EN_WORD_DIRECTIONS,
  basicDirections: EN_BASIC_DIRECTIONS,
  defaultWordDirections: DEFAULT_EN_WORD_DIRECTIONS,
  recognitionDirection: "en>meaning",
  targetFace: "en",
  cols: { word: "word", fold: "word_fold", phon: "word_phon", qualifier: "pos", variants: "variants" },
  wordFields: WORD_FIELDS,
  bulkWordFields: ["entry", "word", "pos", "ipa", "verb_forms", "particle", "variants"],
  reviewCreateFields: ["word", "pos", "verb_forms"],
  updateFields: ["ipa", "verb_forms", "particle", "variants"],
  fillIfEmpty: ["ipa", "verb_forms", "particle", "variants"],
  searchColumns: ["word", "meaning", "verb_forms", "variants", "front", "back", "notes"],
  qualifierMismatch: "pos_mismatch",
  cleanText: cleanEn,
  fold: (s) => foldEn(s),
  matchKey: matchKeyEn,
  phonetic: (s) => phoneticEn(matchKeyEn(s)),
  fuzzyLimit: (fold) => (fold.length >= 6 ? 2 : 1),
  keys: (word, pos) => ({
    word_fold: matchKeyEn(word),
    word_phon: phoneticEn(matchKeyEn(word)),
    form_key: formKeyEn(word, pos),
  }),
  parseWord(input) {
    const w = input as unknown as WordInputEn;
    const raw = cleanEn(w.entry) ?? cleanEn(w.word);
    const meaning = cleanEn(w.meaning);
    if (!raw || !meaning) return null;
    const warnings: string[] = [];
    const looksRaw = !!cleanEn(w.entry) || /[,;()]/.test(raw) || /^to\s/i.test(raw) || /\s/.test(raw);
    let word = raw;
    let pos = normPos(w.pos);
    let verb_forms = cleanEn(w.verb_forms);
    let particle = cleanEn(w.particle);
    let variants = variantList(w.variants);
    const extra: Rec = { ...(w.extra ?? {}) };
    if (looksRaw) {
      const p = parseEnglishEntry(raw);
      word = p.word;
      pos ??= normPos(p.pos);
      verb_forms ??= p.verb_forms ?? null;
      particle ??= p.particle ?? null;
      variants = [...new Set([...variants, ...(p.variants ?? [])])];
      if (p.example && extra.example == null) extra.example = p.example;
      warnings.push(...p.warnings);
      for (const r of p.related)
        warnings.push(`related entry not added: "${r.word}" (add it as its own word or phrase)`);
    }
    word = word.trim();
    if (!word) return null;
    if (word.length > 200) throw new UserError(`word too long: ${word.slice(0, 40)}…`);
    if (verb_forms && !pos) pos = "verb";
    return {
      word,
      meaning,
      warnings,
      extra: Object.keys(extra).length ? extra : null,
      fields: {
        pos,
        ipa: cleanEn(w.ipa),
        verb_forms,
        particle,
        variants: variants.length ? JSON.stringify(variants) : null,
      },
    };
  },
  normalizeField(k, v) {
    if (k === "pos") return normPos(v);
    if (k === "variants") {
      const list = variantList(v);
      return list.length ? JSON.stringify(list) : null;
    }
    return cleanEn(v as string | null);
  },
  splitQuery(text, qualifier) {
    let word = text.trim();
    let inline: string | null = null;
    const m = PAREN_POS.exec(word);
    if (m && normPos(m[1]) && Object.values(POS).includes(normPos(m[1])!)) {
      inline = normPos(m[1]);
      word = word.slice(0, m.index).trim();
    }
    return { word: word.replace(/^to\s+(?=\S)/i, ""), qualifier: normPos(qualifier) ?? inline };
  },
  queryKeys: (word) => {
    const k = matchKeyEn(word);
    return [k, ...spellingVariantsEn(k)];
  },
  noteKeys: (n) => [text(n.word_fold), ...storedVariants(n).map(matchKeyEn)],
  meaningOverlaps,
  dueFaces: (n) => ({ en: n.word, meaning: n.meaning }),
  wordInfo: (n) => ({
    word: n.word,
    pos: n.pos ?? null,
    ipa: n.ipa ?? null,
    verb_forms: n.verb_forms ?? null,
    particle: n.particle ?? null,
    variants: storedVariants(n),
  }),
  afterAnswer: (n) => ({
    full: fullForm(n),
    ...(n.ipa ? { ipa: n.ipa } : {}),
    ...(n.verb_forms ? { verb_forms: n.verb_forms } : {}),
  }),
  presentFaces: (n) => ({
    word: n.word,
    pos: n.pos ?? null,
    ipa: n.ipa ?? null,
    verb_forms: n.verb_forms ?? null,
    particle: n.particle ?? null,
    variants: storedVariants(n),
    meaning: n.meaning,
  }),
  briefFaces: (n) => ({ word: n.word, pos: n.pos ?? null, meaning: n.meaning }),
  lookupExtra: (n) => ({ ipa: n.ipa ?? null, verb_forms: n.verb_forms ?? null, variants: storedVariants(n) }),
  accept: (n, face, extra) => acceptedAnswersEn(asEnNote(n, extra), face === "en" ? "en" : "meaning"),
  parts: (n, extra) => answerPartsEn(asEnNote(n, extra)),
  check: (face, answer, accept, parts) =>
    checkAnswerEn(face === "en" ? "en" : "meaning", answer, accept, {
      spelling: "strict",
      parts: parts as AnswerPartEn[],
    }),
};

/** The English store (en_* tables). rate, gradeLater, setSchedule, listDecks and stats come from StoreCore. */
export class StoreEn extends WordStore<
  EnDirection,
  EnNoteInsert,
  EnNoteUpdate,
  WordInputEn,
  SessionReviewEn,
  BulkRowEn,
  NoteUpdateEn,
  LookupEn
> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, ENGLISH);
  }
}
