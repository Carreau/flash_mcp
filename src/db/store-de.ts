import {
  type AnswerPartDe,
  type DeArticle,
  type DeNote,
  acceptedAnswersDe,
  answerPartsDe,
  checkAnswerDe,
  foldDe,
  formKeyDe,
  isPluralOnly,
  koelnerPhonetik,
  matchKeyDe,
  normPosDe,
  PLURAL_ONLY,
  parseGermanEntry,
  sameCaseDe,
} from "../lang/de";
import { FALLBACK_TZ } from "../model/time";
import { UserError, clean } from "./core";
import { DE_SCHEMA } from "./schema";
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

// The German store: WordStore on the de_* tables with the German adapter
// (lemma/article/plural/... faces, directions de>meaning / meaning>de, identity by
// article + folded lemma, lookup by folded lemma then Kölner Phonetik).

export const DE_WORD_DIRECTIONS = ["de>meaning", "meaning>de"] as const;
export const DE_BASIC_DIRECTIONS = ["front>back", "back>front"] as const;
export const DE_DIRECTIONS = [...DE_WORD_DIRECTIONS, ...DE_BASIC_DIRECTIONS] as const;
export type DeDirection = (typeof DE_DIRECTIONS)[number];
const DEFAULT_DE_WORD_DIRECTIONS: readonly DeDirection[] = ["de>meaning", "meaning>de"];
export const DE_ASK_MODES = WORD_ASK_MODES;

export interface DeNoteInsert extends BaseNoteInsert {
  lemma: string | null;
  lemma_fold: string | null;
  lemma_phon: string | null;
  form_key: string | null;
  article: DeArticle | null;
  plural: string | null;
  pos: string | null;
  verb_forms: string | null;
  separable: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}
type DeNoteUpdate = BaseNoteFieldUpdate & Partial<Omit<DeNoteInsert, keyof BaseNoteInsert>>;

/** A German word. `lemma` may be a raw teacher entry ("der Kuchen, die Kuchen", "auf|stehen"), or give `entry`. */
export interface WordInputDe extends WordInputBase<DeDirection> {
  lemma?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
  /** Plural-only noun (die Ferien, die Eltern): article die, no separate plural form. */
  plural_only?: boolean | string | null;
}
interface NoteUpdateDe extends NoteUpdateBase {
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
}
interface SessionReviewDe extends ReviewInputBase<DeDirection> {
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  parts?: { article?: boolean; word?: boolean; plural?: boolean } | null;
}
interface BulkRowDe extends BulkRowBase {
  plural_only?: boolean | string | null;
  lemma?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
}
type LookupDe = { lemma: string; article?: string | null; pos?: string | null; meaning?: string | null };

// ---------- German rules ----------

const cleanDe = (v: string | null | undefined) => clean(v)?.normalize("NFC") ?? null;
const NO_PLURAL = /^([-‐-―−–]+|kein(e)?\s+(plural|mehrzahl))$/i;
const PLURAL_ONLY_RE = /^(\(?\s*pl(ural)?\.?\s*\)?|nur\s+plural|plural\s+only|plurale?\s*tantum)$/i;
/** CSV / tool flag: true, 1, yes, ja, x. */
const flag = (v: unknown) => v === true || (typeof v === "string" && /^(true|1|yes|ja|x)$/i.test(v.trim()));

/** Meaning parts for loose comparison: "to get, receive (sth)" → {get, receive}. */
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

/** The German face as shown: "der Schlüssel", "die Ferien (pl.)", else the lemma. */
function deFace(n: Rec) {
  const face = n.article ? `${text(n.article)} ${text(n.lemma)}` : text(n.lemma);
  return isPluralOnly(n.plural as string | null) ? `${face} ${PLURAL_ONLY}` : face;
}
/** Full form given after the answer: "der Schlüssel, die Schlüssel" / "backen (er backt, hat gebacken)". */
function fullForm(n: WordRow) {
  let s = deFace(n);
  if (n.plural && !isPluralOnly(n.plural as string)) s += `, ${text(n.plural)}`;
  if (n.verb_forms) s += ` (${text(n.verb_forms)})`;
  return s;
}
function asDeNote(n: WordRow, extra: Rec | null): DeNote {
  return {
    lemma: (n.lemma as string | null) ?? "",
    article: n.article as DeArticle | null,
    plural: n.plural as string | null,
    pos: n.pos as string | null,
    verb_forms: n.verb_forms as string | null,
    separable: n.separable as string | null,
    meaning: n.meaning ?? "",
    extra: { alt_meanings: Array.isArray(extra?.alt_meanings) ? (extra.alt_meanings as string[]) : undefined },
  };
}
function normArticle(a: unknown): DeArticle | null {
  const v = clean(a as string | null | undefined)?.toLowerCase() ?? null;
  if (v == null) return null;
  if (v !== "der" && v !== "die" && v !== "das")
    throw new UserError(`article must be der, die or das (got ${JSON.stringify(a)})`);
  return v;
}
/** "Kuchen" → "die Kuchen" (plural forms are stored with their article); "-"/"kein Plural" → "–". */
function normPlural(p: string | null | undefined): string | null {
  const v = cleanDe(p);
  if (v == null) return null;
  if (NO_PLURAL.test(v)) return "–";
  if (PLURAL_ONLY_RE.test(v)) return PLURAL_ONLY;
  return /^die\s/i.test(v) ? v.replace(/^die/i, "die") : `die ${v}`;
}

const pick = (n: WordRow, cols: readonly string[]) => Object.fromEntries(cols.map((c) => [c, n[c] ?? null]));
const WORD_FIELDS = ["lemma", "article", "plural", "pos", "verb_forms", "separable", "meaning"] as const;

