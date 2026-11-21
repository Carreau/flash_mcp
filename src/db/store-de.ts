import {
  type DeArticle,
  type DeNote,
  acceptedAnswersDe,
  answerPartsDe,
  foldDe,
  formKeyDe,
  koelnerPhonetik,
  matchKeyDe,
  parseGermanEntry,
} from "../lang/de";
import { csvObjects, splitTags } from "../model/csv";
import { levenshtein } from "../model/grading";
import { RATINGS, type RatingName, STATE_NAMES, type SchedState, emptyState, retrievability } from "../model/scheduler";
import { FALLBACK_TZ } from "../model/time";
import {
  type CoreCardRow,
  type DeckInfo as CoreDeckInfo,
  FIELD_MAX,
  type ReviewSource,
  type ScheduleArg,
  StoreCore,
  UserError,
  clean,
  dedupe,
  groupBy,
  intervalDays,
  iso,
  parseJson,
  round2,
} from "./core";
import { DE_SCHEMA } from "./schema";
import type { BaseNoteFieldUpdate, BaseNoteInsert, Writes as CoreWrites } from "./writes";

// The German store: StoreCore on the de_* tables plus the German note model
// (lemma/article/plural/... faces, directions de>meaning / meaning>de, identity by
// article + folded lemma, lookup by folded lemma then Kölner Phonetik).

export const DE_WORD_DIRECTIONS = ["de>meaning", "meaning>de"] as const;
export const DE_BASIC_DIRECTIONS = ["front>back", "back>front"] as const;
export const DE_DIRECTIONS = [...DE_WORD_DIRECTIONS, ...DE_BASIC_DIRECTIONS] as const;
export type DeDirection = (typeof DE_DIRECTIONS)[number];
export const DEFAULT_DE_WORD_DIRECTIONS: readonly DeDirection[] = ["de>meaning", "meaning>de"];
export const DE_ASK_MODES = ["grouped", "single"] as const;
export type DeAskMode = (typeof DE_ASK_MODES)[number];
export type OnConflictDe = "skip" | "update" | "merge";
type NoteType = "word" | "basic";

/** Word face columns (besides meaning). */
const WORD_FIELDS = ["lemma", "article", "plural", "pos", "verb_forms", "separable", "meaning"] as const;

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
export type DeNoteUpdate = BaseNoteFieldUpdate & Partial<Omit<DeNoteInsert, keyof BaseNoteInsert>>;
type NoteRow = DeNoteInsert & { created_at: number; updated_at: number };
type NoteWithDeck = NoteRow & { deck_name: string };
type CardRow = CoreCardRow<DeDirection>;
type DeckInfo = CoreDeckInfo<DeDirection>;
type Writes = CoreWrites<DeNoteInsert, DeNoteUpdate>;

