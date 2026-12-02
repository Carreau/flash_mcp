import {
  type AnswerPartAr,
  type ArGender,
  type ArNote,
  acceptedAnswersAr,
  answerPartsAr,
  checkAnswerAr,
  formKeyAr,
  matchKeyAr,
  normGenderAr,
  normPosAr,
  normRootAr,
  parseArabicEntry,
  phoneticAr,
  sameShapeAr,
} from "../lang/ar";
import { FALLBACK_TZ } from "../model/time";
import { UserError, clean } from "./core";
import { AR_SCHEMA } from "./schema";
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

// The Modern Standard Arabic store (English-speaking learner): WordStore on the ar_* tables.
// Faces ar / meaning (English); identity = pos + the word, harakat optional (كتاب and كِتَاب are
// one noun; عِلْم and عَلَم two); lookup by the folded word (no harakat, alef / hamza / ة / ى
// folded; a leading ال also tried), then an Arabic phonetic key + edit distance (flagged fuzzy).

export const AR_WORD_DIRECTIONS = ["ar>meaning", "meaning>ar"] as const;
export const AR_BASIC_DIRECTIONS = ["front>back", "back>front"] as const;
export const AR_DIRECTIONS = [...AR_WORD_DIRECTIONS, ...AR_BASIC_DIRECTIONS] as const;
export type ArDirection = (typeof AR_DIRECTIONS)[number];
const DEFAULT_AR_WORD_DIRECTIONS: readonly ArDirection[] = ["ar>meaning", "meaning>ar"];
export const AR_ASK_MODES = WORD_ASK_MODES;

interface ArNoteInsert extends BaseNoteInsert {
  lemma: string | null;
  lemma_fold: string | null;
  lemma_phon: string | null;
  form_key: string | null;
  pos: string | null;
  gender: ArGender | null;
  plural: string | null;
  present: string | null;
  root: string | null;
  translit: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}
type ArNoteUpdate = BaseNoteFieldUpdate & Partial<Omit<ArNoteInsert, keyof BaseNoteInsert>>;

/** An Arabic word. `lemma` may be raw teacher text ("كِتَاب ج كُتُب", "كَتَبَ، يَكْتُبُ"), or give `entry`. */
export interface WordInputAr extends WordInputBase<ArDirection> {
  lemma?: string | null;
  pos?: string | null;
  gender?: string | null;
  plural?: string | null;
  present?: string | null;
  root?: string | null;
  translit?: string | null;
}
interface NoteUpdateAr extends NoteUpdateBase {
  lemma?: string;
  pos?: string | null;
  gender?: string | null;
  plural?: string | null;
  present?: string | null;
  root?: string | null;
  translit?: string | null;
}
interface SessionReviewAr extends ReviewInputBase<ArDirection> {
  lemma?: string;
  pos?: string | null;
  gender?: string | null;
  plural?: string | null;
  present?: string | null;
  translit?: string | null;
  parts?: { word?: boolean; plural?: boolean; present?: boolean } | null;
}
interface BulkRowAr extends BulkRowBase {
  lemma?: string | null;
  pos?: string | null;
  gender?: string | null;
  plural?: string | null;
  present?: string | null;
  root?: string | null;
  translit?: string | null;
}
type LookupAr = { lemma: string; pos?: string | null; meaning?: string | null };

// ---------- Arabic rules ----------

