import { checkAnswerEn } from "../lang/en/answers";
import { foldFr, meaningPartsFr } from "../lang/en/fr";
import {
  type AnswerPartPt,
  type PtArticle,
  type PtNote,
  acceptedAnswersPt,
  answerPartsPt,
  checkAnswerPt,
  definiteArticle,
  foldPt,
  formKeyPt,
  matchKeyPt,
  normPosPt,
  parsePortugueseEntry,
  phoneticPt,
  pluralArticle,
  sameShapePt,
} from "../lang/pt";
import { FALLBACK_TZ } from "../model/time";
import { UserError, clean } from "./core";
import { PT_SCHEMA } from "./schema";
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

// The Brazilian Portuguese store (French-speaking learner): WordStore on the pt_* tables.
// Faces pt / meaning (French); identity = gender article + lemma for nouns (o capital /
// a capital), else lemma + pos; lookup by the accent-free folded lemma, then a Portuguese
// phonetic key + edit distance (flagged fuzzy).

export const PT_WORD_DIRECTIONS = ["pt>meaning", "meaning>pt"] as const;
export const PT_BASIC_DIRECTIONS = ["front>back", "back>front"] as const;
export const PT_DIRECTIONS = [...PT_WORD_DIRECTIONS, ...PT_BASIC_DIRECTIONS] as const;
export type PtDirection = (typeof PT_DIRECTIONS)[number];
const DEFAULT_PT_WORD_DIRECTIONS: readonly PtDirection[] = ["pt>meaning", "meaning>pt"];
export const PT_ASK_MODES = WORD_ASK_MODES;

interface PtNoteInsert extends BaseNoteInsert {
  lemma: string | null;
  lemma_fold: string | null;
  lemma_phon: string | null;
  form_key: string | null;
  article: PtArticle | null;
  plural: string | null;
  pos: string | null;
  verb_forms: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}
type PtNoteUpdate = BaseNoteFieldUpdate & Partial<Omit<PtNoteInsert, keyof BaseNoteInsert>>;

/** A Portuguese word. `lemma` may be raw teacher text ("o pão, os pães", "fazer (fiz, feito)"), or give `entry`. */
export interface WordInputPt extends WordInputBase<PtDirection> {
  lemma?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
}
interface NoteUpdatePt extends NoteUpdateBase {
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
}
interface SessionReviewPt extends ReviewInputBase<PtDirection> {
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  parts?: { article?: boolean; word?: boolean; plural?: boolean } | null;
}
interface BulkRowPt extends BulkRowBase {
  lemma?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
}
type LookupPt = { lemma: string; article?: string | null; pos?: string | null; meaning?: string | null };

// ---------- Portuguese rules ----------

const cleanPt = (v: string | null | undefined) => clean(v)?.normalize("NFC") ?? null;
const NO_PLURAL = /^([-‐-―−–]+|sem\s+plural|sans\s+pluriel|no\s+plural)$/i;