/** A German word. `lemma` may be a raw teacher entry ("der Kuchen, die Kuchen", "auf|stehen"), or give `entry`. */
export interface WordInputDe {
  lemma?: string | null;
  entry?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
  meaning: string;
  notes?: string | null;
  trap?: string | null;
  tags?: string[];
  directions?: DeDirection[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  schedule?: ScheduleArg | null;
}

export interface BasicInputDe {
  front: string;
  back: string;
  accept?: string[] | null;
  reversible?: boolean;
  notes?: string | null;
  trap?: string | null;
  tags?: string[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  schedule?: ScheduleArg | null;
}

export interface NoteUpdateDe {
  deck?: string;
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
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

export interface SessionReviewDe {
  card_id?: string;
  deck?: string;
  lemma?: string;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  meaning?: string;
  front?: string;
  back?: string;
  direction?: DeDirection;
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
  parts?: { article?: boolean; word?: boolean; plural?: boolean } | null;
}

export interface BulkRowDe {
  deck?: string;
  entry?: string | null;
  lemma?: string | null;
  article?: string | null;
  plural?: string | null;
  pos?: string | null;
  verb_forms?: string | null;
  separable?: string | null;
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

// ---------- helpers ----------

const cleanDe = (v: string | null | undefined) => clean(v)?.normalize("NFC") ?? null;
const isWordDir = (d: string) => (DE_WORD_DIRECTIONS as readonly string[]).includes(d);
const isBasicDir = (d: string) => (DE_BASIC_DIRECTIONS as readonly string[]).includes(d);
const dirForType = (d: string, type: NoteType) => (type === "word" ? isWordDir(d) : isBasicDir(d));
/** Basic notes compare folded, letters and digits only. */
const textKey = (s: string | null | undefined) => foldDe(s ?? "").replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
const basicKey = (front: string | null | undefined, back: string | null | undefined) => `${textKey(front)}\t${textKey(back)}`;
const NO_PLURAL = /^([-‐-―−–]+|kein(e)?\s+(plural|mehrzahl))$/i;

/** Meaning parts for loose comparison: "to get, receive (sth)" → {get, receive}. */
function meaningSet(m: string | null | undefined) {
  return new Set(
    (m ?? "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .split(/[,;/]/)
      .map((x) => x.replace(/^\s*(to|the|a|an)\s+/, "").replace(/\s+/g, " ").trim())
      .filter(Boolean),
  );
}
function meaningOverlaps(a: string | null | undefined, b: string | null | undefined) {
  const x = meaningSet(a);
  for (const y of meaningSet(b)) for (const v of x) if (v === y || v.includes(y) || y.includes(v)) return true;
  return false;
}

/** The German face as shown: "der Schlüssel", else the lemma. */
export function deFace(n: { lemma: string | null; article: string | null }) {
  return n.article ? `${n.article} ${n.lemma}` : (n.lemma ?? "");
}
/** Full form given after the answer: "der Schlüssel, die Schlüssel" / "backen (er backt, hat gebacken)". */
function fullForm(n: NoteRow) {
  let s = deFace(n);
  if (n.plural) s += `, ${n.plural}`;
  if (n.verb_forms) s += ` (${n.verb_forms})`;
  return s;
}
function asDeNote(n: NoteRow, extra: Record<string, unknown> | null): DeNote {
  return {
    lemma: n.lemma ?? "",
    article: n.article,
    plural: n.plural,
    pos: n.pos,
    verb_forms: n.verb_forms,
    separable: n.separable,
    meaning: n.meaning ?? "",
    extra: { alt_meanings: Array.isArray(extra?.alt_meanings) ? (extra!.alt_meanings as string[]) : undefined },
  };
}
function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
}
/** What counts as right when asking `face` of a note. */
function acceptFor(n: NoteRow, face: string, extra: Record<string, unknown> | null): string[] {
  if (n.type === "word") return acceptedAnswersDe(asDeNote(n, extra), face);
  const list = face === "back" ? [n.back, ...strList(extra?.alt_backs)] : [n.front, ...strList(extra?.alt_fronts)];
  return [...new Set(list.filter((x): x is string => !!x))];
}
function brief(n: NoteWithDeck | NoteRow) {
  const deck = (n as NoteWithDeck).deck_name;
  return n.type === "word"
    ? { note_id: n.id, lemma: n.lemma, article: n.article, meaning: n.meaning, deck }
    : { note_id: n.id, front: n.front, back: n.back, deck };
}
function faceFields(n: NoteRow) {
  return n.type === "word" ? { lemma: n.lemma, article: n.article, meaning: n.meaning } : { front: n.front };
}
function withAccept<T extends { accept?: string[] | null; extra?: Record<string, unknown> | null }>(b: T): T {
  if (!b.accept?.length) return b;
  return { ...b, extra: { ...(b.extra ?? {}), alt_backs: b.accept.map((a) => String(a).trim()).filter(Boolean) } };
}
function wordKeys(article: string | null, lemma: string) {
  return { lemma_fold: matchKeyDe(lemma), lemma_phon: koelnerPhonetik(lemma), form_key: formKeyDe(article, lemma) };
}
function normArticle(a: string | null | undefined): DeArticle | null {
  const v = clean(a)?.toLowerCase() ?? null;
  if (v == null) return null;
  if (v !== "der" && v !== "die" && v !== "das") throw new UserError(`article must be der, die or das (got "${a}")`);
  return v;
}
/** "Kuchen" → "die Kuchen" (plural forms are stored with their article); "-"/"kein Plural" → "–". */
function normPlural(p: string | null | undefined): string | null {
  const v = cleanDe(p);
  if (v == null) return null;
  if (NO_PLURAL.test(v)) return "–";
  return /^die\s/i.test(v) ? v.replace(/^die/i, "die") : `die ${v}`;
}

/** A parsed word ready to store. */
interface ParsedWord {
  input: WordInputDe;
  lemma: string;
  article: DeArticle | null;
  plural: string | null;
  pos: string | null;
  verb_forms: string | null;
  separable: string | null;
  meaning: string;
  extra: Record<string, unknown> | null;
  warnings: string[];
  form_key: string;
  lemma_fold: string;
  lemma_phon: string;
  schedule: SchedState | null;
}

interface Match {
  status: "found" | "ambiguous" | "not_found";
  note?: NoteWithDeck;
  fuzzy?: boolean;
  deck_mismatch?: boolean;
  article_mismatch?: boolean;
  candidates: NoteWithDeck[];
}

/**
 * Match a German word against candidate notes: folded lemma (article narrows), then deck and
 * meaning narrow several hits. No exact hit: same Kölner Phonetik code and a small edit
 * distance → fuzzy (always flagged, never silent).
 */
export function matchWordDe(
  notes: Iterable<NoteWithDeck>,
  q: { lemma: string; article?: string | null; deck?: string | null; meaning?: string | null },
): Match {
  const parsed = /^(der|die|das)\s+(.+)$/i.exec(q.lemma.trim());
  const article = (clean(q.article)?.toLowerCase() ?? parsed?.[1]?.toLowerCase() ?? null) as DeArticle | null;
  const lemma = (parsed ? parsed[2]! : q.lemma).replace("|", "");
  const fold = matchKeyDe(lemma);
  const words = [...notes].filter((n) => n.type === "word");
  const narrow = (list: NoteWithDeck[], fuzzy: boolean): Match => {
    let hits = list;
    let articleMismatch = false;
    if (article) {
      const same = hits.filter((n) => n.article === article);
      if (same.length) hits = same;
      else if (hits.length === 1 && hits[0]!.article) articleMismatch = true;
    }
    if (hits.length > 1 && q.deck) {
      const d = hits.filter((n) => n.deck_name === q.deck);
      if (d.length) hits = d;
    }
    if (q.meaning) {
      const m = hits.filter((n) => meaningOverlaps(n.meaning, q.meaning));
      // A different meaning for a single hit: another word (e.g. die See vs der See), not this note.
      if (m.length || hits.length > 1) hits = m.length ? m : hits;
      else if (hits.length === 1 && (articleMismatch || fuzzy)) return { status: "not_found", candidates: hits };
    }
    if (hits.length === 1) {
      const note = hits[0]!;
      return {
        status: "found", note, candidates: [],
        ...(fuzzy ? { fuzzy: true } : {}),
        ...(q.deck && note.deck_name !== q.deck ? { deck_mismatch: true } : {}),
        ...(articleMismatch ? { article_mismatch: true } : {}),
      };
    }
    return { status: hits.length ? "ambiguous" : "not_found", candidates: hits, ...(fuzzy && hits.length ? { fuzzy: true } : {}) };
  };
  const exact = words.filter((n) => n.lemma_fold === fold);
  if (exact.length) return narrow(exact, false);
  const phon = koelnerPhonetik(lemma);
  if (!phon) return { status: "not_found", candidates: [] };
  const limit = fold.length >= 8 ? 2 : 1;
  const near = words.filter((n) => n.lemma_phon === phon && levenshtein(n.lemma_fold ?? "", fold) <= limit);
  if (!near.length) return { status: "not_found", candidates: [] };
  return narrow(near, true);
}

/** Group a note's due cards by the face shown (de first). */
function groupPromptsDe(n: NoteRow, extra: Record<string, unknown> | null, due: { card_id: string; direction: DeDirection }[], mode: DeAskMode) {
  type Ask = { face: string; card_id: string; direction: DeDirection; accept: string[]; parts?: ReturnType<typeof answerPartsDe> };
  const groups = new Map<string, { show: string; ask: Ask[] }>();
  for (const c of due) {
    const [show, face] = c.direction.split(">") as [string, string];
    let g = groups.get(show);
    if (!g) groups.set(show, (g = { show, ask: [] }));
    const parts = n.type === "word" && face === "de" ? answerPartsDe(asDeNote(n, extra)) : [];
    g.ask.push({ face, card_id: c.card_id, direction: c.direction, accept: acceptFor(n, face, extra), ...(parts.length ? { parts } : {}) });
  }
  const order = ["de", "meaning", "front", "back"];
  const sorted = [...groups.values()].sort((a, b) => b.ask.length - a.ask.length || order.indexOf(a.show) - order.indexOf(b.show));
  return mode === "single" ? sorted.flatMap((g) => g.ask.map((a) => ({ show: g.show, ask: [a] }))) : sorted;
}

/**
 * The German store (de_* tables). rate, gradeLater, setSchedule, markFeedbackSeen,
 * listDecks and stats come from StoreCore.
 */
export class StoreDe extends StoreCore<DeDirection, DeNoteInsert, DeNoteUpdate> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, DE_SCHEMA);
  }

  // ---------- decks ----------

  private wordDirections(dirs: readonly string[]): DeDirection[] {
    const bad = dirs.filter((d) => !isWordDir(d));
    if (bad.length) throw new UserError(`Not German word directions: ${bad.join(", ")} (use ${DE_WORD_DIRECTIONS.join(", ")})`);
    if (!dirs.length) throw new UserError("Give at least one direction");
    return [...new Set(dirs)] as DeDirection[];
  }

  async createDeck(name: string, description?: string | null, defaultDirections?: string[] | null) {
    name = name.trim();
    if (!name) throw new UserError("Deck name is empty");
    if (defaultDirections) this.wordDirections(defaultDirections);
    await this.db
      .prepare(
        `INSERT INTO de_decks (id, user_id, name, description, default_directions, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO NOTHING`,
      )
      .bind(this.id(), this.userId, name, clean(description), defaultDirections ? JSON.stringify(defaultDirections) : null, this.clock())
      .run();
    return (await this.listDecks()).find((d) => d.name === name);
  }