export const GERMAN: WordLang<DeDirection> = {
  schema: DE_SCHEMA,
  name: "German",
  wordDirections: DE_WORD_DIRECTIONS,
  basicDirections: DE_BASIC_DIRECTIONS,
  defaultWordDirections: DEFAULT_DE_WORD_DIRECTIONS,
  recognitionDirection: "de>meaning",
  targetFace: "de",
  cols: { word: "lemma", fold: "lemma_fold", phon: "lemma_phon", qualifier: "article" },
  wordFields: WORD_FIELDS,
  bulkWordFields: ["entry", "lemma", "article", "plural", "plural_only", "pos", "verb_forms", "separable"],
  reviewCreateFields: ["lemma", "article", "plural", "pos"],
  updateFields: ["plural", "pos", "verb_forms", "separable"],
  fillIfEmpty: ["plural"],
  searchColumns: ["lemma", "meaning", "plural", "front", "back", "notes", "verb_forms"],
  qualifierMismatch: "article_mismatch",
  cleanText: cleanDe,
  fold: foldDe,
  matchKey: matchKeyDe,
  phonetic: koelnerPhonetik,
  fuzzyLimit: (fold) => (fold.length >= 8 ? 2 : 1),
  keys: (lemma, article, fields) => ({
    lemma_fold: matchKeyDe(lemma),
    lemma_phon: koelnerPhonetik(lemma),
    form_key: formKeyDe(article, lemma, normPosDe(fields.pos as string | null | undefined)),
  }),
  identity: { secondary: "pos", sameCase: sameCaseDe },
  parseWord(input) {
    const w = input as unknown as WordInputDe;
    const raw = cleanDe(w.entry) ?? cleanDe(w.lemma);
    const meaning = cleanDe(w.meaning);
    if (!raw || !meaning) return null;
    const warnings: string[] = [];
    const looksRaw = !!cleanDe(w.entry) || /[,;|()]/.test(raw) || /^(der|die|das)\s+\p{Lu}/iu.test(raw);
    let lemma = raw;
    let article = normArticle(w.article);
    let plural = w.plural;
    let pos = cleanDe(w.pos);
    let verb_forms = cleanDe(w.verb_forms);
    let separable = cleanDe(w.separable);
    const extra: Rec = { ...(w.extra ?? {}) };
    if (looksRaw) {
      const p = parseGermanEntry(raw);
      lemma = p.lemma;
      article ??= p.article ?? null;
      plural ??= p.plural;
      pos ??= p.pos ?? null;
      verb_forms ??= p.verb_forms ?? null;
      separable ??= p.separable ?? null;
      if (p.example && extra.example == null) extra.example = p.example;
      warnings.push(...p.warnings);
      for (const r of p.related)
        warnings.push(`related entry not added: "${r.lemma}" (add it as its own word or phrase)`);
    }
    lemma = lemma.replace("|", "").trim();
    if (!lemma) return null;
    if (lemma.length > 200) throw new UserError(`lemma too long: ${lemma.slice(0, 40)}…`);
    if (flag(w.plural_only)) {
      article ??= "die";
      plural = PLURAL_ONLY;
    }
    pos = normPosDe(pos ?? (article ? "noun" : null));
    return {
      word: lemma,
      meaning,
      warnings,
      extra: Object.keys(extra).length ? extra : null,
      fields: { article, plural: normPlural(plural), pos, verb_forms, separable },
    };
  },
  normalizeField(k, v) {
    if (k === "article") return normArticle(v);
    if (k === "plural") return normPlural(v as string | null);
    if (k === "pos") return normPosDe(v as string | null);
    const s = cleanDe(v as string | null);
    return k === "lemma" && s ? s.replace("|", "") : s;
  },
  splitQuery(text, qualifier) {
    const parsed = /^(der|die|das)\s+(.+)$/i.exec(text.trim());
    const article = clean(qualifier)?.toLowerCase() ?? parsed?.[1]?.toLowerCase() ?? null;
    return { word: (parsed ? parsed[2]! : text).replace("|", ""), qualifier: article };
  },
  queryKeys: (lemma) => [matchKeyDe(lemma)],
  noteKeys: (n) => [text(n.lemma_fold)],
  meaningOverlaps,
  dueFaces: (n) => ({ de: deFace(n), meaning: n.meaning }),
  wordInfo: (n) => pick(n, ["lemma", "article", "plural", "pos", "verb_forms", "separable"]),
  afterAnswer: (n) => ({ full: fullForm(n) }),
  presentFaces: (n) => pick(n, WORD_FIELDS),
  briefFaces: (n) => ({ lemma: n.lemma, article: n.article, pos: n.pos ?? null, meaning: n.meaning }),
  lookupExtra: (n) => ({ plural: n.plural, pos: n.pos }),
  accept: (n, face, extra) => acceptedAnswersDe(asDeNote(n, extra), face),
  parts: (n, extra) => answerPartsDe(asDeNote(n, extra)),
  check: (face, answer, accept, parts) =>
    checkAnswerDe(face, answer, accept, { spelling: "strict", parts: parts as AnswerPartDe[] }),
};

/** The German store (de_* tables). rate, gradeLater, setSchedule, listDecks and stats come from StoreCore. */
export class StoreDe extends WordStore<
  DeDirection,
  DeNoteInsert,
  DeNoteUpdate,
  WordInputDe,
  SessionReviewDe,
  BulkRowDe,
  NoteUpdateDe,
  LookupDe
> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, GERMAN);
  }
}