function normArticle(a: unknown): PtArticle | null {
  const v = clean(a as string | null | undefined)?.toLowerCase() ?? null;
  if (v == null) return null;
  if (["m", "masc", "masculino", "masculin"].includes(v.replace(/\.$/, ""))) return "o";
  if (["f", "fem", "feminino", "féminin", "feminin"].includes(v.replace(/\.$/, ""))) return "a";
  if (!/^(o|a|os|as|um|uma|uns|umas)$/.test(v))
    throw new UserError(`article must be o, a, os or as (got ${JSON.stringify(a)})`);
  return definiteArticle(v);
}
/** "gatos" → "os gatos" (with the article's gender; kept bare when the gender is unknown); "-"/"sem plural" → "–". */
function normPlural(p: string | null | undefined, article: PtArticle | null): string | null {
  const v = cleanPt(p);
  if (v == null) return null;
  if (NO_PLURAL.test(v)) return "–";
  const m = /^(os|as)\s+(.+)$/i.exec(v);
  if (m) return `${m[1]!.toLowerCase()} ${m[2]!}`;
  return article ? `${pluralArticle(article)} ${v}` : v;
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

/** The Portuguese face as shown: "o gato", "os óculos", else the lemma. */
const ptFace = (n: Rec) => (n.article ? `${text(n.article)} ${text(n.lemma)}` : text(n.lemma));
/** "pães" → "os pães" (a plural stored without its article by update_note); "–" stays. */
function withPluralArticle(plural: string, article: PtArticle | null): string {
  if (!article || plural === "–" || /^(os|as)\s/i.test(plural)) return plural;
  return `${pluralArticle(article)} ${plural}`;
}
/** Full form given after the answer: "o pão, os pães" / "fazer (fiz, feito)". */
function fullForm(n: WordRow) {
  let s = ptFace(n);
  if (n.plural) s += `, ${withPluralArticle(text(n.plural), n.article as PtArticle | null)}`;
  if (n.verb_forms) s += ` (${text(n.verb_forms)})`;
  return s;
}
function asPtNote(n: WordRow, extra: Rec | null): PtNote {
  return {
    lemma: (n.lemma as string | null) ?? "",
    article: n.article as PtArticle | null,
    plural: n.plural as string | null,
    pos: n.pos as string | null,
    verb_forms: n.verb_forms as string | null,
    meaning: n.meaning ?? "",
    extra: { alt_meanings: Array.isArray(extra?.alt_meanings) ? (extra.alt_meanings as string[]) : undefined },
  };
}

const pick = (n: WordRow, cols: readonly string[]) => Object.fromEntries(cols.map((c) => [c, n[c] ?? null]));
const WORD_FIELDS = ["lemma", "article", "plural", "pos", "verb_forms", "meaning"] as const;

const PORTUGUESE: WordLang<PtDirection> = {
  schema: PT_SCHEMA,
  name: "Portuguese",
  wordDirections: PT_WORD_DIRECTIONS,
  basicDirections: PT_BASIC_DIRECTIONS,
  defaultWordDirections: DEFAULT_PT_WORD_DIRECTIONS,
  recognitionDirection: "pt>meaning",
  targetFace: "pt",
  cols: { word: "lemma", fold: "lemma_fold", phon: "lemma_phon", qualifier: "article" },
  wordFields: WORD_FIELDS,
  bulkWordFields: ["entry", "lemma", "article", "plural", "pos", "verb_forms"],
  reviewCreateFields: ["lemma", "article", "plural", "pos"],
  updateFields: ["plural", "pos", "verb_forms"],
  fillIfEmpty: ["plural", "verb_forms"],
  searchColumns: ["lemma", "meaning", "plural", "front", "back", "notes", "verb_forms"],
  qualifierMismatch: "article_mismatch",
  cleanText: cleanPt,
  fold: foldPt,
  matchKey: matchKeyPt,
  phonetic: (s) => phoneticPt(matchKeyPt(s)),
  fuzzyLimit: (fold) => (fold.length >= 8 ? 2 : 1),
  keys: (lemma, article, fields) => ({
    lemma_fold: matchKeyPt(lemma),
    lemma_phon: phoneticPt(matchKeyPt(lemma)),
    form_key: formKeyPt(article, lemma, normPosPt(fields.pos as string | null | undefined)),
  }),
  identity: { secondary: "pos", sameCase: sameShapePt },
  parseWord(input) {
    const w = input as unknown as WordInputPt;
    const raw = cleanPt(w.entry) ?? cleanPt(w.lemma);
    const meaning = cleanPt(w.meaning);
    if (!raw || !meaning) return null;
    const warnings: string[] = [];
    const looksRaw = !!cleanPt(w.entry) || /[,;()]/.test(raw) || /^(o|a|os|as|um|uma|uns|umas)\s+\S/i.test(raw);
    let lemma = raw;
    let article = normArticle(w.article);
    let plural = cleanPt(w.plural);
    let pos = cleanPt(w.pos);
    let verb_forms = cleanPt(w.verb_forms);
    const extra: Rec = { ...(w.extra ?? {}) };
    // pos given and not a noun, or article: null → not a noun: "a partir de" (phrase), "a pé".
    const notNoun = (pos != null && normPosPt(pos) !== "noun") || w.article === null;
    if (looksRaw) {
      const p = parsePortugueseEntry(raw);
      if (notNoun && p.article) {
        lemma = raw
          .replace(/\([^)]*\)/g, " ")
          .split(/[,;]/)[0]!
          .replace(/\s+/g, " ")
          .trim();
        p.plural = undefined;
        p.pos = undefined;
      } else {
        lemma = p.lemma;
        // An explicit article wins; a parsed one only when none was given and the text started with one.
        article ??= p.article ?? null;
      }
      plural ??= p.plural ?? null;
      pos ??= p.pos ?? null;
      verb_forms ??= p.verb_forms ?? null;
      if (p.example && extra.example == null) extra.example = p.example;
      warnings.push(...p.warnings);
      for (const r of p.related)
        warnings.push(`related entry not added: "${r.lemma}" (add it as its own word or phrase)`);
    }
    lemma = lemma.trim();
    if (!lemma) return null;
    if (lemma.length > 200) throw new UserError(`lemma too long: ${lemma.slice(0, 40)}…`);
    pos = normPosPt(pos ?? (article ? "noun" : verb_forms ? "verb" : null));
    return {
      word: lemma,
      meaning,
      warnings,
      extra: Object.keys(extra).length ? extra : null,
      fields: { article, plural: normPlural(plural, article), pos, verb_forms },
    };
  },
  normalizeField(k, v) {
    if (k === "article") return normArticle(v);
    // The article is not known here: a bare plural is stored as given.
    if (k === "plural") return normPlural(v as string | null, null);
    if (k === "pos") return normPosPt(v as string | null);
    return cleanPt(v as string | null);
  },
  splitQuery(q, qualifier) {
    const parsed = /^(o|a|os|as|um|uma|uns|umas)\s+(.+)$/i.exec(q.trim());
    let article: PtArticle | null = null;
    try {
      article = normArticle(qualifier) ?? (parsed ? definiteArticle(parsed[1]!) : null);
    } catch {
      article = parsed ? definiteArticle(parsed[1]!) : null;
    }
    return { word: parsed ? parsed[2]! : q, qualifier: article };
  },
  queryKeys: (lemma) => [matchKeyPt(lemma)],
  noteKeys: (n) => [text(n.lemma_fold)],
  meaningOverlaps,
  dueFaces: (n) => ({ pt: ptFace(n), meaning: n.meaning }),
  wordInfo: (n) => pick(n, ["lemma", "article", "plural", "pos", "verb_forms"]),
  afterAnswer: (n) => ({ full: fullForm(n) }),
  presentFaces: (n) => pick(n, WORD_FIELDS),
  briefFaces: (n) => ({ lemma: n.lemma, article: n.article, pos: n.pos ?? null, meaning: n.meaning }),
  lookupExtra: (n) => ({ plural: n.plural, pos: n.pos }),
  accept: (n, face, extra) => acceptedAnswersPt(asPtNote(n, extra), face),
  parts: (n, extra) => answerPartsPt(asPtNote(n, extra)),
  check: (face, answer, accept, parts) =>
    face === "meaning"
      ? checkAnswerEn("meaning", answer, accept, { spelling: "strict" })
      : checkAnswerPt(face, answer, accept, { spelling: "strict", parts: parts as AnswerPartPt[] }),
};

/** The Portuguese store (pt_* tables). rate, gradeLater, setSchedule, listDecks and stats come from StoreCore. */
export class StorePt extends WordStore<
  PtDirection,
  PtNoteInsert,
  PtNoteUpdate,
  WordInputPt,
  SessionReviewPt,
  BulkRowPt,
  NoteUpdatePt,
  LookupPt
> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, PORTUGUESE);
  }
}