  /** Description / default directions; apply_to_existing also switches every word note in the deck (suspends, never deletes). */
  async updateDeck(name: string, opts: { default_directions?: string[] | null; description?: string | null; apply_to_existing?: boolean }) {
    const deck = await this.getDeck(name);
    if (!deck) throw new UserError(`No deck "${name}"`);
    if (opts.default_directions) this.wordDirections(opts.default_directions);
    const w = this.writes();
    w.pre.push(
      this.db
        .prepare(
          `UPDATE de_decks SET default_directions = CASE WHEN ?1 THEN ?2 ELSE default_directions END,
             description = CASE WHEN ?3 THEN ?4 ELSE description END WHERE id = ?5 AND user_id = ?6`,
        )
        .bind(
          opts.default_directions !== undefined ? 1 : 0,
          opts.default_directions ? JSON.stringify(opts.default_directions) : null,
          opts.description !== undefined ? 1 : 0,
          clean(opts.description),
          deck.id,
          this.userId,
        ),
    );
    let applied: { word_notes: number; cards_created: number; cards_suspended: number; cards_reactivated: number } | null = null;
    if (opts.apply_to_existing) {
      const enabled = (opts.default_directions ?? deck.default_directions ?? DEFAULT_DE_WORD_DIRECTIONS) as DeDirection[];
      const { results: notes } = await this.db
        .prepare(`SELECT * FROM de_notes WHERE user_id = ? AND deck_id = ? AND type = 'word'`)
        .bind(this.userId, deck.id)
        .all<NoteRow>();
      const cards = await this.cardsOfNotes(notes.map((n) => n.id));
      applied = { word_notes: notes.length, cards_created: 0, cards_suspended: 0, cards_reactivated: 0 };
      for (const n of notes) {
        w.patchNote({ id: n.id, enabled_directions: JSON.stringify(enabled) });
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

  /** Parse a word input (raw teacher entries are split with parseGermanEntry). null when lemma or meaning is missing. */
  private parseWord(w: WordInputDe, tz?: string): ParsedWord | null {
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
    const extra: Record<string, unknown> = { ...(w.extra ?? {}) };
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
      for (const r of p.related) warnings.push(`related entry not added: "${r.lemma}" (add it as its own word or phrase)`);
    }
    lemma = lemma.replace("|", "").trim();
    if (!lemma) return null;
    if (lemma.length > 200) throw new UserError(`lemma too long: ${lemma.slice(0, 40)}…`);
    pos ??= article ? "noun" : null;
    if (w.directions) this.wordDirections(w.directions);
    const schedule = tz && w.schedule ? this.parseSchedule(w.schedule, tz) : null;
    return {
      input: w, lemma, article, plural: normPlural(plural), pos, verb_forms, separable, meaning,
      extra: Object.keys(extra).length ? extra : null, warnings, ...wordKeys(article, lemma), schedule,
    };
  }

  private parseBasic(b: BasicInputDe, tz?: string) {
    const front = cleanDe(b.front);
    const back = cleanDe(b.back);
    if (!front || !back) return null;
    const schedule = tz && b.schedule ? this.parseSchedule(b.schedule, tz) : null;
    return { input: b, front, back, key: basicKey(front, back), schedule };
  }

  // ---------- reading notes ----------

  /** Word notes with these folded lemmas or phonetic codes (lookup / matching / existence). */
  private async wordCandidates(lemmas: readonly string[]) {
    const folds = new Set<string>();
    const phons = new Set<string>();
    for (const l of lemmas) {
      const s = l.trim().replace(/^(der|die|das)\s+/i, "").replace("|", "");
      if (!s) continue;
      folds.add(matchKeyDe(s));
      const p = koelnerPhonetik(s);
      if (p) phons.add(p);
    }
    if (!folds.size) return [];
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM de_notes n JOIN de_decks d ON d.id = n.deck_id
         WHERE n.user_id = ?1 AND n.type = 'word' AND (n.lemma_fold IN (SELECT value FROM json_each(?2)) OR n.lemma_phon IN (SELECT value FROM json_each(?3)))`,
      )
      .bind(this.userId, JSON.stringify([...folds]), JSON.stringify([...phons]))
      .all<NoteWithDeck>();
    return results;
  }

  /** All basic notes (compared folded in the app). */
  private async basicNotes() {
    const { results } = await this.db
      .prepare(`SELECT n.*, d.name AS deck_name FROM de_notes n JOIN de_decks d ON d.id = n.deck_id WHERE n.user_id = ? AND n.type = 'basic' LIMIT 20000`)
      .bind(this.userId)
      .all<NoteWithDeck>();
    return results;
  }

  private async notesByIds(ids: readonly string[]) {
    if (!ids.length) return [];
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM de_notes n JOIN de_decks d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<NoteWithDeck>();
    return results;
  }

  // ---------- planning writes ----------

  private planReconcile(w: Writes, noteId: string, enabled: readonly DeDirection[], existing: CardRow[]) {
    const have = new Map(existing.map((c) => [c.direction, c]));
    const plan = { create: [] as DeDirection[], activate: [] as DeDirection[], suspend: [] as DeDirection[] };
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

  /** Insert a note and its cards. An imported schedule goes to the recognition card (de>meaning / front>back) only. */
  private planNewNote(
    w: Writes,
    deck: DeckInfo,
    faces: Partial<Omit<DeNoteInsert, keyof BaseNoteInsert>> & { type: NoteType },
    enabled: readonly DeDirection[],
    rest: { notes?: string | null; tags?: string[]; extra?: Record<string, unknown> | null; external_id?: string | null; trap?: string | null; schedule?: SchedState | null },
  ) {
    const insert: DeNoteInsert = {
      id: this.id(),
      deck_id: deck.id,
      type: faces.type,
      lemma: faces.lemma ?? null,
      lemma_fold: faces.lemma_fold ?? null,
      lemma_phon: faces.lemma_phon ?? null,
      form_key: faces.form_key ?? null,
      article: faces.article ?? null,
      plural: faces.plural ?? null,
      pos: faces.pos ?? null,
      verb_forms: faces.verb_forms ?? null,
      separable: faces.separable ?? null,
      meaning: faces.meaning ?? null,
      front: faces.front ?? null,
      back: faces.back ?? null,
      enabled_directions: JSON.stringify(enabled),
      notes: cleanDe(rest.notes),
      extra: rest.extra && Object.keys(rest.extra).length ? JSON.stringify(rest.extra) : null,
      external_id: rest.external_id ?? null,
      trap: cleanDe(rest.trap),
    };
    w.notes.push(insert);
    w.addTags(insert.id, rest.tags);
    const cardIds = new Map<DeDirection, string>();
    for (const d of enabled) {
      const cid = this.id();
      cardIds.set(d, cid);
      w.cards.push([cid, insert.id, d]);
      if (rest.schedule && (d === "de>meaning" || d === "front>back")) w.imported.push({ id: cid, ...rest.schedule });
    }
    return { insert, cardIds };
  }

  /**
   * Plan word inserts. Existing word = same article + folded lemma, or (no article given) the
   * single note with that lemma. skip; update (meaning and given fields set, extra/tags merged);
   * merge (switch on the requested directions, merge tags, notes/trap only when empty).
   */
  private planWords(
    w: Writes,
    items: (ParsedWord & { deck: DeckInfo })[],
    pool: NoteWithDeck[],
    cards: Map<string, CardRow[]>,
    onConflict: OnConflictDe,
  ) {
    type Out = {
      note_id: string | null; lemma: string; article: DeArticle | null; status: "created" | "exists" | "updated" | "merged" | "ambiguous";
      cards: DeDirection[]; warnings?: string[]; candidates?: ReturnType<typeof brief>[];
      planned?: { insert: DeNoteInsert; cardIds: Map<DeDirection, string>; deck: DeckInfo };
    };
    const out: Out[] = [];
    const planned = new Set<string>();
    for (const it of items) {
      const base = { lemma: it.lemma, article: it.article, ...(it.warnings.length ? { warnings: it.warnings } : {}) };
      const byForm = pool.filter((n) => n.type === "word" && n.form_key === it.form_key);
      let target: NoteWithDeck | undefined = byForm[0];
      if (!target && !it.article) {
        const same = pool.filter((n) => n.type === "word" && n.lemma_fold === it.lemma_fold);
        if (same.length > 1) {
          out.push({ note_id: null, ...base, status: "ambiguous", cards: [], candidates: dedupe(same.map(brief)) });
          continue;
        }
        target = same[0];
      }
      if (target && planned.has(target.id)) {
        out.push({ note_id: target.id, ...base, status: "exists", cards: [] });
        continue;
      }
      if (target) {
        if (onConflict === "update") {
          const u: DeNoteUpdate = { id: target.id, meaning: it.meaning };
          for (const k of ["plural", "pos", "verb_forms", "separable"] as const) if (it[k] != null) u[k] = it[k];
          if (it.input.notes != null) u.notes = cleanDe(it.input.notes);
          if (it.input.trap != null) u.trap = cleanDe(it.input.trap);
          if (it.extra) u.extra_merge = JSON.stringify(it.extra);
          w.patchNote(u);
          w.addTags(target.id, it.input.tags);
          out.push({ note_id: target.id, ...base, status: "updated", cards: [] });
        } else if (onConflict === "merge") {
          const requested = this.wordDirections(it.input.directions ?? it.deck.default_directions ?? DEFAULT_DE_WORD_DIRECTIONS);
          const enabled = [...new Set([...parseJson<DeDirection[]>(target.enabled_directions, []), ...requested])];
          target.enabled_directions = JSON.stringify(enabled);
          const u: DeNoteUpdate = { id: target.id, enabled_directions: target.enabled_directions };
          if (!target.notes && cleanDe(it.input.notes)) u.notes = target.notes = cleanDe(it.input.notes);
          if (!target.trap && cleanDe(it.input.trap)) u.trap = target.trap = cleanDe(it.input.trap);
          if (!target.plural && it.plural) u.plural = target.plural = it.plural;
          w.patchNote(u);
          w.addTags(target.id, it.input.tags);
          const existing = cards.get(target.id) ?? [];
          const plan = this.planReconcile(w, target.id, enabled, existing);
          for (const d of plan.create) existing.push({ ...emptyState(this.clock()), id: "", note_id: target.id, direction: d, suspended: 0, created_at: this.clock() });
          for (const c of existing) if (plan.activate.includes(c.direction)) c.suspended = 0;
          cards.set(target.id, existing);
          out.push({ note_id: target.id, ...base, status: "merged", cards: [...plan.create, ...plan.activate] });
        } else {
          out.push({ note_id: target.id, ...base, status: "exists", cards: [] });
        }
        continue;
      }
      const enabled = this.wordDirections(it.input.directions ?? it.deck.default_directions ?? DEFAULT_DE_WORD_DIRECTIONS);
      const n = this.planNewNote(
        w, it.deck,
        {
          type: "word", lemma: it.lemma, article: it.article, plural: it.plural, pos: it.pos, verb_forms: it.verb_forms, separable: it.separable,
          meaning: it.meaning, lemma_fold: it.lemma_fold, lemma_phon: it.lemma_phon, form_key: it.form_key,
        },
        enabled,
        { ...it.input, extra: it.extra, schedule: it.schedule },
      );
      const row: NoteWithDeck = { ...n.insert, deck_name: it.deck.name, created_at: this.clock(), updated_at: this.clock() };
      pool.push(row);
      planned.add(row.id);
      out.push({ note_id: row.id, ...base, status: "created", cards: [...n.cardIds.keys()], planned: { ...n, deck: it.deck } });
    }
    return out;
  }

  private planBasics(
    w: Writes,
    items: { deck: DeckInfo; input: BasicInputDe; front: string; back: string; key: string; schedule?: SchedState | null; directions?: DeDirection[] }[],
    existing: Map<string, { id: string }>,
  ) {
    const out: { note_id: string; front: string; status: "created" | "exists"; cards: DeDirection[]; planned?: { insert: DeNoteInsert; cardIds: Map<DeDirection, string>; deck: DeckInfo } }[] = [];
    for (const it of items) {
      const ex = existing.get(it.key) ?? (it.input.external_id ? existing.get(`ext:${it.input.external_id}`) : undefined);
      if (ex) {
        out.push({ note_id: ex.id, front: it.front, status: "exists", cards: [] });
        continue;
      }
      const enabled: DeDirection[] = it.directions?.length ? it.directions : it.input.reversible ? ["front>back", "back>front"] : ["front>back"];
      const n = this.planNewNote(w, it.deck, { type: "basic", front: it.front, back: it.back }, enabled, { ...it.input, schedule: it.schedule });
      existing.set(it.key, { id: n.insert.id });
      out.push({ note_id: n.insert.id, front: it.front, status: "created", cards: [...n.cardIds.keys()], planned: { ...n, deck: it.deck } });
    }
    return out;
  }

  private basicIndex(notes: Iterable<NoteRow>) {
    const map = new Map<string, { id: string }>();
    for (const n of notes) {
      if (n.type !== "basic") continue;
      map.set(basicKey(n.front, n.back), { id: n.id });
      if (n.external_id) map.set(`ext:${n.external_id}`, { id: n.id });
    }
    return map;
  }

  // ---------- adding notes ----------

  async addWords(deckName: string, words: WordInputDe[], opts: { on_conflict?: OnConflictDe; tz?: string } = {}) {
    if (words.length > 100) throw new UserError("At most 100 words per call");
    const tz = this.tz(opts.tz);
    const parsed = words.map((x) => {
      const p = this.parseWord(x, tz);
      if (!p) throw new UserError(`Word needs lemma (or entry) and meaning: ${JSON.stringify(x)}`);
      return p;
    });
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const pool = await this.wordCandidates(parsed.map((p) => p.lemma));
    const cards = opts.on_conflict === "merge" ? await this.cardsOfNotes(pool.map((n) => n.id)) : new Map<string, CardRow[]>();
    const out = this.planWords(w, parsed.map((p) => ({ ...p, deck })), pool, cards, opts.on_conflict ?? "skip");
    await this.commit(w);
    return out.map(({ planned: _, ...r }) => r);
  }

  /** Sentences and anything else (German front → English back by convention). Deduplicated on folded front+back or external_id. */
  async addBasic(deckName: string, items: BasicInputDe[], opts: { tz?: string } = {}) {
    if (items.length > 100) throw new UserError("At most 100 cards per call");
    const tz = this.tz(opts.tz);
    const parsed = items.map((b) => {
      const p = this.parseBasic(withAccept(b), tz);
      if (!p) throw new UserError(`Card needs front and back: ${JSON.stringify(b)}`);
      return p;
    });
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const out = this.planBasics(w, parsed.map((p) => ({ ...p, deck })), this.basicIndex(await this.basicNotes()));
    await this.commit(w);
    return out.map(({ planned: _, ...r }) => r);
  }

  /**
   * Up to 1000 rows (JSON or CSV with header). Word rows: lemma (or entry, a raw teacher line)
   * + meaning; basic rows: front + back. A row's schedule goes to its recognition card only.
   */
  async bulkImport(opts: { deck?: string; rows?: BulkRowDe[]; csv?: string; on_conflict?: OnConflictDe; tz?: string }) {
    if (opts.csv && opts.rows?.length) throw new UserError("Give rows or csv, not both");
    const raw: BulkRowDe[] = opts.csv ? (csvObjects(opts.csv) as BulkRowDe[]) : (opts.rows ?? []);
    if (!raw.length) throw new UserError("No rows to import");
    if (raw.length > 1000) throw new UserError("At most 1000 rows per import");
    const tz = this.tz(opts.tz);
    const errors: { row: number; reason: string; data: BulkRowDe }[] = [];
    const words: { row: number; deck: string; parsed: ParsedWord }[] = [];
    const basics: { row: number; deck: string; input: BasicInputDe; directions?: DeDirection[]; schedule: SchedState | null }[] = [];
    raw.forEach((r, i) => {
      const row = i + 1;
      const deck = clean(r.deck) ?? clean(opts.deck);
      if (!deck) return errors.push({ row, reason: "no deck (give deck per row or as the default)", data: r });
      const tooLong = (Object.keys(r) as (keyof BulkRowDe)[]).find((k) => typeof r[k] === "string" && (r[k] as string).length > FIELD_MAX);
      if (tooLong) return errors.push({ row, reason: `${tooLong} longer than ${FIELD_MAX} characters`, data: { ...r, [tooLong]: `${(r[tooLong] as string).slice(0, 50)}…` } });
      const isBasic = !!(clean(r.front) || clean(r.back));
      const dirs = splitTags(r.directions ?? undefined);
      const badDir = dirs.find((d) => !dirForType(d, isBasic ? "basic" : "word"));
      if (badDir) return errors.push({ row, reason: `"${badDir}" is not a ${isBasic ? "basic" : "word"} direction`, data: r });
      let schedule: SchedState | null = null;
      try {
        if (r.schedule) schedule = this.parseSchedule(typeof r.schedule === "string" ? (JSON.parse(r.schedule) as ScheduleArg) : r.schedule, tz);
        const tags = splitTags(r.tags);
        if (isBasic) {
          if (!clean(r.front) || !clean(r.back)) return errors.push({ row, reason: "basic row needs front and back", data: r });
          basics.push({
            row, deck, schedule, directions: dirs.length ? (dirs as DeDirection[]) : undefined,
            input: withAccept({ front: r.front!, back: r.back!, notes: r.notes, trap: r.trap, tags, external_id: clean(r.external_id), accept: splitTags(r.accept ?? undefined) }),
          });
          return;
        }
        const extra: Record<string, unknown> = {};
        const alts = splitTags(r.alt_meanings ?? undefined);
        if (alts.length) extra.alt_meanings = alts;
        if (clean(r.example)) extra.example = clean(r.example);
        const parsed = this.parseWord({
          entry: r.entry, lemma: r.lemma, article: r.article, plural: r.plural, pos: r.pos, verb_forms: r.verb_forms, separable: r.separable,
          meaning: r.meaning ?? "", notes: r.notes, trap: r.trap, tags, directions: dirs.length ? (dirs as DeDirection[]) : undefined,
          extra: Object.keys(extra).length ? extra : null, external_id: clean(r.external_id),
        });
        if (!parsed) return errors.push({ row, reason: "needs lemma (or entry) and meaning", data: r });
        words.push({ row, deck, parsed: { ...parsed, schedule } });
      } catch (e) {
        if (!(e instanceof UserError) && !(e instanceof SyntaxError)) throw e;
        return errors.push({ row, reason: (e as Error).message, data: r });
      }
    });

    const w = this.writes();
    const deckFor = this.deckResolver(w, await this.loadDecks());
    const onConflict = opts.on_conflict ?? "skip";
    const [pool, basicNotes] = await Promise.all([this.wordCandidates(words.map((x) => x.parsed.lemma)), basics.length ? this.basicNotes() : Promise.resolve([])]);
    const cards = onConflict === "merge" ? await this.cardsOfNotes(pool.map((n) => n.id)) : new Map<string, CardRow[]>();
    const wOut = this.planWords(w, words.map((x) => ({ ...x.parsed, deck: deckFor(x.deck) })), pool, cards, onConflict);
    const parsedBasics = basics.map((x) => ({ ...this.parseBasic(x.input)!, schedule: x.schedule, directions: x.directions, deck: deckFor(x.deck) }));
    const bOut = this.planBasics(w, parsedBasics, this.basicIndex(basicNotes));
    const statements = await this.commit(w);
    const all = [
      ...wOut.map((o, i) => ({
        row: words[i]!.row, note_id: o.note_id, lemma: o.lemma, article: o.article, status: o.status,
        ...(o.status === "merged" ? { cards: o.cards } : {}), ...(o.candidates ? { candidates: o.candidates } : {}),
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
      parse_warnings: all.filter((x) => x.status === "created" && "warnings" in x).slice(0, 200).map((x) => ({ row: x.row, lemma: (x as { lemma?: string }).lemma, warnings: (x as { warnings?: string[] }).warnings })),
    };
  }

  // ---------- reading / editing notes ----------

  private presentNote(n: NoteRow, deck: string | null, tags: string[], cards: CardRow[]) {
    const now = this.clock();
    const faces =
      n.type === "word"
        ? { lemma: n.lemma, article: n.article, plural: n.plural, pos: n.pos, verb_forms: n.verb_forms, separable: n.separable, meaning: n.meaning }
        : { front: n.front, back: n.back };
    return {
      note_id: n.id,
      type: n.type,
      deck,
      ...faces,
      notes: n.notes,
      trap: n.trap ?? null,
      extra: parseJson(n.extra, null),
      tags,
      enabled_directions: parseJson<DeDirection[]>(n.enabled_directions, []),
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
        recall_now: round2(retrievability(c, now)),
      })),
    };
  }

  private async presentNotes(ids: readonly string[]) {
    const [notes, cards, tags] = await Promise.all([
      this.notesByIds(ids),
      this.cardsOfNotes(ids),
      this.db
        .prepare(`SELECT note_id, tag FROM de_note_tags WHERE note_id IN (SELECT value FROM json_each(?)) ORDER BY tag`)
        .bind(JSON.stringify(ids))
        .all<{ note_id: string; tag: string }>(),
    ]);
    const byId = new Map(notes.map((n) => [n.id, n]));
    const tagsBy = groupBy(tags.results, (t) => t.note_id);
    return ids
      .filter((id) => byId.has(id))
      .map((id) => {
        const n = byId.get(id)!;
        return this.presentNote(n, n.deck_name, (tagsBy.get(id) ?? []).map((t) => t.tag), cards.get(id) ?? []);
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

  async updateNote(noteId: string, u: NoteUpdateDe) {
    return (await this.updateNotes([{ ...u, note_id: noteId }]))[0]!;
  }

  /** Edit several notes atomically. Changing lemma/article re-keys the word (identity: article + lemma). */
  async updateNotes(updates: (NoteUpdateDe & { note_id: string })[]) {
    if (updates.length > 100) throw new UserError("At most 100 updates per call");
    const ids = updates.map((u) => u.note_id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new UserError(`Note ${dup} is listed twice`);
    const [notes, decks] = await Promise.all([
      this.notesByIds(ids),
      updates.some((u) => u.deck) ? this.loadDecks() : Promise.resolve(new Map<string, DeckInfo>()),
    ]);
    const byId = new Map(notes.map((n) => [n.id, n]));
    const w = this.writes();
    const deckFor = this.deckResolver(w, decks);
    for (const u of updates) {
      const n = byId.get(u.note_id);
      if (!n) throw new UserError(`No note ${u.note_id}`);
      const upd: DeNoteUpdate = { id: n.id };
      const allowed: readonly string[] = n.type === "word" ? WORD_FIELDS : ["front", "back"];
      for (const k of [...WORD_FIELDS, "front", "back"] as const) {
        if (!(k in u) || u[k] === undefined) continue;
        if (!allowed.includes(k)) throw new UserError(`A ${n.type} note has no ${k}`);
        let v: string | null =
          k === "article" ? normArticle(u.article) : k === "plural" ? normPlural(u.plural) : cleanDe(u[k] as string | null);
        if (k === "lemma" && v) v = v.replace("|", "");
        if ((k === "lemma" || k === "meaning" || k === "front" || k === "back") && !v) throw new UserError(`${k} cannot be empty`);
        (upd as unknown as Record<string, unknown>)[k] = v;
      }
      if (n.type === "word" && ("lemma" in upd || "article" in upd)) {
        const lemma = (upd.lemma ?? n.lemma)!;
        const article = "article" in upd ? (upd.article ?? null) : n.article;
        Object.assign(upd, wordKeys(article, lemma));
      }
      if (u.notes !== undefined) upd.notes = cleanDe(u.notes);
      if (u.trap !== undefined) upd.trap = cleanDe(u.trap);
      const alts = u.accept ? u.accept.map((a) => String(a).trim()).filter(Boolean) : null;
      if (alts && n.type !== "basic") throw new UserError("accept is for basic notes (words use extra.alt_meanings)");
      if (u.extra !== undefined) upd.extra = u.extra || alts ? JSON.stringify({ ...(u.extra ?? {}), ...(alts ? { alt_backs: alts } : {}) }) : null;
      else if (alts) upd.extra_merge = JSON.stringify({ alt_backs: alts });
      if (u.deck) upd.deck_id = deckFor(u.deck).id;
      w.patchNote(upd);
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
    const bad = [...enable, ...disable].find((d) => !dirForType(d, n.type));
    if (bad) throw new UserError(`${bad} is not a ${n.type} direction`);
    const cur = new Set(parseJson<DeDirection[]>(n.enabled_directions, []));
    enable.forEach((d) => cur.add(d as DeDirection));
    disable.forEach((d) => cur.delete(d as DeDirection));
    const w = this.writes();
    w.patchNote({ id: n.id, enabled_directions: JSON.stringify([...cur]) });
    this.planReconcile(w, n.id, [...cur], await this.cardsOf(n.id));
    await this.commit(w);
    return this.getNote(noteId);
  }

  async deleteNotes(noteIds: string[], opts: { confirm?: boolean } = {}) {
    if (opts.confirm !== true) throw new UserError("Not deleted: set confirm: true, and only when the learner explicitly asked to delete.");
    if (!noteIds.length) throw new UserError("Give note_ids");
    if (noteIds.length > 100) throw new UserError("At most 100 notes per call");
    const ids = [...new Set(noteIds)];
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name,
           (SELECT COUNT(*) FROM de_cards c WHERE c.note_id = n.id) AS cards,
           (SELECT COUNT(*) FROM de_review_log r JOIN de_cards c ON c.id = r.card_id WHERE c.note_id = n.id) AS reviews
         FROM de_notes n JOIN de_decks d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<NoteWithDeck & { cards: number; reviews: number }>();
    if (results.length) {
      await this.db
        .prepare(`DELETE FROM de_notes WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .bind(this.userId, JSON.stringify(results.map((r) => r.id)))
        .run();
    }
    const found = new Set(results.map((r) => r.id));
    return { deleted: results.map((r) => ({ ...brief(r), cards: r.cards, reviews: r.reviews })), not_found: ids.filter((id) => !found.has(id)) };
  }

  /** Text search over lemma (also umlaut-folded), meaning, plural, front, back, notes. */
  async searchNotes(opts: { query?: string; deck?: string; tag?: string; type?: NoteType; limit?: number; offset?: number }) {
    const where = ["n.user_id = ?"];
    const vals: unknown[] = [this.userId];
    if (opts.query) {
      const pat = `%${opts.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const fold = `%${matchKeyDe(opts.query).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const cols = ["n.lemma", "n.meaning", "n.plural", "n.front", "n.back", "n.notes", "n.verb_forms"];
      where.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(" OR ")} OR n.lemma_fold LIKE ? ESCAPE '\\')`);
      vals.push(...cols.map(() => pat), fold);
    }
    if (opts.deck) where.push(`d.name = ?`), vals.push(opts.deck);
    if (opts.tag) where.push(`EXISTS (SELECT 1 FROM de_note_tags t WHERE t.note_id = n.id AND t.tag = ?)`), vals.push(opts.tag);
    if (opts.type) where.push(`n.type = ?`), vals.push(opts.type);
    vals.push(Math.min(opts.limit ?? 50, 100), opts.offset ?? 0);
    const { results } = await this.db
      .prepare(`SELECT n.id FROM de_notes n JOIN de_decks d ON d.id = n.deck_id WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`)
      .bind(...vals)
      .all<{ id: string }>();
    return this.presentNotes(results.map((r) => r.id));
  }

  /**
   * Which words exist (up to 500). Folded lemma (article narrows), then Kölner Phonetik:
   * a phonetic-only hit is returned with fuzzy: true, never silently.
   */
  async lookup(opts: { deck?: string; deck_only?: boolean; words: { lemma: string; article?: string | null; meaning?: string | null }[] }) {
    if (opts.words.length > 500) throw new UserError("At most 500 words per lookup");
    let pool = await this.wordCandidates(opts.words.map((w) => w.lemma));
    if (opts.deck_only && opts.deck) pool = pool.filter((n) => n.deck_name === opts.deck);
    const cards = await this.cardSummaries(pool.map((n) => n.id));
    const items = opts.words.map((q) => {
      const query = { lemma: q.lemma, article: q.article ?? null };
      const m = matchWordDe(pool, { ...q, deck: opts.deck });
      if (m.status === "found") {
        const n = m.note!;
        return {
          query, found: true, status: "found", ...brief(n), plural: n.plural, pos: n.pos, trap: n.trap, cards: cards.get(n.id) ?? [],
          ...(m.fuzzy ? { fuzzy: true } : {}), ...(m.deck_mismatch ? { deck_mismatch: true } : {}), ...(m.article_mismatch ? { article_mismatch: true } : {}),
        };
      }
      return { query, found: false, status: m.status, ...(m.fuzzy ? { fuzzy: true } : {}), ...(m.candidates.length ? { candidates: dedupe(m.candidates.map(brief)) } : {}) };
    });
    return { found: items.filter((i) => i.found).length, not_found: items.filter((i) => !i.found).length, words: items };
  }

  // ---------- review ----------

  /** Due cards grouped per note into prompts. Faces: de ("der Schlüssel") and meaning, or front/back. */
  async getDue(opts: {
    deck?: string;
    decks?: string[];
    tag?: string;
    directions?: DeDirection[];
    limit?: number;
    include_new?: boolean;
    new_limit?: number;
    sibling_gap_hours?: number;
    all_prompts?: boolean;
    ask_mode?: DeAskMode;
    include_not_due?: boolean;
  }) {
    const now = this.clock();
    const mode = opts.ask_mode ?? "grouped";
    const due = await this.dueRows<Omit<DeNoteInsert, keyof BaseNoteInsert>>(opts, now);
    const unknownDecks = await this.unknownDecks(opts.decks);
    const limit = opts.limit ?? 20;
    const newLimit = opts.new_limit ?? 10;
    const items: Record<string, unknown>[] = [];
    const asked: string[][] = [];
    let newCount = 0;
    for (const [noteId, rows] of groupBy(due.results, (r) => r.note_id)) {
      if (items.length >= limit) break;
      const first = rows[0]!;
      const isNew = rows.every((r) => r.state === 0);
      if (isNew && newCount >= newLimit) continue;
      if (isNew) newCount++;
      const extra = parseJson<Record<string, unknown> | null>(first.extra, null);
      const n = { ...first, id: noteId } as unknown as NoteRow;
      const prompts = groupPromptsDe(n, extra, rows.map((r) => ({ card_id: r.card_id, direction: r.direction })), mode);
      const shown = opts.all_prompts ? prompts : prompts.filter((p) => p.show === prompts[0]!.show);
      asked.push(shown.flatMap((p) => p.ask.map((a) => a.card_id)));
      const word = first.type === "word";
      items.push({
        note_id: noteId,
        type: first.type,
        deck: first.deck_name,
        faces: word ? { de: deFace(n), meaning: first.meaning } : { front: first.front, back: first.back },
        ...(word ? { word: { lemma: first.lemma, article: first.article, plural: first.plural, pos: first.pos, verb_forms: first.verb_forms, separable: first.separable } } : {}),
        after_answer: {
          ...(word ? { full: fullForm(n) } : {}),
          trap: first.trap,
          notes: first.notes,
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
    const { due_review_cards, ...counts } = this.dueCounts(due, now);
    return {
      now: iso(now),
      ask_mode: mode,
      ...(unknownDecks.length ? { unknown_decks: unknownDecks } : {}),
      due_review_cards,
      returned_cards: asked.reduce((a, x) => a + x.length, 0),
      ...counts,
      notes_returned: items.length,
      items,
    };
  }

  async pendingGrading(opts: { deck?: string; limit?: number } = {}) {
    const where = ["p.user_id = ?", "p.graded_at IS NULL"];
    const vals: unknown[] = [this.userId];
    if (opts.deck) where.push("d.name = ?"), vals.push(opts.deck);
    const sql = `FROM de_pending_answers p JOIN de_cards c ON c.id = p.card_id JOIN de_notes n ON n.id = c.note_id JOIN de_decks d ON d.id = n.deck_id
                 WHERE ${where.join(" AND ")}`;
    const [{ results }, total] = await Promise.all([
      this.db
        .prepare(`SELECT p.id AS pending_id, p.card_id, p.answer, p.answered_at, p.source, c.direction, c.state, n.*, d.name AS deck_name ${sql} ORDER BY p.answered_at LIMIT ?`)
        .bind(...vals, Math.min(opts.limit ?? 50, 200))
        .all<NoteWithDeck & { pending_id: string; card_id: string; answer: string | null; answered_at: number; source: string; direction: DeDirection; state: number }>(),
      this.db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...vals).first<{ n: number }>(),
    ]);
    return {
      pending: total?.n ?? 0,
      items: results.map((r) => {
        const extra = parseJson<Record<string, unknown> | null>(r.extra, null);
        const [shown, asked] = r.direction.split(">") as [string, string];
        const parts = r.type === "word" && asked === "de" ? answerPartsDe(asDeNote(r, extra)) : [];
        return {
          card_id: r.card_id, note_id: r.id, deck: r.deck_name, type: r.type, direction: r.direction, shown, asked,
          faces: r.type === "word" ? { de: deFace(r), meaning: r.meaning } : { front: r.front, back: r.back },
          ...(r.type === "word" ? { full: fullForm(r) } : {}),
          accept: acceptFor(r, asked, extra),
          ...(parts.length ? { parts } : {}),
          trap: r.trap, notes: r.notes, ...(extra ? { extra } : {}),
          answer: r.answer, answered_at: iso(r.answered_at), source: r.source, is_new: r.state === 0,
        };
      }),
    };
  }

  // ---------- sessions ----------

  async sessionStart(opts: { decks?: string[]; since?: string | number; tz?: string; kind?: "text" | "voice"; include_due?: boolean; due_limit?: number; ask_mode?: DeAskMode }) {
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const allDecks = await this.listDecks();
    const wanted = opts.decks?.length ? opts.decks.map((d) => d.trim()) : null;
    const unknown = wanted ? wanted.filter((d) => !allDecks.some((x) => x.name === d)) : [];
    const decks = wanted ? allDecks.filter((d) => wanted.includes(d.name)) : allDecks;
    const { sessionId, since, sinceSource, openSessions, recentlyClosed } = await this.openSession({ since: opts.since, tz, kind: opts.kind, decks: wanted }, now);
    const perDeck = await this.deckOverview(decks, since, now, DEFAULT_DE_WORD_DIRECTIONS);
    const due = (opts.include_due ?? true) ? await this.getDue({ decks: decks.map((d) => d.name), limit: opts.due_limit ?? 20, ask_mode: opts.ask_mode }) : null;
    return {
      session_id: sessionId,
      now: iso(now),
      tz,
      since: iso(since),
      since_source: sinceSource,
      ...(unknown.length ? { unknown_decks: unknown } : {}),
      open_sessions: openSessions,
      recently_closed_sessions: recentlyClosed,
      pending_grading: perDeck.reduce((a, d) => a + d.pending_grading, 0),
      decks: perDeck,
      ...(due ? { due } : {}),
    };
  }

  /**
   * Close a session in ONE atomic batch: add_words / add_basic, then reviews (by card_id or
   * by content {lemma, article?, direction} / {front}), then the session end. Unknown words
   * are created when meaning is given. parts (e.g. {article: false}) are kept in the history.
   */
  async sessionEnd(
    sessionId: string,
    input: {
      reviews?: SessionReviewDe[];
      add_words?: (WordInputDe & { deck?: string })[];
      add_basic?: (BasicInputDe & { deck?: string })[];
      deck?: string;
      on_conflict?: OnConflictDe;
      source?: ReviewSource;
      tz?: string;
      append?: boolean;
    },
  ) {
    const now = this.clock();
    const tz = this.tz(input.tz);
    const reviews = input.reviews ?? [];
    const addWords = input.add_words ?? [];
    const addBasic = input.add_basic ?? [];
    if (reviews.length > 300) throw new UserError("At most 300 reviews per session_end");
    if (addWords.length > 200 || addBasic.length > 200) throw new UserError("At most 200 add_words and 200 add_basic per session_end");

    const { session, requestHash, appending, duplicate } = await this.beginSessionEnd(sessionId, input, input.append);
    if (duplicate) return { ...duplicate, reviews: [], problems: [], notes_created: [], add_words: [], add_basic: [] };
    const defaultSource: ReviewSource = input.source ?? (session.kind === "voice" ? "lesson" : "chat");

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
      const kind = r.card_id ? "card" : clean(r.front) ? "basic" : clean(r.lemma) ? "word" : null;
      if (!kind) throw new UserError(`reviews[${i}]: give card_id, lemma (+article) for a word, or front for a basic note`);
      let direction = r.direction;
      if (direction && !(DE_DIRECTIONS as readonly string[]).includes(direction)) throw new UserError(`reviews[${i}]: unknown direction "${direction}" (${DE_DIRECTIONS.join(", ")})`);
      if (kind === "word") {
        if (!direction) throw new UserError(`reviews[${i}]: direction is required for a word (de>meaning or meaning>de)`);
        if (!isWordDir(direction)) throw new UserError(`reviews[${i}]: ${direction} is not a word direction`);
      }
      if (kind === "basic") {
        direction ??= "front>back";
        if (!isBasicDir(direction)) throw new UserError(`reviews[${i}]: ${direction} is not a basic direction`);
      }
      return { i, r, rating, at, timeGiven: r.reviewed_at != null && r.reviewed_at !== "", kind, direction };
    });
    const words = addWords.map((x, i) => {
      const p = this.parseWord(x, tz);
      if (!p) throw new UserError(`add_words[${i}]: needs lemma (or entry) and meaning`);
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
    const defaultDeckName = clean(input.deck) ?? (sessionDecks?.length === 1 ? sessionDecks[0]! : decks.size === 1 ? [...decks.keys()][0]! : null);
    const needDeck = (name: string | null, what: string) => {
      const n = name ?? defaultDeckName;
      if (!n) throw new UserError(`${what}: no deck given (set deck on the entry or session_end.deck)`);
      return deckFor(n);
    };
    const wordItems = words.map((x, i) => ({ ...x, deck: needDeck(x.deckName, `add_words[${i}]`) }));
    const basicItems = basics.map((x, i) => ({ ...x, deck: needDeck(x.deckName, `add_basic[${i}]`) }));
    const cardIds = parsedReviews.filter((p) => p.kind === "card").map((p) => p.r.card_id!);
    const needBasics = basics.length > 0 || parsedReviews.some((p) => p.kind === "basic");
    const [pool, basicPool, idCards] = await Promise.all([
      this.wordCandidates([...parsedReviews.filter((p) => p.kind === "word").map((p) => p.r.lemma!), ...words.map((x) => x.lemma)]),
      needBasics ? this.basicNotes() : Promise.resolve([] as NoteWithDeck[]),
      cardIds.length ? this.cardsByIds(cardIds) : Promise.resolve([] as CardRow[]),
    ]);
    const notes = new Map<string, NoteWithDeck>([...pool, ...basicPool].map((n) => [n.id, n]));
    for (const n of await this.notesByIds([...new Set(idCards.map((c) => c.note_id))].filter((id) => !notes.has(id)))) notes.set(n.id, n);
    const cardsList = await this.cardsOfNotes([...notes.keys()]);
    const cardsByNote = new Map<string, Map<DeDirection, CardRow>>();
    const cardById = new Map<string, CardRow>();
    const addCard = (c: CardRow) => {
      const m = cardsByNote.get(c.note_id) ?? new Map<DeDirection, CardRow>();
      m.set(c.direction, c);
      cardsByNote.set(c.note_id, m);
      cardById.set(c.id, c);
    };
    for (const list of cardsList.values()) list.forEach(addCard);

    // ---- plan new notes first ----
    const createdNotes: Record<string, unknown>[] = [];
    const plannedInserts = new Map<string, DeNoteInsert>();
    const registerPlanned = (p: { insert: DeNoteInsert; cardIds: Map<DeDirection, string>; deck: DeckInfo }, via: string) => {
      const row: NoteWithDeck = { ...p.insert, deck_name: p.deck.name, created_at: now, updated_at: now };
      notes.set(row.id, row);
      if (row.type === "basic") basicPool.push(row);
      plannedInserts.set(row.id, p.insert);
      for (const [d, cid] of p.cardIds) addCard({ ...emptyState(now), id: cid, note_id: row.id, direction: d, suspended: 0, created_at: now });
      createdNotes.push({ note_id: row.id, deck: p.deck.name, via, ...faceFields(row), cards: [...p.cardIds.keys()] });
      return row;
    };
    const wordPool = [...pool];
    const mergeCards = new Map<string, CardRow[]>([...cardsList].map(([k, v]) => [k, [...v]]));
    const wordsOut = this.planWords(w, wordItems, wordPool, mergeCards, input.on_conflict ?? "skip");
    wordsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_words"));
    const basicsOut = this.planBasics(w, basicItems, this.basicIndex(basicPool));
    basicsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_basic"));

    // ---- resolve reviews ----
    type Problem = { index: number; status: string; reason: string; input: Record<string, unknown>; candidates?: unknown[] };
    const problems: Problem[] = [];
    const resolved: { p: (typeof parsedReviews)[number]; card: CardRow; note: NoteWithDeck; noteCreated: boolean; cardCreated: boolean; deckMismatch?: boolean; fuzzy?: boolean; articleMismatch?: boolean }[] = [];
    const enabledPatch = new Map<string, Set<DeDirection>>();
    const echo = (r: SessionReviewDe) =>
      Object.fromEntries(Object.entries({ card_id: r.card_id, deck: r.deck, lemma: r.lemma, article: r.article, front: r.front, direction: r.direction, rating: r.rating }).filter(([, v]) => v != null));
    const wordNotes = () => [...notes.values()].filter((n) => n.type === "word");

    for (const p of parsedReviews) {
      const { r } = p;
      if (p.kind === "card") {
        const c = cardById.get(r.card_id!);
        if (!c) problems.push({ index: p.i, status: "unmatched", reason: `no card ${r.card_id}`, input: echo(r) });
        else resolved.push({ p, card: c, note: notes.get(c.note_id)!, noteCreated: false, cardCreated: false });
        continue;
      }
      let note: NoteWithDeck | undefined;
      let noteCreated = false;
      let deckMismatch = false;
      let fuzzy = false;
      let articleMismatch = false;
      let candidates: NoteWithDeck[] = [];
      if (p.kind === "word") {
        const m = matchWordDe(wordNotes(), { lemma: r.lemma!, article: r.article, deck: r.deck, meaning: r.meaning });
        if (m.status === "ambiguous") {
          problems.push({ index: p.i, status: "ambiguous", reason: "several notes match; retry with article, deck, meaning or card_id", input: echo(r), candidates: m.candidates.map(brief) });
          continue;
        }
        if (m.status === "found") {
          note = m.note;
          deckMismatch = !!m.deck_mismatch;
          fuzzy = !!m.fuzzy;
          articleMismatch = !!m.article_mismatch;
        }
        candidates = m.candidates;
      } else {
        const key = textKey(r.front);
        let hits = basicPool.filter((n) => textKey(n.front) === key);
        if (hits.length > 1 && r.deck) hits = hits.filter((n) => n.deck_name === r.deck).length ? hits.filter((n) => n.deck_name === r.deck) : hits;
        if (hits.length > 1) {
          problems.push({ index: p.i, status: "ambiguous", reason: "several notes match; retry with deck or card_id", input: echo(r), candidates: hits.map(brief) });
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
            index: p.i, status: "unmatched",
            reason: missing ? `no such note; give ${missing} to create it` : "no such note and no deck to create it in",
            input: echo(r), ...(candidates.length ? { candidates: candidates.map(brief) } : {}),
          });
          continue;
        }
        const deck = deckFor(deckName);
        const dir = p.direction!;
        if (p.kind === "word") {
          const pw = this.parseWord({ lemma: r.lemma, article: r.article, plural: r.plural, pos: r.pos, meaning: r.meaning!, notes: r.notes, trap: r.trap, tags: r.tags })!;
          const enabled = [...new Set([...(deck.default_directions ?? DEFAULT_DE_WORD_DIRECTIONS), dir])];
          note = registerPlanned(
            {
              ...this.planNewNote(w, deck, {
                type: "word", lemma: pw.lemma, article: pw.article, plural: pw.plural, pos: pw.pos, verb_forms: pw.verb_forms, separable: pw.separable,
                meaning: pw.meaning, lemma_fold: pw.lemma_fold, lemma_phon: pw.lemma_phon, form_key: pw.form_key,
              }, enabled, { ...r, extra: pw.extra }),
              deck,
            },
            "review",
          );
        } else {
          note = registerPlanned({ ...this.planNewNote(w, deck, { type: "basic", front: cleanDe(r.front), back: cleanDe(r.back) }, [...new Set<DeDirection>(["front>back", dir])], r), deck }, "review");
        }
        noteCreated = true;
      }
      const dir = p.direction!;
      if (!dirForType(dir, note.type)) {
        problems.push({ index: p.i, status: "not_applicable", reason: `${dir} is not a ${note.type} direction`, input: echo(r), candidates: [brief(note)] });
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
        if (planned) planned.enabled_directions = JSON.stringify([...new Set([...JSON.parse(planned.enabled_directions), dir])]);
        else {
          const set = enabledPatch.get(note.id) ?? new Set(parseJson<DeDirection[]>(note.enabled_directions, []));
          set.add(dir);
          enabledPatch.set(note.id, set);
        }
      }
      resolved.push({ p, card, note, noteCreated, cardCreated, deckMismatch, fuzzy, articleMismatch });
    }
    for (const [id, set] of enabledPatch) w.patchNote({ id, enabled_directions: JSON.stringify([...set]) });

    if (appending) {
      const seen = await this.savedReviewKeys(sessionId);
      for (let k = resolved.length - 1; k >= 0; k--) {
        const x = resolved[k]!;
        if (x.p.timeGiven && seen.has(`${x.card.id}|${x.p.rating}|${x.p.at}`)) {
          problems.push({ index: x.p.i, status: "duplicate", reason: "already saved in this session (same card, rating and time); skipped", input: echo(x.p.r) });
          resolved.splice(k, 1);
        }
      }
      problems.sort((a, b) => a.index - b.index);
    }

    const { final, entries } = await this.planRatings(
      w,
      resolved.map(({ p, card }) => ({
        card, rating: p.rating, at: p.at, timeGiven: p.timeGiven, source: p.r.source ?? input.source, defaultSource,
        answer: p.r.answer ?? null, session_id: sessionId, verified: p.r.verified, early: p.r.early, feedback: p.r.feedback, parts: p.r.parts,
      })),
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
      ...(appending ? { appended: true, previous: parseJson(session.summary, null) } : {}),
    };
    this.closeSession(w, session, summary, requestHash, now);
    await this.commit(w);

    return {
      session_id: sessionId,
      started_at: iso(session.started_at),
      ended_at: iso(now),
      ...(appending ? { appended_to_ended_session: true } : {}),
      ...(session.closed_by === "auto" ? { was_auto_closed: true } : {}),
      summary,
      reviews: resolved.map(({ p, card, note, noteCreated, cardCreated, deckMismatch, fuzzy, articleMismatch }, k) => {
        const { state, replayed } = final.get(card.id)!;
        const e = entries[k]!;
        return {
          index: p.i,
          card_id: card.id,
          ...faceFields(note),
          note_id: note.id,
          direction: card.direction,
          rating: p.r.rating,
          reviewed_at: iso(e.at),
          replayed_history: replayed,
          state: STATE_NAMES[state.state],
          next_due: iso(state.due),
          interval_days: intervalDays(state, e.at),
          ...(p.r.parts ? { parts: p.r.parts } : {}),
          ...(e.graded ? { graded_pending_answer: { answer: e.graded.answer, answered_at: iso(e.graded.answered_at) } } : {}),
          ...(p.r.feedback ? { feedback: p.r.feedback } : {}),
          ...(noteCreated ? { note_created: true } : {}),
          ...(cardCreated && !noteCreated ? { card_created: true } : {}),
          ...(card.suspended ? { suspended: true } : {}),
          ...(p.r.verified === false ? { verified: false } : {}),
          ...(p.r.early ? { early: true, schedule_changed: false } : {}),
          // Matched by sound only (speech-to-text spelling): check it's the intended word.
          ...(fuzzy ? { fuzzy: true, matched_lemma: note.lemma } : {}),
          ...(articleMismatch ? { article_mismatch: { given: p.r.article ?? p.r.lemma, stored: note.article } } : {}),
          ...(deckMismatch ? { deck_mismatch: { requested: p.r.deck, actual: note.deck_name } } : {}),
        };
      }),
      problems,
      notes_created: createdNotes,
      add_words: wordsOut.map(({ planned: _, ...o }) => o),
      add_basic: basicsOut.map(({ planned: _, ...o }) => o),
    };
  }
}
