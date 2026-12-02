import { csvObjects, splitTags } from "../model/csv";
import { checkAnswer, levenshtein } from "../model/grading";
import { matchContains } from "../model/match";
import {
  RATINGS,
  RATING_NAMES,
  type RatingName,
  STATE_NAMES,
  type SchedState,
  emptyState,
  retrievability,
} from "../model/scheduler";
import {
  type BrowseOptions,
  type SqlPart,
  type CoreCardRow,
  type DeckInfo as CoreDeckInfo,
  FIELD_MAX,
  type ReviewSource,
  type ScheduleArg,
  type SeenResolution,
  StoreCore,
  UserError,
  clean,
  dedupe,
  groupBy,
  intervalDays,
  iso,
  parseJson,
  round2,
  type EntryProblem,
  type NudgeInput,
  type NudgeNoteMatch,
  type NewToday,
  activeCardDirections,
  dryRunSessionEnd,
  nudgeOutcome,
  basicDirections,
  newBasicDirections,
  NEW_ORDERS,
  type NewOrder,
} from "./core";
import type { TeachingInput } from "./teaching";
import { unwrapParens } from "../model/parens";
import type { LanguageSchema } from "./schema";
import type { BaseNoteFieldUpdate, BaseNoteInsert, Writes as CoreWrites } from "./writes";

// Shared store for "word languages" (German, English, ...): word notes with one written
// form (a lemma) plus grammar columns, and basic front/back notes. Everything that only
// differs by column names or language rules goes through a small WordLang adapter:
// parsing, identity/match keys, the qualifier that keeps homographs apart (de: article,
// en: part of speech), prompt faces, accept lists and parts. See docs/store-core.md.

export type Rec = Record<string, unknown>;
/** A text column of an untyped row: strings and numbers as text, anything else (null, objects) as "". */
export const text = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
export type NoteType = "word" | "basic";
export type OnConflict = "skip" | "update" | "merge";
export type AskMode = "grouped" | "single";
export const WORD_ASK_MODES = ["grouped", "single"] as const;

/** A note row of a word language: the shared columns plus the language's face columns. */
export type WordRow = BaseNoteInsert & {
  meaning: string | null;
  front: string | null;
  back: string | null;
  form_key: string | null;
  created_at: number;
  updated_at: number;
  [col: string]: unknown;
};
export type WordRowWithDeck = WordRow & { deck_name: string };

/** One separately graded part of an answer (de: article/word/plural, en: word/past/participle). */
interface AnswerPart {
  name: string;
  accept: string[];
}

/** What a language adapter's parseWord returns. */
interface ParsedWordFields {
  /** The written form stored in cols.word ("Schlüssel", "give up"). */
  word: string;
  /** Other face columns to store (qualifier, plural, pos, ...); not the keys, word or meaning. */
  fields: Rec;
  meaning: string;
  extra: Rec | null;
  warnings: string[];
}

/**
 * Everything language-specific in a word store. Column names are those of the language's
 * notes table (and, for input objects, the matching tool field names).
 */
export interface WordLang<D extends string> {
  schema: LanguageSchema;
  /** "German": used in messages. */
  name: string;
  wordDirections: readonly D[];
  basicDirections: readonly D[];
  defaultWordDirections: readonly D[];
  /** Direction that receives an imported schedule ("de>meaning"). */
  recognitionDirection: D;
  /** Face name of the written word in directions and prompts ("de", "en"). */
  targetFace: string;
  cols: {
    /** written form ("lemma", "word"); also the input field name */
    word: string;
    /** match key column (folded word) */
    fold: string;
    /** phonetic key column */
    phon: string;
    /** column that keeps homographs apart and is part of form_key ("article", "pos") */
    qualifier: string;
    /** JSON array column of alternative spellings, also matched (en: variants) */
    variants?: string;
  };
  /** Editable word columns (update_note), including word, qualifier and meaning. */
  wordFields: readonly string[];
  /** Input fields copied from a bulk row into a word input (besides meaning/notes/trap). */
  bulkWordFields: readonly string[];
  /** Input fields copied from a content review when the word is created (besides meaning/notes/trap/tags). */
  reviewCreateFields: readonly string[];
  /** Fields set on an existing word by on_conflict "update" (besides meaning) when given. */
  updateFields: readonly string[];
  /** Fields filled on an existing word by on_conflict "merge" when empty. */
  fillIfEmpty: readonly string[];
  /** Columns searched with LIKE by search_notes (besides the fold column). */
  searchColumns: readonly string[];
  /** Key for "<qualifier> mismatch" flags ("article_mismatch"). */
  qualifierMismatch: string;

  /** NFC + trim; null when empty. */
  cleanText(v: string | null | undefined): string | null;
  /** Fold for comparing basic notes (case, accents as the language sees them). */
  fold(s: string): string;
  /** Match key of a written form (stored in cols.fold). */
  matchKey(s: string): string;
  /** Phonetic key (stored in cols.phon); "" when none. */
  phonetic(s: string): string;
  /** Max edit distance for a phonetic hit to count, given the folded query. */
  fuzzyLimit(fold: string): number;
  /** Key columns (fold, phon, form_key) for a word + qualifier (+ the other parsed fields, e.g. pos). */
  keys(word: string, qualifier: string | null, fields: Rec): Rec;
  /**
   * Extra identity rules for a word given without a qualifier (de: no article).
   * Absent: the single note with the same folded word matches.
   */
  identity?: {
    /** Column that also tells homographs apart when both sides have it (de: "pos": sein verb / sein possessive). */
    secondary: string;
    /** Same word shape (de: same capitalization, so "morgen" is never "der Morgen"). */
    sameCase(a: string, b: string): boolean;
    /** Why a shape mismatch is another word, in warnings (default "capitalization differs"). */
    differs?: string;
    /**
     * Also apply these rules when the qualifier is given, among notes with the same qualifier or
     * none (ar: the qualifier is pos and harakat are optional, so كتاب and كِتَاب are one noun).
     */
    qualified?: boolean;
  };
  /** Parse a word input (raw teacher text allowed). null when word or meaning is missing. Throws UserError. */
  parseWord(input: Rec): ParsedWordFields | null;
  /** Normalise one editable field for update_note (throws UserError on a bad value). */
  normalizeField(field: string, value: unknown): string | null;
  /** A lookup/review query: split an inline qualifier ("die See", "record (n.)") and normalise a given one (never throws). */
  splitQuery(text: string, qualifier?: string | null): { word: string; qualifier: string | null };
  /** Folded keys a query matches exactly (the word, its spelling variants). */
  queryKeys(word: string): string[];
  /** Folded keys a note matches exactly (its fold column, its variants). */
  noteKeys(n: WordRow): string[];
  /** Do two meanings share an alternative (narrows several hits; a different meaning means another word)? */
  meaningOverlaps(a: string | null | undefined, b: string | null | undefined): boolean;

  /** get_due / pending faces of a word note ({de: "der Schlüssel", meaning}). */
  dueFaces(n: WordRow): Rec;
  /** get_due `word` block. */
  wordInfo(n: WordRow): Rec;
  /** after_answer additions for a word ({full}). */
  afterAnswer(n: WordRow): Rec;
  /** Note faces in note listings (search, get_note). */
  presentFaces(n: WordRow): Rec;
  /** Identifying faces in short listings ({lemma, article, meaning}). */
  briefFaces(n: WordRow): Rec;
  /** Extra fields of a found word in lookup ({plural, pos}). */
  lookupExtra(n: WordRow): Rec;
  /** Accept list for the face asked of a word note. */
  accept(n: WordRow, face: string, extra: Rec | null): string[];
  /** Parts of the targetFace answer ([] = none). */
  parts(n: WordRow, extra: Rec | null): AnswerPart[];
  /** Judge a typed answer to `face` of a word note (web UI). `parts` is [] unless face is targetFace. */
  check(face: string, answer: string, accept: string[], parts: AnswerPart[]): WordVerdict;
}

/** A typed answer judged by the language rules. */
interface WordVerdict {
  correct: boolean;
  /** Not right, but only a part (article, past form) was off, or a near-miss spelling. */
  close: boolean;
  warnings: string[];
  parts?: Record<string, boolean>;
}

type CardRow<D extends string> = CoreCardRow<D>;
type DeckInfo<D extends string> = CoreDeckInfo<D>;