/** Direction marks pasted with Arabic text (LRM, RLM, ALM, embeddings, isolates). */
const BIDI = /[\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
const cleanAr = (v: string | null | undefined) => clean(clean(v)?.normalize("NFC").replace(BIDI, "")) ?? null;
const NO_PLURAL = /^([-‐-―−–]+|لا جمع|no plural|sans pluriel)$/i;

function normGender(g: unknown): ArGender | null {
  const v = normGenderAr(clean(g as string | null | undefined));
  if (v === undefined) throw new UserError(`gender must be m or f (got ${JSON.stringify(g)})`);
  return v;
}
/** "-" / "لا جمع" → "–"; else as given. */
function normPlural(p: string | null | undefined): string | null {
  const v = cleanAr(p);
  if (v == null) return null;
  return NO_PLURAL.test(v) ? "–" : v;
}
const normRoot = (r: string | null | undefined) => {
  const v = cleanAr(r);
  return v == null ? null : normRootAr(v) || null;
};

function meaningSet(m: string | null | undefined) {
  return new Set(
    (m ?? "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .split(/[,;/]/)
      .map((x) =>
        x
          .replace(/^\s*(to|the|a|an)\s+/, "")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .filter(Boolean),
  );
}
function meaningOverlaps(a: string | null | undefined, b: string | null | undefined) {
  const x = meaningSet(a);
  for (const y of meaningSet(b)) for (const v of x) if (v === y || v.includes(y) || y.includes(v)) return true;
  return false;
}

/** Full form given after the answer: "كِتَاب ج كُتُب" / "كَتَبَ، يَكْتُبُ". */
function fullForm(n: WordRow) {
  let s = text(n.lemma);
  if (n.plural && n.plural !== "–") s += ` ج ${text(n.plural)}`;
  if (n.present) s += `، ${text(n.present)}`;
  return s;
}
function asArNote(n: WordRow, extra: Rec | null): ArNote {
  return {
    lemma: (n.lemma as string | null) ?? "",
    pos: n.pos as string | null,
    gender: n.gender as ArGender | null,
    plural: n.plural as string | null,
    present: n.present as string | null,
    root: n.root as string | null,
    translit: n.translit as string | null,
    meaning: n.meaning ?? "",
    extra: { alt_meanings: Array.isArray(extra?.alt_meanings) ? (extra.alt_meanings as string[]) : undefined },
  };
}

const pick = (n: WordRow, cols: readonly string[]) => Object.fromEntries(cols.map((c) => [c, n[c] ?? null]));
const WORD_FIELDS = ["lemma", "pos", "gender", "plural", "present", "root", "translit", "meaning"] as const;
const ARTICLE = /^ال(?=\S{2,})/;

export const ARABIC: WordLang<ArDirection> = {
  schema: AR_SCHEMA,
  name: "Arabic",
  wordDirections: AR_WORD_DIRECTIONS,
  basicDirections: AR_BASIC_DIRECTIONS,
  defaultWordDirections: DEFAULT_AR_WORD_DIRECTIONS,
  recognitionDirection: "ar>meaning",
  targetFace: "ar",
  cols: { word: "lemma", fold: "lemma_fold", phon: "lemma_phon", qualifier: "pos" },
  wordFields: WORD_FIELDS,
  bulkWordFields: ["entry", "lemma", "pos", "gender", "plural", "present", "root", "translit"],
  reviewCreateFields: ["lemma", "pos", "gender", "plural", "present", "translit"],
  updateFields: ["gender", "plural", "present", "root", "translit"],
  fillIfEmpty: ["gender", "plural", "present", "root", "translit"],
  searchColumns: ["lemma", "meaning", "plural", "present", "root", "translit", "front", "back", "notes"],
  qualifierMismatch: "pos_mismatch",
  cleanText: cleanAr,
  fold: matchKeyAr,
  matchKey: matchKeyAr,
  phonetic: phoneticAr,
  fuzzyLimit: (fold) => (fold.length >= 8 ? 2 : 1),
  keys: (lemma, pos) => ({
    lemma_fold: matchKeyAr(lemma),
    lemma_phon: phoneticAr(lemma),
    form_key: formKeyAr(lemma, pos),
  }),
  identity: { secondary: "pos", sameCase: sameShapeAr, differs: "harakat differ", qualified: true },
  parseWord(input) {
    const w = input as unknown as WordInputAr;
    const raw = cleanAr(w.entry) ?? cleanAr(w.lemma);
    const meaning = cleanAr(w.meaning);
    if (!raw || !meaning) return null;
    const warnings: string[] = [];
    const looksRaw = !!cleanAr(w.entry) || /[,،;؛()\s]/.test(raw);
    let lemma = raw;
    let pos = normPosAr(w.pos);
    let gender = normGender(w.gender);
    let plural = normPlural(w.plural);
    let present = cleanAr(w.present);
    let root = normRoot(w.root);
    let translit = cleanAr(w.translit);
    const extra: Rec = { ...(w.extra ?? {}) };
    if (looksRaw) {
      const p = parseArabicEntry(raw, pos);
      lemma = p.lemma;
      pos ??= normPosAr(p.pos);
      gender ??= p.gender ?? null;
      plural ??= normPlural(p.plural);
      present ??= p.present ?? null;
      root ??= p.root ?? null;
      translit ??= p.translit ?? null;
      if (p.example && extra.example == null) extra.example = p.example;
      warnings.push(...p.warnings);
      for (const r of p.related)
        warnings.push(`related entry not added: "${r.lemma}" (add it as its own word or phrase)`);
    }
    lemma = lemma.trim();
    if (!lemma) return null;
    if (lemma.length > 200) throw new UserError(`lemma too long: ${lemma.slice(0, 40)}…`);
    pos ??= present ? "verb" : plural || gender ? "noun" : null;
    return {
      word: lemma,
      meaning,
      warnings,
      extra: Object.keys(extra).length ? extra : null,
      fields: { pos, gender, plural, present, root, translit },
    };
  },
  normalizeField(k, v) {
    if (k === "pos") return normPosAr(v as string | null);
    if (k === "gender") return normGender(v);
    if (k === "plural") return normPlural(v as string | null);
    if (k === "root") return normRoot(v as string | null);
    return cleanAr(v as string | null);
  },
  splitQuery: (q, qualifier) => ({ word: q.trim(), qualifier: normPosAr(qualifier) }),
  queryKeys: (lemma) => {
    const k = matchKeyAr(lemma);
    // الكتاب finds كتاب (الآن stays itself too).
    return ARTICLE.test(k) ? [k, k.slice(2)] : [k];
  },
  noteKeys: (n) => [text(n.lemma_fold)],
  meaningOverlaps,
  dueFaces: (n) => ({ ar: n.lemma, meaning: n.meaning }),
  wordInfo: (n) => pick(n, ["lemma", "pos", "gender", "plural", "present", "root", "translit"]),
  afterAnswer: (n) => ({
    full: fullForm(n),
    ...(n.translit ? { translit: n.translit } : {}),
    ...(n.root ? { root: n.root } : {}),
  }),
  presentFaces: (n) => pick(n, WORD_FIELDS),
  briefFaces: (n) => ({ lemma: n.lemma, pos: n.pos ?? null, meaning: n.meaning }),
  lookupExtra: (n) => pick(n, ["gender", "plural", "present", "translit"]),
  accept: (n, face, extra) => acceptedAnswersAr(asArNote(n, extra), face),
  parts: (n, extra) => answerPartsAr(asArNote(n, extra)),
  check: (face, answer, accept, parts) => checkAnswerAr(face, answer, accept, parts as AnswerPartAr[]),
};

/** The Arabic store (ar_* tables). rate, gradeLater, setSchedule, listDecks and stats come from StoreCore. */
export class StoreAr extends WordStore<
  ArDirection,
  ArNoteInsert,
  ArNoteUpdate,
  WordInputAr,
  SessionReviewAr,
  BulkRowAr,
  NoteUpdateAr,
  LookupAr
> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, ARABIC);
  }
}