export interface BasicInput {
  front: string;
  back: string;
  accept?: string[] | null;
  reversible?: boolean;
  /** Directions for a new note (front>back / back>front); overrides reversible and the deck default. */
  directions?: string[] | null;
  notes?: string | null;
  trap?: string | null;
  tags?: string[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  schedule?: ScheduleArg | null;
}

/** Shared parts of a word input (the language adds its own fields). */
export interface WordInputBase<D extends string> {
  entry?: string | null;
  meaning: string;
  notes?: string | null;
  trap?: string | null;
  tags?: string[];
  directions?: D[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  schedule?: ScheduleArg | null;
}

export interface ReviewInputBase<D extends string> {
  card_id?: string;
  deck?: string;
  meaning?: string;
  front?: string;
  back?: string;
  /** A basic note whose front / back contains this text (case and spaces ignored). */
  front_contains?: string;
  back_contains?: string;
  direction?: D;
  rating: RatingName;
  reviewed_at?: string | number;
  answer?: string | null;
  source?: ReviewSource;
  notes?: string | null;
  trap?: string | null;
  tags?: string[];
  verified?: boolean;
  early?: boolean;
  feedback?: string | null;
  parts?: Record<string, boolean> | null;
}

/** session_end's body (WordStore.sessionEnd / sessionEndDryRun). */
export interface SessionEndBody<WI, RI> extends TeachingInput {
  /** Nudges applied in the same batch (see nudge_cards). */
  nudges?: NudgeInput[];
  /** The teacher's notes for the next lessons (see LessonInput). */
  lesson_note?: string | null;
  next_steps?: string | null;
  reviews?: RI[];
  add_words?: (WI & { deck?: string })[];
  add_basic?: (BasicInput & { deck?: string })[];
  deck?: string;
  on_conflict?: OnConflict;
  source?: ReviewSource;
  tz?: string;
  append?: boolean;
  /** Words seen in the lesson without a rating (see planSeen): {<word>, <qualifier>?, meaning?, deck?, at?} or a plain string. */
  seen?: ((Rec & { at?: string | number }) | string)[];
}

export interface BulkRowBase {
  deck?: string;
  entry?: string | null;
  meaning?: string | null;
  notes?: string | null;
  tags?: string[] | string;
  trap?: string | null;
  front?: string | null;
  back?: string | null;
  accept?: string[] | string | null;
  alt_meanings?: string[] | string | null;
  example?: string | null;
  directions?: string[] | string | null;
  external_id?: string | null;
  schedule?: ScheduleArg | string | null;
}

export interface NoteUpdateBase {
  deck?: string;
  meaning?: string;
  front?: string;
  back?: string;
  notes?: string | null;
  trap?: string | null;
  extra?: Record<string, unknown> | null;
  accept?: string[] | null;
  tags?: string[];
  replace_tags?: boolean;
  remove_tags?: string[];
}

// ---------- helpers ----------

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}
function withAccept<T extends { accept?: string[] | null; extra?: Record<string, unknown> | null }>(b: T): T {
  if (!b.accept?.length) return b;
  return { ...b, extra: { ...(b.extra ?? {}), alt_backs: b.accept.map((a) => String(a).trim()).filter(Boolean) } };
}

/** A parsed word ready to store. */
interface ParsedWord<WI> {
  input: WI & WordInputBase<string>;
  word: string;
  qualifier: string | null;
  /** All face columns except the keys: word, qualifier, grammar columns, meaning. */
  fields: Rec;
  meaning: string;
  extra: Rec | null;
  warnings: string[];
  keys: Rec;
  schedule: SchedState | null;
}

interface WordMatch {
  status: "found" | "ambiguous" | "not_found";
  note?: WordRowWithDeck;
  fuzzy?: boolean;
  deck_mismatch?: boolean;
  qualifier_mismatch?: boolean;
  /** strict: notes with these letters exist but differ in capitalization (they are other words). */
  case_mismatch?: boolean;
  candidates: WordRowWithDeck[];
}

/**
 * Match a word against candidate notes: folded word (and variants; the qualifier narrows),
 * then deck and meaning narrow several hits. No exact hit: same phonetic code and a small
 * edit distance → fuzzy (always flagged, never silent).
 */
function matchWord<D extends string>(
  lang: WordLang<D>,
  notes: Iterable<WordRowWithDeck>,
  q: {
    word: string;
    qualifier?: string | null;
    deck?: string | null;
    meaning?: string | null;
    /** lang.identity rules (capitalization, secondary column) as for imports; lookup stays lenient. */
    strict?: boolean;
    /** Value of lang.identity.secondary (normalised), e.g. pos. */
    secondary?: string | null;
  },
): WordMatch {
  const { word, qualifier } = lang.splitQuery(q.word, q.qualifier);
  const fold = lang.matchKey(word);
  const keys = new Set(lang.queryKeys(word));
  const qcol = lang.cols.qualifier;
  const words = [...notes].filter((n) => n.type === "word");
  const narrow = (list: WordRowWithDeck[], fuzzy: boolean): WordMatch => {
    let hits = list;
    let qualifierMismatch = false;
    const id = lang.identity;
    // The word exactly as written wins over folded matches (morgen → the adverb, Morgen → der Morgen);
    // folding (voice transcripts, MORGEN) only applies when nothing is written the same.
    if (!fuzzy) {
      const nfc = word.normalize("NFC").trim();
      const same = hits.filter((n) => text(n[lang.cols.word]).normalize("NFC").trim() === nfc);
      if (same.length) hits = same;
    }
    let caseOff: WordRowWithDeck[] = [];
    if (q.strict && id && !qualifier) {
      const shape = hits.filter((n) => id.sameCase(text(n[lang.cols.word]), word));
      caseOff = hits.filter((n) => !shape.includes(n));
      hits = shape;
    }
    if (id && q.secondary) hits = hits.filter((n) => !n[id.secondary] || n[id.secondary] === q.secondary);
    if (!hits.length)
      return { status: "not_found", candidates: caseOff, ...(caseOff.length ? { case_mismatch: true } : {}) };
    if (qualifier) {
      const same = hits.filter((n) => n[qcol] === qualifier);
      if (same.length) hits = same;
      else if (hits.length === 1 && hits[0]![qcol]) qualifierMismatch = true;
    }
    if (hits.length > 1 && q.deck) {
      const d = hits.filter((n) => n.deck_name === q.deck);
      if (d.length) hits = d;
    }
    if (q.meaning) {
      const m = hits.filter((n) => lang.meaningOverlaps(n.meaning, q.meaning));
      // A different meaning for a single hit: another word (e.g. die See vs der See), not this note.
      if (m.length || hits.length > 1) hits = m.length ? m : hits;
      else if (hits.length === 1 && (qualifierMismatch || fuzzy)) return { status: "not_found", candidates: hits };
    }
    if (hits.length === 1) {
      const note = hits[0]!;
      return {
        status: "found",
        note,
        candidates: [],
        ...(fuzzy ? { fuzzy: true } : {}),
        ...(q.deck && note.deck_name !== q.deck ? { deck_mismatch: true } : {}),
        ...(qualifierMismatch ? { qualifier_mismatch: true } : {}),
      };
    }
    return {
      status: hits.length ? "ambiguous" : "not_found",
      candidates: hits,
      ...(fuzzy && hits.length ? { fuzzy: true } : {}),
    };
  };
  const exact = words.filter((n) => lang.noteKeys(n).some((k) => keys.has(k)));
  if (exact.length) return narrow(exact, false);
  const phon = lang.phonetic(word);
  if (!phon) return { status: "not_found", candidates: [] };
  const limit = lang.fuzzyLimit(fold);
  const near = words.filter((n) => n[lang.cols.phon] === phon && levenshtein(text(n[lang.cols.fold]), fold) <= limit);
  if (!near.length) return { status: "not_found", candidates: [] };
  return narrow(near, true);
}

/**
 * Store for a word language. Type parameters: D = directions, NI/NU = note insert/update,
 * WI = word input, RI = content review, BR = bulk row, UI = note update, LQ = lookup query.
 * rate, gradeLater, setSchedule, markFeedbackSeen, listDecks and stats come from StoreCore.
 */
export class WordStore<
  D extends string,
  NI extends BaseNoteInsert,
  NU extends BaseNoteFieldUpdate,
  WI extends WordInputBase<D>,
  RI extends ReviewInputBase<D>,
  BR extends BulkRowBase,
  UI extends NoteUpdateBase,
  LQ extends { meaning?: string | null },
> extends StoreCore<D, NI, NU> {
  constructor(
    db: D1Database,
    userId: string,
    clock: () => number,
    defaultTz: string,
    protected lang: WordLang<D>,
  ) {
    super(db, userId, clock, defaultTz, lang.schema);
  }

  // ---------- small helpers ----------

  private get wc() {
    return this.lang.cols.word;
  }
  private get qc() {
    return this.lang.cols.qualifier;
  }
  private isWordDir(d: string) {
    return (this.lang.wordDirections as readonly string[]).includes(d);
  }
  private isBasicDir(d: string) {
    return (this.lang.basicDirections as readonly string[]).includes(d);
  }
  private dirForType(d: string, type: NoteType) {
    return type === "word" ? this.isWordDir(d) : this.isBasicDir(d);
  }
  /** Basic notes compare folded, letters and digits only. */
  private textKey(s: string | null | undefined) {
    return this.lang
      .fold(s ?? "")
      .replace(/[^\p{L}\p{N} ]/gu, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  private basicKey(front: string | null | undefined, back: string | null | undefined) {
    return `${this.textKey(front)}\t${this.textKey(back)}`;
  }
  private acceptFor(n: WordRow, face: string, extra: Rec | null): string[] {
    if (n.type === "word") return this.lang.accept(n, face, extra);
    const list = face === "back" ? [n.back, ...strList(extra?.alt_backs)] : [n.front, ...strList(extra?.alt_fronts)];
    return [...new Set(list.filter((x): x is string => !!x))];
  }
  private brief(n: WordRowWithDeck | WordRow) {
    const deck = (n as WordRowWithDeck).deck_name;
    return n.type === "word"
      ? { note_id: n.id, ...this.lang.briefFaces(n), deck }
      : { note_id: n.id, front: n.front, back: n.back, deck };
  }
  /** A matched note as reported to the teacher: its faces, grammar fields, meaning and deck. */
  private matched(n: WordRowWithDeck) {
    return { note_id: n.id, ...this.lang.presentFaces(n), deck: n.deck_name };
  }
  /** "der Morgen (morning)" */
  private describe(n: WordRow) {
    const head = [n[this.qc], n[this.wc]].filter((x) => typeof x === "string" && x).join(" ");
    return n.meaning ? `${head} (${n.meaning})` : head;
  }
  private faceFields(n: WordRow): Rec {
    return n.type === "word" ? this.lang.briefFaces(n) : { front: n.front };
  }
  private wordDirections(dirs: readonly string[]): D[] {
    const bad = dirs.filter((d) => !this.isWordDir(d));
    if (bad.length)
      throw new UserError(
        `Not ${this.lang.name} word directions: ${bad.join(", ")} (use ${this.lang.wordDirections.join(", ")})`,
      );
    if (!dirs.length) throw new UserError("Give at least one direction");
    return [...new Set(dirs)] as D[];
  }

  // ---------- decks ----------

  /** Decks with the default directions that actually apply (the language's when the deck has none). */
  override async listDecks() {
    return (await super.listDecks()).map((d) => ({
      ...d,
      default_directions: d.default_directions ?? [...this.lang.defaultWordDirections],
      ...(d.default_directions == null ? { default_directions_source: "language default" } : {}),
    }));
  }

  async createDeck(
    name: string,
    description?: string | null,
    defaultDirections?: string[] | null,
    basicDirs?: string[] | null,
  ) {
    name = name.trim();
    if (!name) throw new UserError("Deck name is empty");
    if (defaultDirections) this.wordDirections(defaultDirections);
    const basic = basicDirs ? basicDirections(basicDirs) : null;
    await this.db
      .prepare(
        `INSERT INTO ${this.t.decks} (id, user_id, name, description, default_directions, basic_directions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO NOTHING`,
      )
      .bind(
        this.id(),
        this.userId,
        name,
        clean(description),
        defaultDirections ? JSON.stringify(defaultDirections) : null,
        basic ? JSON.stringify(basic) : null,
        this.clock(),
      )
      .run();
    return (await this.listDecks()).find((d) => d.name === name);
  }

  /** Description / default directions; apply_to_existing also switches every word note in the deck (suspends, never deletes). */
  async updateDeck(
    name: string,
    opts: {
      default_directions?: string[] | null;
      basic_directions?: string[] | null;
      description?: string | null;
      apply_to_existing?: boolean;
      /** Order of new notes in get_due; null = back to the default (card due date, ≈ oldest first). */
      new_order?: NewOrder | null;
    },
  ) {
    const deck = await this.getDeck(name);
    if (!deck) throw new UserError(`No deck "${name}"`);
    if (opts.new_order != null && !NEW_ORDERS.includes(opts.new_order))
      throw new UserError(`new_order must be one of ${NEW_ORDERS.join(", ")}`);
    if (opts.default_directions) this.wordDirections(opts.default_directions);
    const w = this.writes();
    w.pre.push(
      this.db
        .prepare(
          `UPDATE ${this.t.decks} SET default_directions = CASE WHEN ?1 THEN ?2 ELSE default_directions END,
             description = CASE WHEN ?3 THEN ?4 ELSE description END,
             basic_directions = CASE WHEN ?7 THEN ?8 ELSE basic_directions END WHERE id = ?5 AND user_id = ?6`,
        )
        .bind(
          opts.default_directions !== undefined ? 1 : 0,
          opts.default_directions ? JSON.stringify(opts.default_directions) : null,
          opts.description !== undefined ? 1 : 0,
          clean(opts.description),
          deck.id,
          this.userId,
          opts.basic_directions !== undefined ? 1 : 0,
          opts.basic_directions ? JSON.stringify(basicDirections(opts.basic_directions)) : null,
        ),
    );
    if (opts.new_order !== undefined) w.pre.push(this.deckNewOrderStatement(deck.id, opts.new_order));
    let applied: {
      word_notes: number;
      cards_created: number;
      cards_suspended: number;
      cards_reactivated: number;
    } | null = null;
    if (opts.apply_to_existing) {
      const enabled = (opts.default_directions ?? deck.default_directions ?? this.lang.defaultWordDirections) as D[];
      const { results: notes } = await this.db
        .prepare(`SELECT * FROM ${this.t.notes} WHERE user_id = ? AND deck_id = ? AND type = 'word'`)
        .bind(this.userId, deck.id)
        .all<WordRow>();
      const cards = await this.cardsOfNotes(notes.map((n) => n.id));
      applied = { word_notes: notes.length, cards_created: 0, cards_suspended: 0, cards_reactivated: 0 };
      for (const n of notes) {
        w.patchNote({ id: n.id, enabled_directions: JSON.stringify(enabled) } as NU);
        const plan = this.planReconcile(w, n.id, enabled, cards.get(n.id) ?? []);
        applied.cards_created += plan.create.length;
        applied.cards_suspended += plan.suspend.length;
        applied.cards_reactivated += plan.activate.length;
      }
    }
    await this.commit(w);
    return { ...(await this.listDecks()).find((d) => d.id === deck.id), applied_to_existing: applied };
  }

  // ---------- parsing ----------

  /** Parse a word input with the language adapter. null when word or meaning is missing. */
  private parseWord(w: WI, tz?: string): ParsedWord<WI> | null {
    const p = this.lang.parseWord(w as unknown as Rec);
    if (!p) return null;
    if (w.directions) this.wordDirections(w.directions);
    const schedule = tz && w.schedule ? this.parseSchedule(w.schedule, tz) : null;
    const qualifier = (p.fields[this.qc] as string | null | undefined) ?? null;
    return {
      input: w,
      word: p.word,
      qualifier,
      meaning: p.meaning,
      fields: { ...p.fields, [this.wc]: p.word, meaning: p.meaning },
      extra: p.extra,
      warnings: p.warnings,
      keys: this.lang.keys(p.word, qualifier, p.fields),
      schedule,
    };
  }

  private parseBasic(b: BasicInput, tz?: string) {
    const front = this.lang.cleanText(b.front);
    const back = this.lang.cleanText(b.back);
    if (!front || !back) return null;
    if (b.directions) basicDirections(b.directions);
    const schedule = tz && b.schedule ? this.parseSchedule(b.schedule, tz) : null;
    return { input: b, front, back, key: this.basicKey(front, back), schedule };
  }

  // ---------- reading notes ----------

  /** Word notes with these folded words (or variants) or phonetic codes (lookup / matching / existence). */
  private async wordCandidates(texts: readonly string[]) {
    const folds = new Set<string>();
    const phons = new Set<string>();
    for (const t of texts) {
      const { word } = this.lang.splitQuery(t);
      if (!word.trim()) continue;
      for (const k of this.lang.queryKeys(word)) folds.add(k);
      const p = this.lang.phonetic(word);
      if (p) phons.add(p);
    }
    if (!folds.size) return [];
    const { fold, phon, variants } = this.lang.cols;
    const variantSql = variants
      ? ` OR EXISTS (SELECT 1 FROM json_each(n.${variants}) v WHERE lower(trim(v.value)) IN (SELECT value FROM json_each(?2)))`
      : "";
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ?1 AND n.type = 'word' AND (n.${fold} IN (SELECT value FROM json_each(?2)) OR n.${phon} IN (SELECT value FROM json_each(?3))${variantSql})`,
      )
      .bind(this.userId, JSON.stringify([...folds]), JSON.stringify([...phons]))
      .all<WordRowWithDeck>();
    return results;
  }

  /** All basic notes (compared folded in the app). */
  private async basicNotes() {
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id WHERE n.user_id = ? AND n.type = 'basic' LIMIT 20000`,
      )
      .bind(this.userId)
      .all<WordRowWithDeck>();
    return results;
  }

  private async notesByIds(ids: readonly string[]) {
    if (!ids.length) return [];
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<WordRowWithDeck>();
    return results;
  }

  // ---------- planning writes ----------

  private planReconcile(w: CoreWrites<NI, NU>, noteId: string, enabled: readonly D[], existing: CardRow<D>[]) {
    const have = new Map(existing.map((c) => [c.direction, c]));
    const plan = { create: [] as D[], activate: [] as D[], suspend: [] as D[] };
    for (const d of enabled) {
      const c = have.get(d);
      if (!c) plan.create.push(d);
      else if (c.suspended) plan.activate.push(d);
    }
    for (const c of existing) if (!enabled.includes(c.direction) && !c.suspended) plan.suspend.push(c.direction);
    for (const d of plan.create) w.cards.push([this.id(), noteId, d]);
    for (const d of plan.activate) w.cardFlags.push([have.get(d)!.id, 0]);
    for (const d of plan.suspend) w.cardFlags.push([have.get(d)!.id, 1]);
    return plan;
  }

  /** Insert a note and its cards. An imported schedule goes to the recognition card (recognitionDirection / front>back) only. */
  private planNewNote(
    w: CoreWrites<NI, NU>,
    deck: DeckInfo<D>,
    faces: Rec & { type: NoteType },
    enabled: readonly D[],
    rest: {
      notes?: string | null;
      tags?: string[];
      extra?: Record<string, unknown> | null;
      external_id?: string | null;
      trap?: string | null;
      schedule?: SchedState | null;
    },
  ) {
    const insert: Rec = {
      id: this.id(),
      deck_id: deck.id,
      type: faces.type,
    };
    for (const c of this.schema.notes.faceColumns) insert[c] = faces[c] ?? null;
    Object.assign(insert, {
      enabled_directions: JSON.stringify(enabled),
      notes: this.lang.cleanText(rest.notes),
      extra: rest.extra && Object.keys(rest.extra).length ? JSON.stringify(rest.extra) : null,
      external_id: rest.external_id ?? null,
      trap: this.lang.cleanText(rest.trap),
    });
    const ni = insert as unknown as NI;
    w.notes.push(ni);
    w.addTags(ni.id, rest.tags);
    const cardIds = new Map<D, string>();
    for (const d of enabled) {
      const cid = this.id();
      cardIds.set(d, cid);
      w.cards.push([cid, ni.id, d]);
      if (rest.schedule && (d === this.lang.recognitionDirection || d === "front>back"))
        w.imported.push({ id: cid, ...rest.schedule });
    }
    return { insert: ni, cardIds };
  }

  private rowOf(insert: NI, deck: string, now: number): WordRowWithDeck {
    return { ...(insert as unknown as WordRow), deck_name: deck, created_at: now, updated_at: now };
  }

  /**
   * Plan word inserts. Existing word = same form_key (qualifier + folded word), or (no
   * qualifier given) the single note with that folded word. skip; update (meaning and given
   * fields set, extra/tags merged); merge (switch on the requested directions, merge tags,
   * notes/trap and lang.fillIfEmpty only when empty).
   */
  private planWords(
    w: CoreWrites<NI, NU>,
    items: (ParsedWord<WI> & { deck: DeckInfo<D> })[],
    pool: WordRowWithDeck[],
    cards: Map<string, CardRow<D>[]>,
    onConflict: OnConflict,
  ) {
    type Out = Rec & {
      note_id: string | null;
      status: "created" | "exists" | "updated" | "merged" | "ambiguous";
      cards: D[];
      warnings?: string[];
      candidates?: ReturnType<WordStore<D, NI, NU, WI, RI, BR, UI, LQ>["brief"]>[];
      planned?: { insert: NI; cardIds: Map<D, string>; deck: DeckInfo<D> };
    };
    const out: Out[] = [];
    const planned = new Set<string>();
    const fold = this.lang.cols.fold;
    for (const it of items) {
      const base: Rec & { warnings?: string[] } = {
        [this.wc]: it.word,
        [this.qc]: it.qualifier,
        ...(it.warnings.length ? { warnings: it.warnings } : {}),
      };
      const byForm = pool.filter((n) => n.type === "word" && n.form_key === it.keys.form_key);
      let target: WordRowWithDeck | undefined = byForm[0];
      let reason = target ? `same ${this.qc} and ${this.wc}` : "";
      const id = this.lang.identity;
      if (!target && (!it.qualifier || id?.qualified)) {
        let same = pool.filter((n) => n.type === "word" && n[fold] === it.keys[fold]);
        if (it.qualifier) same = same.filter((n) => !n[this.qc] || n[this.qc] === it.qualifier);
        const sec = id ? ((it.fields[id.secondary] as string | null | undefined) ?? null) : null;
        if (id) {
          const shape = same.filter((n) => id.sameCase(text(n[this.wc]), it.word));
          const other = same.filter((n) => !shape.includes(n));
          if (other.length)
            (base.warnings ??= []).push(
              `not the same word as ${other.map((n) => this.describe(n)).join(", ")} (${id.differs ?? "capitalization differs"})`,
            );
          same = shape;
          if (sec) same = same.filter((n) => !n[id.secondary] || n[id.secondary] === sec);
        }
        if (same.length > 1) {
          out.push({
            note_id: null,
            ...base,
            status: "ambiguous",
            reason: `no ${this.qc} given and several notes match; give ${this.qc}${id ? ` or ${id.secondary}` : ""}`,
            cards: [],
            candidates: dedupe(same.map((n) => this.matched(n))),
          });
          continue;
        }
        target = same[0];
        if (target)
          reason = it.qualifier
            ? `matched by ${this.wc} and ${this.qc}`
            : `no ${this.qc} given, matched by ${this.wc}${sec ? ` and ${id!.secondary}` : ""}`;
      }
      const matched = target ? { matched: this.matched({ ...target }), reason } : {};
      if (target && planned.has(target.id)) {
        out.push({ note_id: target.id, ...base, status: "exists", cards: [], ...matched });
        continue;
      }
      if (target) {
        if (onConflict === "update") {
          const u: Rec = { id: target.id, meaning: it.meaning };
          for (const k of this.lang.updateFields) if (it.fields[k] != null) u[k] = it.fields[k];
          if (it.input.notes != null) u.notes = this.lang.cleanText(it.input.notes);
          if (it.input.trap != null) u.trap = this.lang.cleanText(it.input.trap);
          if (it.extra) u.extra_merge = JSON.stringify(it.extra);
          w.patchNote(u as unknown as NU);
          w.addTags(target.id, it.input.tags);
          // matched = the note as it will be; before = as it was.
          const { id: _id, extra_merge: _x, ...changed } = u;
          out.push({
            note_id: target.id,
            ...base,
            status: "updated",
            cards: [],
            matched: this.matched({ ...target, ...changed }),
            before: matched.matched,
            reason,
          });
        } else if (onConflict === "merge") {
          const requested = this.wordDirections(
            it.input.directions ?? it.deck.default_directions ?? this.lang.defaultWordDirections,
          );
          const enabled = [...new Set([...parseJson<D[]>(target.enabled_directions, []), ...requested])];
          target.enabled_directions = JSON.stringify(enabled);
          const u: Rec = { id: target.id, enabled_directions: target.enabled_directions };
          if (!target.notes && this.lang.cleanText(it.input.notes))
            u.notes = target.notes = this.lang.cleanText(it.input.notes);
          if (!target.trap && this.lang.cleanText(it.input.trap))
            u.trap = target.trap = this.lang.cleanText(it.input.trap);
          for (const k of this.lang.fillIfEmpty) if (!target[k] && it.fields[k]) u[k] = target[k] = it.fields[k];
          w.patchNote(u as unknown as NU);
          w.addTags(target.id, it.input.tags);
          const existing = cards.get(target.id) ?? [];
          const plan = this.planReconcile(w, target.id, enabled, existing);
          for (const d of plan.create)
            existing.push({
              ...emptyState(this.clock()),
              id: "",
              note_id: target.id,
              direction: d,
              suspended: 0,
              created_at: this.clock(),
            });
          for (const c of existing) if (plan.activate.includes(c.direction)) c.suspended = 0;
          cards.set(target.id, existing);
          out.push({
            note_id: target.id,
            ...base,
            status: "merged",
            cards: [...plan.create, ...plan.activate],
            matched: this.matched(target),
            before: matched.matched,
            reason,
          });
        } else {
          out.push({ note_id: target.id, ...base, status: "exists", cards: [], ...matched });
        }
        continue;
      }
      const enabled = this.wordDirections(
        it.input.directions ?? it.deck.default_directions ?? this.lang.defaultWordDirections,
      );
      const n = this.planNewNote(w, it.deck, { type: "word", ...it.fields, ...it.keys }, enabled, {
        ...it.input,
        extra: it.extra,
        schedule: it.schedule,
      });
      const row = this.rowOf(n.insert, it.deck.name, this.clock());
      pool.push(row);
      planned.add(row.id);
      out.push({
        note_id: row.id,
        ...base,
        status: "created",
        cards: [...n.cardIds.keys()],
        planned: { ...n, deck: it.deck },
      });
    }
    return out;
  }

  private planBasics(
    w: CoreWrites<NI, NU>,
    items: {
      deck: DeckInfo<D>;
      input: BasicInput;
      front: string;
      back: string;
      key: string;
      schedule?: SchedState | null;
      directions?: D[];
    }[],
    existing: Map<string, { id: string }>,
  ) {
    const out: {
      note_id: string;
      front: string;
      status: "created" | "exists";
      cards: D[];
      planned?: { insert: NI; cardIds: Map<D, string>; deck: DeckInfo<D> };
    }[] = [];
    for (const it of items) {
      const ex =
        existing.get(it.key) ?? (it.input.external_id ? existing.get(`ext:${it.input.external_id}`) : undefined);
      if (ex) {
        out.push({ note_id: ex.id, front: it.front, status: "exists", cards: [] });
        continue;
      }
      const enabled = newBasicDirections(it.directions ?? it.input.directions, it.input.reversible, it.deck) as D[];
      const n = this.planNewNote(w, it.deck, { type: "basic", front: it.front, back: it.back }, enabled, {
        ...it.input,
        schedule: it.schedule,
      });
      existing.set(it.key, { id: n.insert.id });
      out.push({
        note_id: n.insert.id,
        front: it.front,
        status: "created",
        cards: [...n.cardIds.keys()],
        planned: { ...n, deck: it.deck },
      });
    }
    return out;
  }

  private basicIndex(notes: Iterable<WordRow>) {
    const map = new Map<string, { id: string }>();
    for (const n of notes) {
      if (n.type !== "basic") continue;
      map.set(this.basicKey(n.front, n.back), { id: n.id });
      if (n.external_id) map.set(`ext:${n.external_id}`, { id: n.id });
    }
    return map;
  }

  // ---------- adding notes ----------

  async addWords(deckName: string, words: WI[], opts: { on_conflict?: OnConflict; tz?: string } = {}) {
    if (words.length > 100) throw new UserError("At most 100 words per call");
    const tz = this.tz(opts.tz);
    const parsed = words.map((x) => {
      const p = this.parseWord(x, tz);
      if (!p) throw new UserError(`Word needs ${this.wc} (or entry) and meaning: ${JSON.stringify(x)}`);
      return p;
    });
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const pool = await this.wordCandidates(parsed.map((p) => p.word));
    const cards =
      opts.on_conflict === "merge" ? await this.cardsOfNotes(pool.map((n) => n.id)) : new Map<string, CardRow<D>[]>();
    const out = this.planWords(
      w,
      parsed.map((p) => ({ ...p, deck })),
      pool,
      cards,
      opts.on_conflict ?? "skip",
    );
    await this.commit(w);
    return out.map(({ planned: _, ...r }) => r);
  }

  /** Sentences and anything else. Deduplicated on folded front+back or external_id. */
  async addBasic(deckName: string, items: BasicInput[], opts: { tz?: string } = {}) {
    if (items.length > 100) throw new UserError("At most 100 cards per call");
    const tz = this.tz(opts.tz);
    const parsed = items.map((b) => {
      const p = this.parseBasic(withAccept(b), tz);
      if (!p) throw new UserError(`Card needs front and back: ${JSON.stringify(b)}`);
      return p;
    });
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const out = this.planBasics(
      w,
      parsed.map((p) => ({ ...p, deck })),
      this.basicIndex(await this.basicNotes()),
    );
    await this.commit(w);
    return out.map(({ planned: _, ...r }) => r);
  }

  /**
   * Up to 1000 rows (JSON or CSV with header). Word rows: word column (or entry, a raw teacher
   * line) + meaning; basic rows: front + back. A row's schedule goes to its recognition card only.
   */
  async bulkImport(opts: { deck?: string; rows?: BR[]; csv?: string; on_conflict?: OnConflict; tz?: string }) {
    if (opts.csv && opts.rows?.length) throw new UserError("Give rows or csv, not both");
    const raw: BR[] = opts.csv ? (csvObjects(opts.csv) as unknown as BR[]) : (opts.rows ?? []);
    if (!raw.length) throw new UserError("No rows to import");
    if (raw.length > 1000) throw new UserError("At most 1000 rows per import");
    const tz = this.tz(opts.tz);
    const errors: { row: number; reason: string; data: BR }[] = [];
    const words: { row: number; deck: string; parsed: ParsedWord<WI> }[] = [];
    const basics: { row: number; deck: string; input: BasicInput; directions?: D[]; schedule: SchedState | null }[] =
      [];
    raw.forEach((r, i) => {
      const row = i + 1;
      const rr = r as unknown as Rec;
      const deck = clean(r.deck) ?? clean(opts.deck);
      if (!deck) return errors.push({ row, reason: "no deck (give deck per row or as the default)", data: r });
      const tooLong = Object.keys(rr).find((k) => typeof rr[k] === "string" && rr[k].length > FIELD_MAX);
      if (tooLong)
        return errors.push({
          row,
          reason: `${tooLong} longer than ${FIELD_MAX} characters`,
          data: { ...r, [tooLong]: `${(rr[tooLong] as string).slice(0, 50)}…` },
        });
      const isBasic = !!(clean(r.front) || clean(r.back));
      const dirs = splitTags(r.directions ?? undefined);
      const badDir = dirs.find((d) => !this.dirForType(d, isBasic ? "basic" : "word"));
      if (badDir)
        return errors.push({ row, reason: `"${badDir}" is not a ${isBasic ? "basic" : "word"} direction`, data: r });
      let schedule: SchedState | null = null;
      try {
        if (r.schedule)
          schedule = this.parseSchedule(
            typeof r.schedule === "string" ? (JSON.parse(r.schedule) as ScheduleArg) : r.schedule,
            tz,
          );
        const tags = splitTags(r.tags);
        if (isBasic) {
          if (!clean(r.front) || !clean(r.back))
            return errors.push({ row, reason: "basic row needs front and back", data: r });
          basics.push({
            row,
            deck,
            schedule,
            directions: dirs.length ? (dirs as D[]) : undefined,
            input: withAccept({
              front: r.front!,
              back: r.back!,
              notes: r.notes,
              trap: r.trap,
              tags,
              external_id: clean(r.external_id),
              accept: splitTags(r.accept ?? undefined),
            }),
          });
          return;
        }
        const extra: Record<string, unknown> = {};
        const alts = splitTags(r.alt_meanings ?? undefined);
        if (alts.length) extra.alt_meanings = alts;
        if (clean(r.example)) extra.example = clean(r.example);
        const input: Rec = {};
        for (const k of this.lang.bulkWordFields) input[k] = rr[k];
        const parsed = this.parseWord({
          ...input,
          meaning: r.meaning ?? "",
          notes: r.notes,
          trap: r.trap,
          tags,
          directions: dirs.length ? (dirs as D[]) : undefined,
          extra: Object.keys(extra).length ? extra : null,
          external_id: clean(r.external_id),
        } as unknown as WI);
        if (!parsed) return errors.push({ row, reason: `needs ${this.wc} (or entry) and meaning`, data: r });
        words.push({ row, deck, parsed: { ...parsed, schedule } });
      } catch (e) {
        if (!(e instanceof UserError) && !(e instanceof SyntaxError)) throw e;
        return errors.push({ row, reason: e.message, data: r });
      }
    });

    const w = this.writes();
    const deckFor = this.deckResolver(w, await this.loadDecks());
    const onConflict = opts.on_conflict ?? "skip";
    const [pool, basicNotes] = await Promise.all([
      this.wordCandidates(words.map((x) => x.parsed.word)),
      basics.length ? this.basicNotes() : Promise.resolve([]),
    ]);
    const cards =
      onConflict === "merge" ? await this.cardsOfNotes(pool.map((n) => n.id)) : new Map<string, CardRow<D>[]>();
    const wOut = this.planWords(
      w,
      words.map((x) => ({ ...x.parsed, deck: deckFor(x.deck) })),
      pool,
      cards,
      onConflict,
    );
    const parsedBasics = basics.map((x) => ({
      ...this.parseBasic(x.input)!,
      schedule: x.schedule,
      directions: x.directions,
      deck: deckFor(x.deck),
    }));
    const bOut = this.planBasics(w, parsedBasics, this.basicIndex(basicNotes));
    const statements = await this.commit(w);
    const all: (Rec & { row: number; status: string })[] = [
      ...wOut.map((o, i) => ({
        row: words[i]!.row,
        note_id: o.note_id,
        [this.wc]: o[this.wc],
        [this.qc]: o[this.qc],
        status: o.status,
        ...(o.status === "merged" ? { cards: o.cards } : {}),
        ...(o.candidates ? { candidates: o.candidates } : {}),
        ...(o.warnings ? { warnings: o.warnings } : {}),
      })),
      ...bOut.map((o, i) => ({ row: basics[i]!.row, note_id: o.note_id, front: o.front, status: o.status })),
    ].sort((a, b) => a.row - b.row);
    const count = (s: string) => all.filter((x) => x.status === s).length;
    return {
      rows: raw.length,
      created: count("created"),
      updated: count("updated"),
      merged: count("merged"),
      existing: count("exists"),
      ambiguous: count("ambiguous"),
      errors,
      decks_created: w.decks.map((d) => d.name),
      batch_statements: statements,
      not_created: all.filter((x) => x.status !== "created").slice(0, 200),
      parse_warnings: all
        .filter((x) => x.status === "created" && "warnings" in x)
        .slice(0, 200)
        .map((x) => ({ row: x.row, [this.wc]: x[this.wc], warnings: x.warnings as string[] })),
    };
  }

  // ---------- reading / editing notes ----------

  private presentNote(n: WordRow, deck: string | null, tags: string[], cards: CardRow<D>[]) {
    const now = this.clock();
    const faces: Rec = n.type === "word" ? this.lang.presentFaces(n) : { front: n.front, back: n.back };
    return {
      note_id: n.id,
      type: n.type,
      deck,
      ...faces,
      notes: n.notes,
      trap: n.trap ?? null,
      extra: parseJson<Rec | null>(n.extra, null),
      tags,
      enabled_directions: parseJson<D[]>(n.enabled_directions, []),
      cards: cards.map((c) => ({
        card_id: c.id,
        direction: c.direction,
        suspended: !!c.suspended,
        state: STATE_NAMES[c.state],
        due: iso(c.due),
        is_due: !c.suspended && c.due <= now,
        reps: c.reps,
        lapses: c.lapses,
        stability_days: Math.round(c.stability * 10) / 10,
        difficulty: c.state === 0 ? null : Math.round(c.difficulty * 10) / 10,
        last_review: c.last_review == null ? null : iso(c.last_review),
        recall_now: round2(retrievability(c, now)),
      })),
    };
  }

  protected override async presentNotes(ids: readonly string[]) {
    const [notes, cards, tags] = await Promise.all([
      this.notesByIds(ids),
      this.cardsOfNotes(ids),
      this.db
        .prepare(
          `SELECT note_id, tag FROM ${this.t.noteTags} WHERE note_id IN (SELECT value FROM json_each(?)) ORDER BY tag`,
        )
        .bind(JSON.stringify(ids))
        .all<{ note_id: string; tag: string }>(),
    ]);
    const byId = new Map(notes.map((n) => [n.id, n]));
    const tagsBy = groupBy(tags.results, (t) => t.note_id);
    return ids
      .filter((id) => byId.has(id))
      .map((id) => {
        const n = byId.get(id)!;
        return this.presentNote(
          n,
          n.deck_name,
          (tagsBy.get(id) ?? []).map((t) => t.tag),
          cards.get(id) ?? [],
        );
      });
  }

  async getNote(noteId: string) {
    const [n] = await this.presentNotes([noteId]);
    if (!n) throw new UserError(`No note ${noteId}`);
    return n;
  }

  async noteHistory(noteId: string) {
    return { ...(await this.getNote(noteId)), ...(await this.reviewHistory(noteId)) };
  }

  async updateNote(noteId: string, u: UI) {
    return (await this.updateNotes([{ ...u, note_id: noteId }]))[0]!;
  }

  /** Edit several notes atomically. Changing the word or its qualifier re-keys it. */
  async updateNotes(updates: (UI & { note_id: string })[]) {
    if (updates.length > 100) throw new UserError("At most 100 updates per call");
    const ids = updates.map((u) => u.note_id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new UserError(`Note ${dup} is listed twice`);
    const [notes, decks] = await Promise.all([
      this.notesByIds(ids),
      updates.some((u) => u.deck) ? this.loadDecks() : Promise.resolve(new Map<string, DeckInfo<D>>()),
    ]);
    const byId = new Map(notes.map((n) => [n.id, n]));
    const w = this.writes();
    const deckFor = this.deckResolver(w, decks);
    const required = [this.wc, "meaning", "front", "back"];
    for (const u of updates) {
      const n = byId.get(u.note_id);
      if (!n) throw new UserError(`No note ${u.note_id}`);
      const ur = u as unknown as Rec;
      const upd: Rec = { id: n.id };
      const allowed: readonly string[] = n.type === "word" ? this.lang.wordFields : ["front", "back"];
      for (const k of [...this.lang.wordFields, "front", "back"]) {
        if (!(k in ur) || ur[k] === undefined) continue;
        if (!allowed.includes(k)) throw new UserError(`A ${n.type} note has no ${k}`);
        const v = this.lang.normalizeField(k, ur[k]);
        if (required.includes(k) && !v) throw new UserError(`${k} cannot be empty`);
        upd[k] = v;
      }
      const sec = this.lang.identity?.secondary;
      if (n.type === "word" && (this.wc in upd || this.qc in upd || (sec != null && sec in upd))) {
        const word = (upd[this.wc] ?? n[this.wc]) as string;
        const qualifier = (this.qc in upd ? (upd[this.qc] ?? null) : (n[this.qc] ?? null)) as string | null;
        Object.assign(upd, this.lang.keys(word, qualifier, { ...n, ...upd }));
      }
      if (u.notes !== undefined) upd.notes = this.lang.cleanText(u.notes);
      if (u.trap !== undefined) upd.trap = this.lang.cleanText(u.trap);
      const alts = u.accept ? u.accept.map((a) => String(a).trim()).filter(Boolean) : null;
      if (alts && n.type !== "basic") throw new UserError("accept is for basic notes (words use extra.alt_meanings)");
      if (u.extra !== undefined)
        upd.extra =
          u.extra || alts ? JSON.stringify({ ...(u.extra ?? {}), ...(alts ? { alt_backs: alts } : {}) }) : null;
      else if (alts) upd.extra_merge = JSON.stringify({ alt_backs: alts });
      if (u.deck) upd.deck_id = deckFor(u.deck).id;
      w.patchNote(upd as unknown as NU);
      if (u.tags) {
        if (u.replace_tags) w.clearTags.push(n.id);
        w.addTags(n.id, u.tags);
      }
      for (const t of u.remove_tags ?? []) if (t.trim()) w.untag.push([n.id, t.trim()]);
    }
    await this.commit(w);
    return this.presentNotes(ids);
  }

  async setDirections(noteId: string, enable: string[] = [], disable: string[] = []) {
    const [n] = await this.notesByIds([noteId]);
    if (!n) throw new UserError(`No note ${noteId}`);
    const bad = [...enable, ...disable].find((d) => !this.dirForType(d, n.type));
    if (bad) throw new UserError(`${bad} is not a ${n.type} direction`);
    const cur = new Set(parseJson<D[]>(n.enabled_directions, []));
    enable.forEach((d) => cur.add(d as D));
    disable.forEach((d) => cur.delete(d as D));
    const w = this.writes();
    w.patchNote({ id: n.id, enabled_directions: JSON.stringify([...cur]) } as NU);
    this.planReconcile(w, n.id, [...cur], await this.cardsOf(n.id));
    await this.commit(w);
    return this.getNote(noteId);
  }

  async deleteNotes(noteIds: string[], opts: { confirm?: boolean } = {}) {
    if (opts.confirm !== true)
      throw new UserError("Not deleted: set confirm: true, and only when the learner explicitly asked to delete.");
    if (!noteIds.length) throw new UserError("Give note_ids");
    if (noteIds.length > 100) throw new UserError("At most 100 notes per call");
    const ids = [...new Set(noteIds)];
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name,
           (SELECT COUNT(*) FROM ${t.cards} c WHERE c.note_id = n.id) AS cards,
           (SELECT COUNT(*) FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id WHERE c.note_id = n.id) AS reviews
         FROM ${t.notes} n JOIN ${t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<WordRowWithDeck & { cards: number; reviews: number }>();
    if (results.length) {
      await this.db
        .prepare(`DELETE FROM ${t.notes} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .bind(this.userId, JSON.stringify(results.map((r) => r.id)))
        .run();
    }
    const found = new Set(results.map((r) => r.id));
    return {
      deleted: results.map((r) => ({ ...this.brief(r), cards: r.cards, reviews: r.reviews })),
      not_found: ids.filter((id) => !found.has(id)),
    };
  }

  /** Text search over lang.searchColumns and the folded word. */
  private searchWhere(query?: string): SqlPart | null {
    if (!query) return null;
    const pat = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const fold = `%${this.lang.matchKey(query).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cols = this.lang.searchColumns.map((c) => `n.${c}`);
    return {
      sql: `(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(" OR ")} OR n.${this.lang.cols.fold} LIKE ? ESCAPE '\\')`,
      vals: [...cols.map(() => pat), fold],
    };
  }

  /** Cards browser page: filtered, sorted notes (alphabetical = by the folded word, sentences by front). */
  async browseNotes(opts: BrowseOptions) {
    const alpha = `COALESCE(n.${this.lang.cols.fold}, n.front)`;
    const { ids, ...page } = await this.browseIds(opts, this.searchWhere(opts.query), alpha);
    return { ...page, notes: await this.presentNotes(ids) };
  }

  async searchNotes(opts: {
    query?: string;
    deck?: string;
    tag?: string;
    type?: NoteType;
    limit?: number;
    offset?: number;
    /** true: notes with a suspended card; false: notes with none. */
    suspended?: boolean;
  }) {
    const where = ["n.user_id = ?"];
    const vals: unknown[] = [this.userId];
    const search = this.searchWhere(opts.query);
    if (search) {
      where.push(search.sql);
      vals.push(...search.vals);
    }
    if (opts.deck) {
      where.push(`d.name = ?`);
      vals.push(opts.deck);
    }
    if (opts.tag) {
      where.push(`EXISTS (SELECT 1 FROM ${this.t.noteTags} t WHERE t.note_id = n.id AND t.tag = ?)`);
      vals.push(opts.tag);
    }
    if (opts.type) {
      where.push(`n.type = ?`);
      vals.push(opts.type);
    }
    if (opts.suspended != null) {
      where.push(
        `${opts.suspended ? "" : "NOT "}EXISTS (SELECT 1 FROM ${this.t.cards} c WHERE c.note_id = n.id AND c.suspended = 1)`,
      );
    }
    vals.push(Math.min(opts.limit ?? 50, 100), opts.offset ?? 0);
    const { results } = await this.db
      .prepare(
        `SELECT n.id FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
      )
      .bind(...vals)
      .all<{ id: string }>();
    return this.presentNotes(results.map((r) => r.id));
  }

  /**
   * Which words exist (up to 500). Folded word (qualifier narrows), then the phonetic key:
   * a phonetic-only hit is returned with fuzzy: true, never silently.
   */
  async lookup(opts: { deck?: string; deck_only?: boolean; words: LQ[]; verbose?: boolean }) {
    if (opts.words.length > 500) throw new UserError("At most 500 words per lookup");
    const q = (x: LQ) => x as unknown as Rec;
    let pool = await this.wordCandidates(opts.words.map((w) => text(q(w)[this.wc])));
    if (opts.deck_only && opts.deck) pool = pool.filter((n) => n.deck_name === opts.deck);
    const cards = await this.cardSummaries(pool.map((n) => n.id));
    const items: (Rec & { found: boolean; status: string })[] = opts.words.map((x) => {
      const word = text(q(x)[this.wc]);
      const qualifier = (q(x)[this.qc] as string | null | undefined) ?? null;
      const query = { [this.wc]: word, [this.qc]: qualifier };
      const secCol = this.lang.identity?.secondary;
      const secondary = secCol ? this.lang.normalizeField(secCol, q(x)[secCol]) : null;
      const m = matchWord(this.lang, pool, { word, qualifier, meaning: x.meaning, deck: opts.deck, secondary });
      if (m.status === "found" && !opts.verbose) {
        // Compact: identity, deck, active directions and trap.
        const n = m.note!;
        const { meaning: _, ...faces } = this.lang.briefFaces(n);
        return {
          found: true,
          status: "found",
          note_id: n.id,
          ...faces,
          deck: n.deck_name,
          directions: activeCardDirections(cards.get(n.id)),
          ...(n.trap ? { trap: n.trap } : {}),
          ...(m.fuzzy ? { fuzzy: true } : {}),
          ...(m.deck_mismatch ? { deck_mismatch: true } : {}),
          ...(m.qualifier_mismatch ? { [this.lang.qualifierMismatch]: true } : {}),
        };
      }
      if (m.status === "found") {
        const n = m.note!;
        return {
          query,
          found: true,
          status: "found",
          ...this.brief(n),
          ...this.lang.lookupExtra(n),
          trap: n.trap,
          cards: cards.get(n.id) ?? [],
          ...(m.fuzzy ? { fuzzy: true } : {}),
          ...(m.deck_mismatch ? { deck_mismatch: true } : {}),
          ...(m.qualifier_mismatch ? { [this.lang.qualifierMismatch]: true } : {}),
        };
      }
      return {
        query,
        found: false,
        status: m.status,
        ...(m.fuzzy ? { fuzzy: true } : {}),
        ...(m.candidates.length ? { candidates: dedupe(m.candidates.map((n) => this.matched(n))) } : {}),
      };
    });
    return {
      found: items.filter((i) => i.found).length,
      not_found: items.filter((i) => !i.found).length,
      words: items,
    };
  }

  // ---------- review ----------

  /** Group a note's due cards by the face shown (the word first). */
  private groupPrompts(n: WordRow, extra: Rec | null, due: { card_id: string; direction: D }[], mode: AskMode) {
    type Ask = { face: string; card_id: string; direction: D; accept: string[]; parts?: AnswerPart[] };
    const groups = new Map<string, { show: string; ask: Ask[] }>();
    for (const c of due) {
      const [show, face] = c.direction.split(">") as [string, string];
      let g = groups.get(show);
      if (!g) groups.set(show, (g = { show, ask: [] }));
      const parts = n.type === "word" && face === this.lang.targetFace ? this.lang.parts(n, extra) : [];
      g.ask.push({
        face,
        card_id: c.card_id,
        direction: c.direction,
        accept: this.acceptFor(n, face, extra),
        ...(parts.length ? { parts } : {}),
      });
    }
    const order = [this.lang.targetFace, "meaning", "front", "back"];
    // Asked faces always come in the same order, whatever order the cards fell due in.
    for (const g of groups.values()) g.ask.sort((a, b) => order.indexOf(a.face) - order.indexOf(b.face));
    const sorted = [...groups.values()].sort(
      (a, b) => b.ask.length - a.ask.length || order.indexOf(a.show) - order.indexOf(b.show),
    );
    return mode === "single" ? sorted.flatMap((g) => g.ask.map((a) => ({ show: g.show, ask: [a] }))) : sorted;
  }

  /** Due cards grouped per note into prompts. Faces: {<targetFace>, meaning} or {front, back}. */
  async getDue(opts: {
    deck?: string;
    decks?: string[];
    tag?: string;
    directions?: D[];
    limit?: number;
    include_new?: boolean;
    new_limit?: number;
    sibling_gap_hours?: number;
    all_prompts?: boolean;
    ask_mode?: AskMode;
    include_not_due?: boolean;
    /** Learner's zone for "today" in the new-note budget. */
    tz?: string;
    /** Precomputed budget (session_start). */
    new_today?: NewToday;
    /** Web UI: also return `pending` (answers waiting for grading, in `deck`) and `unseen` (feedback). */
    inbox_counts?: boolean;
  }) {
    const now = this.clock();
    const mode = opts.ask_mode ?? "grouped";
    const { budget, due, unknownDecks, inbox } = await this.loadDue<Rec>(opts, now);
    const picked = this.pickDueNotes(
      due.results,
      { limit: opts.limit ?? 20, new_limit: opts.new_limit, include_new: opts.include_new },
      budget,
      now,
    );
    const items: Record<string, unknown>[] = [];
    const asked: string[][] = [];
    for (const { noteId, rows, isNew } of picked.notes) {
      const first = rows[0]!;
      const extra = parseJson<Rec | null>(first.extra, null);
      const n = { ...first, id: noteId } as unknown as WordRow;
      const prompts = this.groupPrompts(
        n,
        extra,
        rows.map((r) => ({ card_id: r.card_id, direction: r.direction })),
        mode,
      );
      const shown = opts.all_prompts ? prompts : prompts.filter((p) => p.show === prompts[0]!.show);
      asked.push(shown.flatMap((p) => p.ask.map((a) => a.card_id)));
      const word = first.type === "word";
      items.push({
        note_id: noteId,
        type: first.type,
        deck: first.deck_name,
        faces: word ? this.lang.dueFaces(n) : { front: n.front, back: n.back },
        ...(word ? { word: this.lang.wordInfo(n) } : {}),
        after_answer: {
          ...(word ? this.lang.afterAnswer(n) : {}),
          trap: n.trap,
          notes: n.notes,
          ...(typeof extra?.example === "string" ? { example: extra.example } : {}),
        },
        is_new: isNew,
        ...(due.ahead && rows.every((r) => r.due > now) ? { ahead_of_schedule: true } : {}),
        prompts: shown,
      });
    }
    const fb = await this.latestFeedback(asked.flat());
    items.forEach((it, i) => {
      const ids = new Set(asked[i]);
      const mine = fb.filter((f) => ids.has(f.card_id)).map(({ card_id: _, ...f }) => f);
      if (mine.length) (it.after_answer as Record<string, unknown>).feedback = mine;
    });
    const { due_review_cards, ...counts } = this.dueCounts(due, now, picked.newCardsAvailable);
    return {
      now: iso(now),
      ask_mode: mode,
      ...(unknownDecks.length ? { unknown_decks: unknownDecks } : {}),
      due_review_cards,
      returned_cards: asked.reduce((a, x) => a + x.length, 0),
      ...counts,
      new_today: this.newTodayView(budget),
      ...(inbox ?? {}),
      notes_returned: items.length,
      items,
    };
  }

  /** Check answers typed in the web UI. Cards are scoped to the user; spelling is strict. */
  async checkAnswers(answers: { card_id: string; answer: string }[]) {
    if (!Array.isArray(answers) || answers.length > 50) throw new UserError("answers must be a list of at most 50");
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `SELECT n.*, c.id AS card_id, c.direction
         FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${t.cards} c ON c.id = j.value
         JOIN ${t.notes} n ON n.id = c.note_id
         WHERE c.user_id = ?1`,
      )
      .bind(this.userId, JSON.stringify(answers.map((a) => a.card_id)))
      .all<WordRow & { card_id: string; direction: D }>();
    const byId = new Map(results.map((r) => [r.card_id, r]));
    return answers.map(({ card_id, answer }) => {
      const r = byId.get(card_id);
      if (!r) throw new UserError(`No card ${card_id}`);
      const extra = parseJson<Rec | null>(r.extra, null);
      const face = r.direction.split(">")[1]!;
      const expected = this.acceptFor(r, face, extra);
      const given = typeof answer === "string" ? answer : "";
      if (r.type !== "word") {
        const v = checkAnswer(face, given, expected);
        return {
          card_id,
          face,
          correct: v.correct,
          close: v.close,
          ...(v.warning ? { warning: v.warning } : {}),
          expected,
        };
      }
      const parts = face === this.lang.targetFace ? this.lang.parts(r, extra) : [];
      // Words in parentheses are optional: "wear (a hat)" also accepts "wear a hat". Only for
      // checking; `expected` (what the learner is shown) stays as it was.
      const checkList = face === "meaning" ? [...expected, ...optionalParenMeanings(r.meaning, extra)] : expected;
      const v = this.lang.check(face, given, checkList, parts);
      return {
        card_id,
        face,
        correct: v.correct,
        close: v.close,
        ...(v.warnings.length ? { warning: v.warnings.join("; ") } : {}),
        ...(v.parts ? { parts: v.parts } : {}),
        expected,
      };
    });
  }

  /** Reviews with teacher feedback, newest first (web UI inbox). */
  async feedbackInbox(opts: { unseen_only?: boolean; limit?: number } = {}) {
    const t = this.t;
    const unseenOnly = opts.unseen_only ? "AND r.feedback_seen_at IS NULL" : "";
    const [list, unseen] = await this.db.batch([
      this.db
        .prepare(
          `SELECT n.*, r.id AS review_id, r.card_id, c.direction, r.rating, r.answer, r.feedback, r.reviewed_at, r.feedback_seen_at
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id JOIN ${t.notes} n ON n.id = c.note_id
           WHERE r.user_id = ? AND r.feedback IS NOT NULL ${unseenOnly}
           ORDER BY r.created_at DESC, r.reviewed_at DESC LIMIT ?`,
        )
        .bind(this.userId, Math.min(opts.limit ?? 30, 100)),
      this.unseenFeedbackStatement(),
    ]);
    const results = (list?.results ?? []) as (WordRow & {
      review_id: string;
      card_id: string;
      direction: D;
      rating: number;
      answer: string | null;
      feedback: string;
      reviewed_at: number;
      feedback_seen_at: number | null;
    })[];
    return {
      unseen: (unseen?.results[0] as { n?: number } | undefined)?.n ?? 0,
      items: results.map((r) => ({
        review_id: r.review_id,
        card_id: r.card_id,
        note_id: r.id,
        type: r.type,
        direction: r.direction,
        faces: r.type === "word" ? this.lang.dueFaces(r) : { front: r.front, back: r.back },
        rating: RATING_NAMES[r.rating] ?? r.rating,
        answer: r.answer,
        feedback: r.feedback,
        reviewed_at: iso(r.reviewed_at),
        seen: r.feedback_seen_at != null,
      })),
    };
  }

  async pendingGrading(opts: { deck?: string; limit?: number } = {}) {
    const { sql, vals } = this.pendingScope(opts.deck);
    const [list, total] = await this.db.batch([
      this.db
        .prepare(
          `SELECT p.id AS pending_id, p.card_id, p.answer, p.answered_at, p.source, c.direction, c.state, n.*, d.name AS deck_name ${sql} ORDER BY p.answered_at LIMIT ?`,
        )
        .bind(...vals, Math.min(opts.limit ?? 50, 200)),
      this.db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...vals),
    ]);
    const results = (list?.results ?? []) as (WordRowWithDeck & {
      pending_id: string;
      card_id: string;
      answer: string | null;
      answered_at: number;
      source: string;
      direction: D;
      state: number;
    })[];
    return {
      pending: (total?.results[0] as { n?: number } | undefined)?.n ?? 0,
      items: results.map((r) => {
        const extra = parseJson<Rec | null>(r.extra, null);
        const [shown, asked] = r.direction.split(">") as [string, string];
        const parts = r.type === "word" && asked === this.lang.targetFace ? this.lang.parts(r, extra) : [];
        return {
          card_id: r.card_id,
          note_id: r.id,
          deck: r.deck_name,
          type: r.type,
          direction: r.direction,
          shown,
          asked,
          faces: r.type === "word" ? this.lang.dueFaces(r) : { front: r.front, back: r.back },
          ...(r.type === "word" ? this.lang.afterAnswer(r) : {}),
          accept: this.acceptFor(r, asked, extra),
          ...(parts.length ? { parts } : {}),
          trap: r.trap,
          notes: r.notes,
          ...(extra ? { extra } : {}),
          answer: r.answer,
          answered_at: iso(r.answered_at),
          source: r.source,
          is_new: r.state === 0,
        };
      }),
    };
  }

  // ---------- sessions ----------

  /**
   * One session_end `seen` entry, matched like a content review (folded word, qualifier /
   * deck / meaning narrow, phonetic fallback flagged fuzzy), else created with the deck's
   * default directions when meaning is given.
   */
  private resolveSeen(
    q: Rec,
    i: number,
    ctx: {
      wordNotes: () => WordRowWithDeck[];
      defaultDeckName: string | null;
      deckFor: (name: string) => DeckInfo<D>;
      w: CoreWrites<NI, NU>;
      register: (p: { insert: NI; cardIds: Map<D, string>; deck: DeckInfo<D> }) => WordRowWithDeck;
    },
  ): SeenResolution {
    const L = this.lang;
    const word = L.cleanText(text(q[this.wc]));
    if (!word) throw new UserError(`seen[${i}]: give ${this.wc} (or a plain string)`);
    const secCol = L.identity?.secondary;
    const secondary = secCol ? L.normalizeField(secCol, q[secCol]) : null;
    const m = matchWord(L, ctx.wordNotes(), {
      word,
      qualifier: q[this.qc] as string | null | undefined,
      deck: q.deck as string | null | undefined,
      meaning: q.meaning as string | null | undefined,
      strict: true,
      secondary,
    });
    const found = (n: WordRowWithDeck, extra: Rec = {}) => ({
      note_id: n.id,
      faces: { ...this.faceFields(n), ...extra },
    });
    if (m.status === "found") return found(m.note!, m.fuzzy ? { fuzzy: true } : {});
    const candidates = m.candidates.map((n) => this.matched(n));
    if (m.status === "ambiguous")
      return { status: "ambiguous", reason: `several notes match; give ${this.qc}, deck or meaning`, candidates };
    const meaning = clean(q.meaning as string | null | undefined);
    const deckName = clean(q.deck as string | null | undefined) ?? ctx.defaultDeckName;
    if (!meaning || !deckName || (m.case_mismatch && !secondary))
      return {
        status: "unmatched",
        reason:
          m.case_mismatch && !secondary
            ? `no note "${word}" with this capitalization; the candidates are other words`
            : !meaning
              ? "no such note; give meaning to create it"
              : "no such note and no deck to create it in",
        candidates,
      };
    const winput: Rec = {};
    for (const k of L.reviewCreateFields) winput[k] = q[k];
    const pw = this.parseWord({ ...winput, [this.wc]: word, meaning } as unknown as WI);
    if (!pw) throw new UserError(`seen[${i}]: cannot create "${word}"`);
    const deck = ctx.deckFor(deckName);
    const enabled = deck.default_directions ?? L.defaultWordDirections;
    const p = this.planNewNote(ctx.w, deck, { type: "word", ...pw.fields, ...pw.keys }, enabled, { extra: pw.extra });
    return { ...found(ctx.register({ ...p, deck })), created: true };
  }

  async sessionStart(opts: {
    decks?: string[];
    since?: string | number;
    tz?: string;
    kind?: "text" | "voice";
    include_due?: boolean;
    due_limit?: number;
    ask_mode?: AskMode;
    compact?: boolean;
    include_held_cards?: boolean;
  }) {
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const allDecks = await this.listDecks();
    const wanted = opts.decks?.length ? opts.decks.map((d) => d.trim()) : null;
    const unknown = wanted ? wanted.filter((d) => !allDecks.some((x) => x.name === d)) : [];
    const decks = wanted ? allDecks.filter((d) => wanted.includes(d.name)) : allDecks;
    const { sessionId, since, sinceSource, openSessions, recentLessons, patterns, extras } = await this.openSession(
      { since: opts.since, tz, kind: opts.kind, decks: wanted },
      now,
    );
    const perDeck = await this.deckOverview(decks, since, now, this.lang.defaultWordDirections);
    const newToday = await this.newToday(now, tz);
    const due =
      !opts.compact && (opts.include_due ?? true)
        ? await this.getDue({
            decks: decks.map((d) => d.name),
            limit: opts.due_limit ?? 20,
            ask_mode: opts.ask_mode,
            new_today: newToday,
          })
        : null;
    return this.sessionBrief({
      sessionId,
      now,
      tz,
      since,
      sinceSource,
      unknown,
      openSessions,
      recentLessons,
      patterns,
      perDeck,
      due,
      compact: opts.compact,
      includeHeldCards: opts.include_held_cards,
      extras,
      newToday,
    });
  }

  /**
   * Nudges by content: {<word>, <qualifier>?, <secondary>?} for a word (matched like a review,
   * fuzzy matches flagged), {front} / {front_contains, back_contains} for a basic note.
   */
  protected override async matchNudgeNotes(items: readonly NudgeInput[]): Promise<NudgeNoteMatch[]> {
    const L = this.lang;
    const str = (v: unknown) => (typeof v === "string" ? clean(v) : null);
    const parsed = items.map((it) => {
      const kind = str(it.front)
        ? "basic"
        : str(it[this.wc])
          ? "word"
          : str(it.front_contains) || str(it.back_contains)
            ? "contains"
            : null;
      if (!kind)
        throw new UserError(
          `A nudge without card_id needs ${this.wc} (+${this.qc}) for a word, or front / front_contains / back_contains for a basic note`,
        );
      if (it.direction && !(kind === "word" ? this.isWordDir(it.direction) : this.isBasicDir(it.direction)))
        throw new UserError(`Nudge direction ${it.direction} is not a ${kind === "word" ? "word" : "basic"} direction`);
      return { kind, it };
    });
    const needBasics = parsed.some((p) => p.kind !== "word");
    const [pool, basicPool] = await Promise.all([
      this.wordCandidates(parsed.filter((p) => p.kind === "word").map((p) => str(p.it[this.wc])!)),
      needBasics ? this.basicNotes() : Promise.resolve([] as WordRowWithDeck[]),
    ]);
    return parsed.map(({ kind, it }): NudgeNoteMatch => {
      const deck = str(it.deck);
      let m: WordMatch;
      if (kind === "word") {
        const secCol = L.identity?.secondary;
        m = matchWord(L, pool, {
          word: str(it[this.wc])!,
          qualifier: str(it[this.qc]),
          deck,
          strict: true,
          secondary: secCol ? L.normalizeField(secCol, it[secCol]) : null,
        });
      } else if (kind === "contains") {
        const c = matchContains(basicPool, {
          front_contains: str(it.front_contains),
          back_contains: str(it.back_contains),
          deck,
        });
        m = c.status === "found" ? { ...c, candidates: [] } : c;
      } else {
        const key = this.textKey(str(it.front));
        let hits = basicPool.filter((n) => this.textKey(n.front) === key);
        const inDeck = deck ? hits.filter((n) => n.deck_name === deck) : [];
        if (hits.length > 1 && inDeck.length) hits = inDeck;
        m =
          hits.length === 1
            ? { status: "found", note: hits[0], candidates: [], deck_mismatch: !!deck && hits[0]!.deck_name !== deck }
            : { status: hits.length ? "ambiguous" : "not_found", candidates: hits };
      }
      if (m.status === "found")
        return {
          note_id: m.note!.id,
          ...(m.fuzzy ? { fuzzy: true } : {}),
          ...(m.deck_mismatch ? { deck_mismatch: true } : {}),
        };
      const candidates = m.candidates.map((n) => this.brief(n));
      return m.status === "ambiguous"
        ? { status: "ambiguous", reason: `several notes match; retry with ${this.qc}, deck or card_id`, candidates }
        : { status: "unmatched", reason: "no such note", candidates };
    });
  }

  /**
   * Close a study session in ONE atomic batch (see endSession). The result has one block per
   * review; session_end's default compact form is compactSessionEnd of it.
   */
  async sessionEnd(sessionId: string, input: SessionEndBody<WI, RI>) {
    const r = await this.endSession(sessionId, input, false);
    if ("dry_run" in r) throw new Error("unreachable: dry run result");
    return r;
  }

  /** session_end dry_run: plan the same batch, write nothing, report what would happen. */
  async sessionEndDryRun(sessionId: string, input: SessionEndBody<WI, RI>) {
    const r = await this.endSession(sessionId, input, true);
    if (!("dry_run" in r)) throw new Error("unreachable: real result");
    return r;
  }

  /**
   * Close a session in ONE atomic batch: add_words / add_basic, then reviews (by card_id or
   * by content {word, qualifier?, direction} / {front}), then the session end. Unknown words
   * are created when meaning is given. parts are kept in the history. `dryRun`: plan only.
   */
  private async endSession(sessionId: string, input: SessionEndBody<WI, RI>, dryRun: boolean) {
    const now = this.clock();
    const tz = this.tz(input.tz);
    const reviews = input.reviews ?? [];
    const addWords = input.add_words ?? [];
    const addBasic = input.add_basic ?? [];
    const wc = this.wc;
    const qc = this.qc;
    const L = this.lang;
    if (reviews.length > 300) throw new UserError("At most 300 reviews per session_end");
    if (addWords.length > 200 || addBasic.length > 200)
      throw new UserError("At most 200 add_words and 200 add_basic per session_end");

    const { session, requestHash, appending, duplicate } = await this.beginSessionEnd(sessionId, input, input.append);
    if (duplicate)
      return dryRun
        ? { ...duplicate, dry_run: true as const, problems: [] }
        : { ...duplicate, reviews: [], problems: [], notes_created: [], add_words: [], add_basic: [] };
    // Teaching items, results and plan: validated now (throws), written in the same batch.
    const teach = await this.planTeaching(input, sessionId, now, tz);
    const defaultSource: ReviewSource = input.source ?? (session.kind === "voice" ? "lesson" : "chat");
    const rw = (r: RI) => r as unknown as Rec;
    const wordOf = (r: RI) => clean(rw(r)[wc] as string | null | undefined);
    const allDirs = [...L.wordDirections, ...L.basicDirections] as readonly string[];

    // ---- validation ----
    const parsedReviews = reviews.map((r, i) => {
      const rating = RATINGS[r.rating];
      if (!rating) throw new UserError(`reviews[${i}]: unknown rating "${r.rating}" (again|hard|good|easy)`);
      let at: number;
      try {
        at = this.parseReviewTime(r.reviewed_at, now, tz);
      } catch (e) {
        throw new UserError(`reviews[${i}]: ${(e as Error).message}`);
      }
      const kind = r.card_id
        ? "card"
        : clean(r.front)
          ? "basic"
          : wordOf(r)
            ? "word"
            : clean(r.front_contains) || clean(r.back_contains)
              ? "contains"
              : null;
      if (!kind)
        throw new UserError(
          `reviews[${i}]: give card_id, ${wc} (+${qc}) for a word, or front (or front_contains / back_contains) for a basic note`,
        );
      let direction = r.direction;
      if (direction && !allDirs.includes(direction))
        throw new UserError(`reviews[${i}]: unknown direction "${direction}" (${allDirs.join(", ")})`);
      if (kind === "word") {
        if (!direction)
          throw new UserError(`reviews[${i}]: direction is required for a word (${L.wordDirections.join(" or ")})`);
        if (!this.isWordDir(direction)) throw new UserError(`reviews[${i}]: ${direction} is not a word direction`);
      }
      if (kind === "basic" || kind === "contains") {
        direction ??= "front>back" as D;
        if (!this.isBasicDir(direction)) throw new UserError(`reviews[${i}]: ${direction} is not a basic direction`);
      }
      return { i, r, rating, at, timeGiven: r.reviewed_at != null && r.reviewed_at !== "", kind, direction };
    });
    this.spreadVoiceTimes(session, parsedReviews, now);
    const words = addWords.map((x, i) => {
      const p = this.parseWord(x, tz);
      if (!p) throw new UserError(`add_words[${i}]: needs ${wc} (or entry) and meaning`);
      return { ...p, deckName: clean(x.deck) };
    });
    const basics = addBasic.map((b, i) => {
      const p = this.parseBasic(withAccept(b), tz);
      if (!p) throw new UserError(`add_basic[${i}]: needs front and back`);
      return { ...p, deckName: clean(b.deck) };
    });

    // ---- reads ----
    const decks = await this.loadDecks();
    const w = this.writes(now);
    const deckFor = this.deckResolver(w, decks);
    const sessionDecks = parseJson<string[] | null>(session.decks, null);
    const defaultDeckName =
      clean(input.deck) ??
      (sessionDecks?.length === 1 ? sessionDecks[0]! : decks.size === 1 ? [...decks.keys()][0]! : null);
    const needDeck = (name: string | null, what: string) => {
      const n = name ?? defaultDeckName;
      if (!n) throw new UserError(`${what}: no deck given (set deck on the entry or session_end.deck)`);
      return deckFor(n);
    };
    const basicItems = basics.map((x, i) => ({ ...x, deck: needDeck(x.deckName, `add_basic[${i}]`) }));
    const cardIds = parsedReviews.filter((p) => p.kind === "card").map((p) => p.r.card_id!);
    const needBasics = basics.length > 0 || parsedReviews.some((p) => p.kind === "basic" || p.kind === "contains");
    const [pool, basicPool, idCards] = await Promise.all([
      this.wordCandidates([
        ...parsedReviews.filter((p) => p.kind === "word").map((p) => wordOf(p.r)!),
        ...words.map((x) => x.word),
        ...(input.seen ?? []).map((x) => (typeof x === "string" ? x : text(x[wc]))).filter(Boolean),
      ]),
      needBasics ? this.basicNotes() : Promise.resolve([] as WordRowWithDeck[]),
      cardIds.length ? this.cardsByIds(cardIds) : Promise.resolve([] as CardRow<D>[]),
    ]);
    // A word that already exists keeps its note's deck; a deck is only required to create one.
    const existingDeck = (x: (typeof words)[number]) => {
      const fold = this.lang.cols.fold;
      const exact = pool.filter((n) => n.type === "word" && n.form_key === x.keys.form_key);
      const loose =
        x.qualifier && !this.lang.identity?.qualified
          ? []
          : pool.filter(
              (n) =>
                n.type === "word" &&
                n[fold] === x.keys[fold] &&
                (!x.qualifier || !n[this.qc] || n[this.qc] === x.qualifier) &&
                (this.lang.identity?.sameCase(text(n[this.wc]), x.word) ?? true),
            );
      const hits = exact.length ? exact : loose;
      return hits.length === 1 ? hits[0]!.deck_name : null;
    };
    const wordItems = words.map((x, i) => ({
      ...x,
      deck: needDeck(x.deckName ?? (defaultDeckName ? null : existingDeck(x)), `add_words[${i}]`),
    }));
    const notes = new Map<string, WordRowWithDeck>([...pool, ...basicPool].map((n) => [n.id, n]));
    for (const n of await this.notesByIds([...new Set(idCards.map((c) => c.note_id))].filter((id) => !notes.has(id))))
      notes.set(n.id, n);
    const cardsList = await this.cardsOfNotes([...notes.keys()]);
    const cardsByNote = new Map<string, Map<D, CardRow<D>>>();
    const cardById = new Map<string, CardRow<D>>();
    const addCard = (c: CardRow<D>) => {
      const m = cardsByNote.get(c.note_id) ?? new Map<D, CardRow<D>>();
      m.set(c.direction, c);
      cardsByNote.set(c.note_id, m);
      cardById.set(c.id, c);
    };
    for (const list of cardsList.values()) list.forEach(addCard);

    // ---- plan new notes first ----
    const createdNotes: Record<string, unknown>[] = [];
    const plannedInserts = new Map<string, NI>();
    const registerPlanned = (p: { insert: NI; cardIds: Map<D, string>; deck: DeckInfo<D> }, via: string) => {
      const row = this.rowOf(p.insert, p.deck.name, now);
      notes.set(row.id, row);
      if (row.type === "basic") basicPool.push(row);
      plannedInserts.set(row.id, p.insert);
      for (const [d, cid] of p.cardIds)
        addCard({ ...emptyState(now), id: cid, note_id: row.id, direction: d, suspended: 0, created_at: now });
      createdNotes.push({
        note_id: row.id,
        deck: p.deck.name,
        via,
        ...this.faceFields(row),
        cards: [...p.cardIds.keys()],
      });
      return row;
    };
    const wordPool = [...pool];
    const mergeCards = new Map<string, CardRow<D>[]>([...cardsList].map(([k, v]) => [k, [...v]]));
    const wordsOut = this.planWords(w, wordItems, wordPool, mergeCards, input.on_conflict ?? "skip");
    wordsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_words"));
    const basicsOut = this.planBasics(w, basicItems, this.basicIndex(basicPool));
    basicsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_basic"));

    // ---- resolve reviews ----
    const problems: EntryProblem[] = [];
    const resolved: {
      p: (typeof parsedReviews)[number];
      card: CardRow<D>;
      note: WordRowWithDeck;
      noteCreated: boolean;
      cardCreated: boolean;
      deckMismatch?: boolean;
      fuzzy?: boolean;
      qualifierMismatch?: boolean;
    }[] = [];
    const enabledPatch = new Map<string, Set<D>>();
    const echo = (r: RI) =>
      Object.fromEntries(
        Object.entries({
          card_id: r.card_id,
          deck: r.deck,
          [wc]: rw(r)[wc],
          [qc]: rw(r)[qc],
          front: r.front,
          front_contains: r.front_contains,
          back_contains: r.back_contains,
          direction: r.direction,
          rating: r.rating,
        }).filter(([, v]) => v != null),
      );
    const wordNotes = () => [...notes.values()].filter((n) => n.type === "word");

    for (const p of parsedReviews) {
      const { r } = p;
      if (p.kind === "card") {
        const c = cardById.get(r.card_id!);
        if (!c) problems.push({ index: p.i, status: "unmatched", reason: `no card ${r.card_id}`, input: echo(r) });
        else resolved.push({ p, card: c, note: notes.get(c.note_id)!, noteCreated: false, cardCreated: false });
        continue;
      }
      let note: WordRowWithDeck | undefined;
      let noteCreated = false;
      let deckMismatch = false;
      let fuzzy = false;
      let qualifierMismatch = false;
      let candidates: WordRowWithDeck[] = [];
      if (p.kind === "word") {
        const secCol = L.identity?.secondary;
        const secondary = secCol ? L.normalizeField(secCol, rw(r)[secCol]) : null;
        const m = matchWord(L, wordNotes(), {
          word: wordOf(r)!,
          qualifier: rw(r)[qc] as string | null | undefined,
          deck: r.deck,
          meaning: r.meaning,
          strict: true,
          secondary,
        });
        if (m.status === "not_found" && m.case_mismatch && !secondary) {
          // "morgen" when only "der Morgen" exists: another word, or a typo? Don't guess.
          problems.push({
            index: p.i,
            status: "case_mismatch",
            reason: `no note "${wordOf(r)}" with this capitalization; the candidates are other words. Use the note's spelling or card_id, or give ${secCol ?? qc} (and meaning) to create a new word`,
            input: echo(r),
            candidates: m.candidates.map((n) => this.matched(n)),
          });
          continue;
        }
        if (m.status === "ambiguous") {
          problems.push({
            index: p.i,
            status: "ambiguous",
            reason: `several notes match; retry with ${qc}${secCol ? `, ${secCol}` : ""}, deck, meaning or card_id`,
            input: echo(r),
            candidates: m.candidates.map((n) => this.matched(n)),
          });
          continue;
        }
        if (m.status === "found") {
          note = m.note;
          deckMismatch = !!m.deck_mismatch;
          fuzzy = !!m.fuzzy;
          qualifierMismatch = !!m.qualifier_mismatch;
        }
        candidates = m.candidates;
      } else if (p.kind === "contains") {
        const m = matchContains(basicPool, r);
        if (m.status !== "found") {
          // A fragment can't create a note; word notes that contain it are suggested.
          const words =
            m.status === "ambiguous" ? [] : await this.wordsContaining(r.front_contains ?? r.back_contains ?? "");
          problems.push({
            index: p.i,
            status: m.status === "ambiguous" ? "ambiguous" : "unmatched",
            reason:
              m.status === "ambiguous"
                ? "several basic notes contain this text; retry with a longer fragment, deck or card_id"
                : words.length
                  ? "no basic note contains this text; word notes do (word_candidates): rate them by word or card_id"
                  : "no basic note contains this text",
            input: echo(r),
            ...(m.candidates.length ? { candidates: m.candidates.map((n) => this.brief(n)) } : {}),
            ...(words.length ? { word_candidates: words } : {}),
          });
          continue;
        }
        note = m.note;
        deckMismatch = !!m.deck_mismatch;
      } else {
        const key = this.textKey(r.front);
        let hits = basicPool.filter((n) => this.textKey(n.front) === key);
        if (hits.length > 1 && r.deck)
          hits = hits.filter((n) => n.deck_name === r.deck).length ? hits.filter((n) => n.deck_name === r.deck) : hits;
        if (hits.length > 1) {
          problems.push({
            index: p.i,
            status: "ambiguous",
            reason: "several notes match; retry with deck or card_id",
            input: echo(r),
            candidates: hits.map((n) => this.brief(n)),
          });
          continue;
        }
        if (hits[0]) {
          note = hits[0];
          deckMismatch = !!r.deck && note.deck_name !== r.deck;
        }
      }
      if (!note) {
        const deckName = clean(r.deck) ?? defaultDeckName;
        const missing = p.kind === "word" ? (!clean(r.meaning) ? "meaning" : null) : !clean(r.back) ? "back" : null;
        if (missing || !deckName) {
          problems.push({
            index: p.i,
            status: "unmatched",
            reason: missing ? `no such note; give ${missing} to create it` : "no such note and no deck to create it in",
            input: echo(r),
            ...(candidates.length ? { candidates: candidates.map((n) => this.brief(n)) } : {}),
          });
          continue;
        }
        const deck = deckFor(deckName);
        const dir = p.direction!;
        if (p.kind === "word") {
          const winput: Rec = {};
          for (const k of L.reviewCreateFields) winput[k] = rw(r)[k];
          const pw = this.parseWord({
            ...winput,
            meaning: r.meaning!,
            notes: r.notes,
            trap: r.trap,
            tags: r.tags,
          } as unknown as WI)!;
          const enabled = [...new Set([...(deck.default_directions ?? L.defaultWordDirections), dir])];
          note = registerPlanned(
            {
              ...this.planNewNote(w, deck, { type: "word", ...pw.fields, ...pw.keys }, enabled, {
                ...r,
                extra: pw.extra,
              }),
              deck,
            },
            "review",
          );
        } else {
          note = registerPlanned(
            {
              ...this.planNewNote(
                w,
                deck,
                { type: "basic", front: L.cleanText(r.front), back: L.cleanText(r.back) },
                [...new Set<D>(["front>back" as D, dir])],
                r,
              ),
              deck,
            },
            "review",
          );
        }
        noteCreated = true;
      }
      const dir = p.direction!;
      if (!this.dirForType(dir, note.type)) {
        problems.push({
          index: p.i,
          status: "not_applicable",
          reason: `${dir} is not a ${note.type} direction`,
          input: echo(r),
          candidates: [this.brief(note)],
        });
        continue;
      }
      let card = cardsByNote.get(note.id)?.get(dir);
      let cardCreated = false;
      if (!card) {
        card = { ...emptyState(now), id: this.id(), note_id: note.id, direction: dir, suspended: 0, created_at: now };
        w.cards.push([card.id, note.id, dir]);
        addCard(card);
        cardCreated = true;
        const planned = plannedInserts.get(note.id);
        if (planned)
          planned.enabled_directions = JSON.stringify([...new Set([...JSON.parse(planned.enabled_directions), dir])]);
        else {
          const set = enabledPatch.get(note.id) ?? new Set(parseJson<D[]>(note.enabled_directions, []));
          set.add(dir);
          enabledPatch.set(note.id, set);
        }
      }
      resolved.push({ p, card, note, noteCreated, cardCreated, deckMismatch, fuzzy, qualifierMismatch });
    }
    for (const [id, set] of enabledPatch) w.patchNote({ id, enabled_directions: JSON.stringify([...set]) } as NU);
    const seenOut = this.planSeen(w, sessionId, input.seen, now, tz, (x, i) =>
      this.resolveSeen(typeof x === "string" ? { [wc]: x } : x, i, {
        wordNotes,
        defaultDeckName,
        deckFor,
        w,
        register: (p) => registerPlanned(p, "seen"),
      }),
    );
    problems.push(...seenOut.problems);

    if (appending) {
      const seen = await this.savedReviewKeys(sessionId);
      for (let k = resolved.length - 1; k >= 0; k--) {
        const x = resolved[k]!;
        if (x.p.timeGiven && seen.has(`${x.card.id}|${x.p.rating}|${x.p.at}`)) {
          problems.push({
            index: x.p.i,
            status: "duplicate",
            reason: "already saved in this session (same card, rating and time); skipped",
            input: echo(x.p.r),
          });
          resolved.splice(k, 1);
        }
      }
      problems.sort((a, b) => a.index - b.index);
    }

    const { final, entries, siblings } = await this.planRatings(
      w,
      resolved.map(({ p, card }) => ({
        card,
        rating: p.rating,
        at: p.at,
        timeGiven: p.timeGiven,
        source: p.r.source ?? input.source,
        defaultSource,
        answer: p.r.answer ?? null,
        session_id: sessionId,
        verified: p.r.verified,
        early: p.r.early,
        feedback: p.r.feedback,
        parts: p.r.parts,
      })),
      { tz },
    );
    const ratingCounts = { again: 0, hard: 0, good: 0, easy: 0 };
    resolved.forEach(({ p }) => ratingCounts[p.r.rating]++);
    const summary = {
      reviews_applied: resolved.length,
      ratings: ratingCounts,
      notes_created: createdNotes.length,
      problems: problems.length,
      deck_mismatch: resolved.filter((x) => x.deckMismatch).length,
      fuzzy_matches: resolved.filter((x) => x.fuzzy).length,
      graded_pending: entries.filter((e) => e.graded).length,
      ...(siblings.pushed ? { siblings_pushed: siblings.pushed } : {}),
      ...(seenOut.seen.length ? { seen: seenOut.seen.length } : {}),
      ...(appending ? { appended: true, previous: parseJson(session.summary, null) } : {}),
    };
    const progress = await this.lessonProgress(sessionId, entries, final);
    if (progress) (summary as Record<string, unknown>).recalled = progress.recalled;
    // Nudges go in the same batch; a card rated above keeps its review instead.
    const nudged = await this.planNudges(
      w,
      input.nudges ?? [],
      now,
      tz,
      new Set(entries.map((e) => e.card.id)),
      siblings.cards,
    );
    const nudgeSum = nudgeOutcome(nudged);
    if (input.nudges?.length) {
      (summary as Record<string, unknown>).nudges = nudgeSum.applied;
      if (nudgeSum.problems) (summary as Record<string, unknown>).nudge_problems = nudgeSum.problems;
    }
    const looseFlags = (x: (typeof resolved)[number]) => ({
      ...(x.fuzzy ? { fuzzy: true, [`matched_${wc}`]: x.note[wc] } : {}),
      ...(x.qualifierMismatch
        ? { [L.qualifierMismatch]: { given: rw(x.p.r)[qc] ?? rw(x.p.r)[wc], stored: x.note[qc] } }
        : {}),
      ...(x.deckMismatch ? { deck_mismatch: { requested: x.p.r.deck, actual: x.note.deck_name } } : {}),
    });
    if (dryRun) {
      const via = new Map(createdNotes.map((n) => [n.note_id, n.via]));
      const dry = dryRunSessionEnd({
        sessionId,
        summary,
        reviews: resolved.map((x) => ({
          index: x.p.i,
          note_id: x.note.id,
          card_id: x.card.id,
          direction: x.card.direction,
          faces: this.faceFields(x.note),
          newNote: x.noteCreated ? "review" : ((via.get(x.note.id) as "add_words" | "add_basic" | undefined) ?? false),
          cardCreated: x.cardCreated,
          flags: looseFlags(x),
        })),
        problems,
        notesCreated: createdNotes as (Record<string, unknown> & { note_id: string })[],
        addWords: wordsOut,
        addBasic: basicsOut,
        nudges: nudged,
      });
      return teach ? { ...dry, teaching: teach.report } : dry;
    }
    if (teach) w.post.push(...teach.stmts);
    this.closeSession(w, session, summary, requestHash, now, input, appending);
    await this.commit(w);

    const base = {
      session_id: sessionId,
      started_at: iso(session.started_at),
      ended_at: iso(now),
      ...(appending ? { appended_to_ended_session: true } : {}),
      ...(session.closed_by === "auto" ? { was_auto_closed: true } : {}),
    };
    return {
      ...(progress ? { progress } : {}),
      ...(nudged.nudges.length ? { nudges: nudged.nudges } : {}),
      ...(nudged.problems.length ? { nudge_problems: nudged.problems } : {}),
      ...base,
      summary,
      ...(teach ? { teaching: teach.report } : {}),
      reviews: resolved.map(
        ({ p, card, note, noteCreated, cardCreated, deckMismatch, fuzzy, qualifierMismatch }, k) => {
          const { state, replayed } = final.get(card.id)!;
          const e = entries[k]!;
          return {
            index: p.i,
            card_id: card.id,
            ...this.faceFields(note),
            note_id: note.id,
            direction: card.direction,
            rating: p.r.rating,
            reviewed_at: iso(e.at),
            replayed_history: replayed,
            state: STATE_NAMES[state.state],
            next_due: iso(state.due),
            interval_days: p.r.early ? null : intervalDays(state, e.at),
            ...(p.r.parts ? { parts: p.r.parts } : {}),
            ...(e.graded
              ? { graded_pending_answer: { answer: e.graded.answer, answered_at: iso(e.graded.answered_at) } }
              : {}),
            ...(p.r.feedback ? { feedback: p.r.feedback } : {}),
            ...(noteCreated ? { note_created: true } : {}),
            ...(cardCreated && !noteCreated ? { card_created: true } : {}),
            ...(card.suspended ? { suspended: true } : {}),
            ...(p.r.verified === false ? { verified: false } : {}),
            ...(p.r.early ? { early: true, schedule_changed: false } : {}),
            // Matched by sound only (speech-to-text spelling): check it's the intended word.
            ...(fuzzy ? { fuzzy: true, [`matched_${wc}`]: note[wc] } : {}),
            ...(qualifierMismatch
              ? { [L.qualifierMismatch]: { given: rw(p.r)[qc] ?? rw(p.r)[wc], stored: note[qc] } }
              : {}),
            ...(deckMismatch ? { deck_mismatch: { requested: p.r.deck, actual: note.deck_name } } : {}),
          };
        },
      ),
      ...(seenOut.seen.length ? { seen: seenOut.seen } : {}),
      problems,
      notes_created: createdNotes,
      add_words: wordsOut.map(({ planned: _, ...o }) => o),
      add_basic: basicsOut.map(({ planned: _, ...o }) => o),
    };
  }
}

/** Meanings with their parentheses unwrapped ("wear (a hat)" → "wear a hat"), whole and split on , ; / */
function optionalParenMeanings(meaning: string | null, extra: Rec | null): string[] {
  const alts = Array.isArray(extra?.alt_meanings) ? extra.alt_meanings : [];
  const out = new Set<string>();
  for (const m of [meaning, ...alts]) {
    if (typeof m !== "string") continue;
    const u = unwrapParens(m);
    if (!u) continue;
    out.add(u);
    for (const p of u.split(/[,;/、；]/)) if (p.trim()) out.add(p.trim());
  }
  return [...out];
}
