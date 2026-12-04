import { changesSince } from "../changelog";
import {
  RATINGS,
  RATING_NAMES,
  type RatingName,
  STATE_NAMES,
  type NudgeEvent,
  type SchedState,
  applyNudge,
  applyReview,
  emptyState,
  importedState,
  replay,
} from "../model/scheduler";
import { formatLocal, isValidTz, localDayBounds, parseTime } from "../model/time";
import { BASIC_DIRECTIONS, type BasicDirection, DEFAULT_BASIC_DIRECTIONS } from "../model/directions";
import {
  GROUP_PREFIX,
  type LanguageSchema,
  type LanguageTables,
  STAGE_DAYS,
  type StageWait,
  TOPIC_PREFIX,
} from "./schema";
import { type BaseNoteFieldUpdate, type BaseNoteInsert, Writes } from "./writes";
import { Teaching, type TeachItemInput, type TeachPlanInput, type TeachingInput } from "./teaching";
import type { ItemKind, ItemStatus } from "../model/teaching";

// Language-neutral store core: everything that only needs cards, review history,
// pending answers, decks and study sessions, parameterised by one language's table
// names (LanguageSchema). A language store (Japanese: src/db/store.ts) extends
// StoreCore and adds its note model: faces, directions, parsing, identity keys,
// content matching, prompts. See docs/store-core.md.

export type ReviewSource = "chat" | "lesson" | "self" | "ui";

export class UserError extends Error {}

/** Like map, but reports every entry's UserError together (a lesson's batch is fixed in one retry). */
export function mapEntries<T, R>(label: string, xs: readonly T[], fn: (x: T, i: number) => R): R[] {
  const errors: string[] = [];
  const out: R[] = [];
  xs.forEach((x, i) => {
    try {
      out.push(fn(x, i));
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      const at = `${label}[${i}]`;
      errors.push(e.message.startsWith(at) ? e.message : `${at}: ${e.message}`);
    }
  });
  if (errors.length) throw new UserError(errors.join("\n"));
  return out;
}

/** Max characters for one text field (meaning, notes, trap, front, back...). */
export const FIELD_MAX = 2000;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const DEFAULT_SIBLING_GAP = 6 * HOUR;
/** A card whose stability reaches this many days counts as stable in progress reports. */
const STABLE_DAYS = 21;
/** Stats page: log-scale stability bins between 1 day and 1 year (plus one below, one above). */
const STAB_BINS = 10;
/** Stats page: how far back the run of study days is counted. */
const STREAK_LOOKBACK_DAYS = 366;
/** Stats page: review times are grouped in 15-minute slots before being mapped to local days. */
const SLOT_MS = 900_000;
const HARDEST_MAX = 10;
/** ts-fsrs default request_retention (the scheduler doesn't override it). */
const TARGET_RETENTION = 0.9;
/** Sessions without session_end older than this are auto-closed by session_start. */
const OPEN_SESSION_MAX = 12 * HOUR;

/** Daily new-note budget (per user and language, in user_settings.new_cards.<language>). */
export interface NewCardSettings {
  /** New notes to introduce per local day. */
  new_per_day: number;
  /** Floor: the budget under a review backlog, and the slots kept for new notes in every get_due batch. */
  new_min: number;
}
const DEFAULT_NEW_CARDS: NewCardSettings = { new_per_day: 8, new_min: 3 };
/** Typical daily load (scheduling reviews per studied day) with no history in the window. */
const DEFAULT_DAILY_LOAD = 20;
/** The typical daily load is never taken below this (a few light days don't make a backlog). */
const MIN_DAILY_LOAD = 10;
/** Days of history behind the typical daily load. */
const LOAD_WINDOW_DAYS = 14;
/** Due reviews above this multiple of the typical daily load shrink the budget to new_min. */
const BACKLOG_FACTOR = 2;
/** Easy pushes the note's other cards by this share of what an Easy (new card) / Good (started card) would give. */
const SIBLING_PUSH_WEIGHT = 0.5;
const SIBLING_PUSH_REASON = "sibling rated easy";

/**
 * Today's new-note budget (newToday). introduced: notes whose first scheduling review is on
 * today's local date; remaining = budget - introduced (never below 0); reserve: get_due slots
 * kept for new notes in every batch.
 */
export interface NewToday {
  introduced: number;
  budget: number;
  remaining: number;
  reduced_by_backlog?: true;
  reserve: number;
}

/** Order of a deck's new notes in get_due (decks.new_order); unset = by card due date (≈ oldest). */
const NEW_ORDERS = ["oldest", "newest", "random"] as const;
export type NewOrder = (typeof NEW_ORDERS)[number];

/** A row of the cards table. D: this language's direction names. */
export interface CoreCardRow<D extends string = string> extends SchedState {
  id: string;
  note_id: string;
  direction: D;
  suspended: number;
  created_at: number;
  /** JSON SchedState imported from another tool; replays start from it. */
  initial_state?: string | null;
  /** The deck's stage_days, read with the siblings (ratingReadQuery). */
  stage_days?: string | null;
}

/** An answer waiting for grading, as planRatings reads it. */
interface PendingRow {
  id: string;
  card_id: string;
  answer: string | null;
  answered_at: number;
  source: string;
}

/** A measured time from the client, or null. */
/** How the question was asked (review_log.asked_via); anything else is not recorded. */
const validVia = (v: unknown) => (v === "heard" || v === "read" || v === "both" ? v : null);
const validMs = (ms: unknown) => (typeof ms === "number" && Number.isInteger(ms) && ms >= 0 ? ms : null);

/** What a rating batch reads up front (ratingReadQuery), shared by rate, planRatings and planSiblingPushes. */
interface RatingContext<D extends string> {
  cards: CoreCardRow<D>[];
  /** Every card of the rated cards' notes (null when siblings weren't read: no Easy review). */
  byNote: Map<string, CoreCardRow<D>[]> | null;
  /** Siblings the teacher nudged later/sooner in the last 24 h. */
  nudged: Set<string>;
  /** Staged directions are on (read with the siblings). */
  staged: boolean;
  /** First waiting answer per card. */
  pending: Map<string, PendingRow>;
  /** review_ids that already exist in this user's review log. */
  duplicates: Set<string>;
}

/** One review's outcome in rate(). A duplicate (retried review_id) only has the identifying fields and the card's current schedule. */
interface RateResult<D extends string = string> {
  card_id: string;
  direction?: D;
  rating: RatingName;
  reviewed_at?: string | null;
  replayed_history?: boolean;
  state?: string;
  next_due?: string | null;
  interval_days?: number | null;
  graded_pending_answer?: { answer: string | null; answered_at: string | null };
  feedback?: string | null;
  verified?: false;
  early?: true;
  schedule_changed?: false;
  parts?: Record<string, boolean>;
  siblings_pushed?: number;
  review_id?: string;
  duplicate?: true;
}

/** Client-generated review / answer ids (idempotent retries): a UUID. */
const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A valid client id, lowercased; undefined when not given; UserError otherwise. */
function clientId(v: unknown, field = "review_id"): string | undefined {
  if (v == null || v === "") return undefined;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s.length !== 36 || !CLIENT_ID.test(s)) throw new UserError(`${field} must be a UUID (got ${JSON.stringify(v)})`);
  return s;
}

/** Sort orders of the cards browser (browseNotes). */
export const BROWSE_SORTS = ["due", "last_reviewed", "weakest", "strongest", "lapses", "added", "alpha"] as const;
type BrowseSort = (typeof BROWSE_SORTS)[number];
export const BROWSE_STATES = ["new", "learning", "review", "suspended"] as const;
export const BROWSE_DUE = ["now", "today", "overdue"] as const;
export const BROWSE_LINKS = ["any", "missing"] as const;

/** Filters, sort and page of the cards browser. */
export interface BrowseOptions {
  query?: string;
  deck?: string;
  type?: "word" | "basic";
  /** Notes with these tags; tag_mode "all" (every tag) or "any" (default: at least one). */
  tags?: string[];
  tag_mode?: "any" | "all";
  /** Only notes without any tag (ignores tags). */
  untagged?: boolean;
  /** Notes with at least one card in this state (learning includes relearning; the first three count active cards only). */
  state?: (typeof BROWSE_STATES)[number];
  /** now: a started card is due; today: due before local midnight; overdue: was due before today (local). */
  due?: (typeof BROWSE_DUE)[number];
  /** Notes with an active, started card whose stability is below this many days. */
  weak_below_days?: number;
  /** Japanese only: notes with furigana markup (any) or linking to a word that has no note (missing). */
  links?: (typeof BROWSE_LINKS)[number];
  sort?: BrowseSort;
  limit?: number;
  offset?: number;
  tz?: string;
}

/** search_notes filters. */
export interface SearchNotesOptions {
  query?: string;
  deck?: string;
  tag?: string;
  type?: "word" | "basic";
  limit?: number;
  offset?: number;
  /** true: notes with a suspended card; false: notes with none. */
  suspended?: boolean;
}

/** session_start options shared by every language (ask_mode is the language's). */
export interface SessionStartOptions {
  decks?: string[];
  since?: string | number;
  tz?: string;
  kind?: "text" | "voice";
  include_due?: boolean;
  due_limit?: number;
  compact?: boolean;
  include_held_cards?: boolean;
  /** `changes` over the last N days instead of since the last lesson. */
  changes_days?: number;
}

/** A WHERE fragment with its positional bindings. */
export interface SqlPart {
  sql: string;
  vals: unknown[];
}

export interface DeckInfo<D extends string = string> {
  id: string;
  name: string;
  default_directions: D[] | null;
  /** Directions new basic notes get (front>back / back>front); null = front>back only. */
  basic_directions: BasicDirection[] | null;
}

/** Checks a basic-note direction list (note or deck default). */
export function basicDirections(list: readonly string[]): BasicDirection[] {
  const bad = list.filter((d) => !(BASIC_DIRECTIONS as readonly string[]).includes(d));
  if (bad.length) throw new UserError(`Unknown basic direction ${bad.join(", ")}: use front>back and/or back>front`);
  if (!list.length) throw new UserError("Basic directions can't be empty");
  return [...new Set(list)] as BasicDirection[];
}

/** Directions of a new basic note: its own, reversible, the deck's default, then front>back. */
export function newBasicDirections(
  own: readonly string[] | null | undefined,
  reversible: boolean | null | undefined,
  deck: { basic_directions: BasicDirection[] | null },
): BasicDirection[] {
  if (own?.length) return basicDirections(own);
  if (reversible) return ["front>back", "back>front"];
  return deck.basic_directions ?? [...DEFAULT_BASIC_DIRECTIONS];
}

export interface ReviewInput {
  card_id: string;
  rating: RatingName;
  reviewed_at?: string | number;
  source?: ReviewSource;
  answer?: string | null;
  session_id?: string | null;
  /** false: correct but unverifiable (e.g. IME produced the kanji). Default true. */
  verified?: boolean;
  /** true: volunteered answer for a card that wasn't asked; kept in history, schedule unchanged. */
  early?: boolean;
  /** Teacher feedback shown to the learner in the UI. */
  feedback?: string | null;
  /** Per-part result (e.g. {article: false}); stored only when the language logs parts (LanguageSchema.reviewParts). */
  parts?: Record<string, boolean> | null;
  /** Milliseconds from the prompt to the first key typed, and to submitting (web UI). */
  think_ms?: number | null;
  answer_ms?: number | null;
  asked_via?: string | null;
  /**
   * Client-generated UUID (web UI retries): becomes the review_log id; a review whose id is
   * already logged for this user is skipped and reported as duplicate.
   */
  review_id?: string | null;
}

/**
 * A teacher nudge on one card: later (used well in context: part of a good review's gain,
 * `weight` 0..1, default 0.5), sooner (due now, no lapse), due (set the due date), reset (back
 * to new), suspend / unsuspend. `reason` is kept in the nudge log.
 */
export interface NudgeInput {
  /** The card; or name it by content (language fields, e.g. kana/kanji, lemma/article, word/pos, front...). */
  card_id?: string;
  action: "later" | "sooner" | "due" | "reset" | "suspend" | "unsuspend";
  weight?: number;
  due?: string | number;
  reason?: string | null;
  /** Content form: the card's direction; omitted → all of the note's active cards (all cards for unsuspend). */
  direction?: string;
  /** Content form: narrows matching. */
  deck?: string;
  [field: string]: unknown;
}

/** How a content-addressed nudge was matched (note_id; fuzzy / deck_mismatch when loose). */
type NudgeFlags = { note_id?: string; fuzzy?: boolean; deck_mismatch?: boolean };

/** A skipped review / nudge entry, as listed in session_end and nudge_cards `problems`. */
export interface EntryProblem {
  index: number;
  field?: string;
  status: string;
  reason: string;
  input: Record<string, unknown>;
  candidates?: unknown[];
}

/**
 * A content-addressed nudge resolved to its note by the language store (see
 * StoreCore.matchNudgeNotes), or why it couldn't be.
 */
export type NudgeNoteMatch =
  | { note_id: string; fuzzy?: boolean; deck_mismatch?: boolean }
  | { status: string; reason: string; candidates?: unknown[] };

/** Imported schedule as given over the API (times as ISO / local strings). */
export interface ScheduleArg {
  state?: string | number;
  due: string | number;
  stability?: number;
  difficulty?: number;
  last_review?: string | number;
  reps?: number;
  lapses?: number;
}

/** One review to plan with {@link StoreCore.planRatings}. */
export interface RatingEntry<D extends string = string> {
  card: CoreCardRow<D>;
  rating: number;
  at: number;
  /** reviewed_at was given (else a waiting answer's time may be used). */
  timeGiven: boolean;
  source?: ReviewSource;
  defaultSource: ReviewSource;
  answer: string | null;
  session_id: string | null;
  /** false: judged correct but unverifiable (IME kanji). Scheduled like any review. */
  verified?: boolean;
  /** true: volunteered answer to a card that wasn't asked; logged, schedule untouched. */
  early?: boolean;
  feedback?: string | null;
  /** Per-part result, logged when LanguageSchema.reviewParts. */
  parts?: Record<string, boolean> | null;
  think_ms?: number | null;
  answer_ms?: number | null;
  asked_via?: string | null;
  /** The review_log id to use (a client's review_id); default a new UUID. */
  logId?: string;
}

/** A study_sessions row. */
/** The teacher's notes on a lesson (session_end), returned by the next session_starts. */
export interface LessonInput {
  /** What was covered and what went wrong, in a few lines. */
  lesson_note?: string | null;
  /** What the next lesson should do. */
  next_steps?: string | null;
  /** When the lesson ended, if not now (ISO or local). */
  ended_at?: string | null;
}
const LESSON_MAX = 4000;
/** session_start flags "Grade later" answers older than this. */
const PENDING_OLD_DAYS = 3;
function lessonText(v: string | null | undefined, field: string) {
  const s = clean(v);
  if (s && s.length > LESSON_MAX) throw new UserError(`${field} is too long (max ${LESSON_MAX} characters)`);
  return s;
}

/**
 * Lesson text with what an append adds: nothing already written is lost. A text that repeats the
 * stored one (a corrected full note) replaces it.
 */
function joinLessonText(old: string | null, added: string | null) {
  if (!old || !added) return added ?? old;
  if (added.includes(old)) return added;
  if (old.includes(added)) return old;
  return `${old}\n\n${added}`;
}

/**
 * A session_end `seen` entry as resolved by the language store: the note it names (created
 * when unknown and a meaning was given), or why it was skipped.
 */
export type SeenResolution =
  | { note_id: string; faces: Record<string, unknown>; created?: boolean }
  | { status: "ambiguous" | "unmatched"; reason: string; candidates?: unknown[] };

/** Lesson sightings older than this many days make a word stale (stale_words, session_start). */
const STALE_DAYS = 7;
/** A topic is done when this share of its words is known by ear and in production. */
const TOPIC_DONE_PCT = 80;
/** Staged directions: notes whose next direction is opened per day (outside the new-note budget). */
const UNLOCKS_PER_DAY = 5;
/** Topic summary: a direction counts as known once its card's stability reaches this many days. */
const TOPIC_KNOWN_DAYS = 7;
/** A word stays "new" until it was reviewed or seen in this many different lessons (teacher, 3 Dec). */
const NEW_UNTIL_LESSONS = 2;

export interface SessionRow {
  id: string;
  kind: string | null;
  decks: string | null;
  since: number;
  started_at: number;
  ended_at: number | null;
  closed_by: string | null;
  summary: string | null;
  end_request_hash: string | null;
  /** Time of the last session_end append (ended_at stays the lesson's own end). */
  appended_at?: number | null;
  lesson_note: string | null;
  next_steps: string | null;
}

/** Filters shared by every language's get_due. */
export interface DueQuery<D extends string = string> {
  deck?: string;
  decks?: string[];
  tag?: string;
  directions?: D[];
  include_new?: boolean;
  sibling_gap_hours?: number;
  /** Practice ahead: also return cards not due yet (after the due ones), ignoring the sibling gap. */
  include_not_due?: boolean;
  /** Only these cards (card ids, or note ids for all their cards), even suspended or waiting for grading. */
  cards?: string[];
}

/** A due-card row: card fields, note type, notes/trap/extra, deck name (plus the face columns, see dueRows). */
export interface DueRow<D extends string = string> {
  card_id: string;
  direction: D;
  state: number;
  due: number;
  note_id: string;
  type: "word" | "basic";
  notes: string | null;
  trap: string | null;
  extra: string | null;
  deck_name: string;
  held_since: number | null;
  /** 1: a new card opened by staged directions (counts against UNLOCKS_PER_DAY). */
  gated?: number;
  /** 1 when the note has a started card (its new cards don't count against the daily budget). */
  note_started: number;
}

// ---------- small helpers (shared with language stores) ----------

export const clean = (v: string | null | undefined) => {
  if (v == null) return null;
  const t = String(v).trim();
  return t === "" ? null : t;
};
export const parseJson = <T>(v: string | null, fallback: T): T => (v ? (JSON.parse(v) as T) : fallback);
export const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

/** Days from the review to the next due date (from the card's last scheduling review). */
export function intervalDays(state: SchedState, at: number) {
  const from = state.last_review ?? at;
  return Math.round(((state.due - from) / DAY) * 10) / 10;
}

/** Directions of the cards that are not suspended (compact lookup), from cardSummaries rows. */
export function activeCardDirections(cards: readonly Record<string, unknown>[] | undefined) {
  return (cards ?? []).filter((c) => !c.suspended).map((c) => c.direction as string);
}

/** Stable JSON (sorted keys) for request hashing. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

async function sha256Hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How a study session was closed, for the agent. */
function endedBy(closedBy: string | null) {
  return closedBy === "auto"
    ? {
        ended_by: "auto",
        ended_reason:
          "auto-closed by a later session_start: open for more than 12 h without session_end (closed at its last logged review); one session_end is still accepted",
      }
    : closedBy === "session_end"
      ? {
          ended_by: "session_end",
          ended_reason: "closed by a session_end call",
        }
      : { ended_by: "unknown", ended_reason: "closed before the close reason was recorded" };
}

const zeros = (n: number) => Array.from({ length: n }, () => 0);

/** Reviews of one local day on the Stats page (scheduled, of which "again", and early). */
interface DayActivity {
  reviews: number;
  again: number;
  early: number;
}

/** Scheduled reviews and how many passed (not "again"), all and verified only; early answers apart. */
interface RetentionCounts {
  reviews: number;
  passed: number;
  reviews_verified: number;
  passed_verified: number;
  early: number;
}

export function round2(v: number | null | undefined) {
  return v == null ? null : Math.round(v * 100) / 100;
}

export function groupBy<T>(xs: readonly T[], key: (x: T) => string) {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

export function dedupe<T extends { note_id: string }>(xs: T[]) {
  const seen = new Set<string>();
  return xs.filter((x) => !seen.has(x.note_id) && seen.add(x.note_id));
}

function pickState(s: SchedState): SchedState {
  return {
    due: s.due,
    stability: s.stability,
    difficulty: s.difficulty,
    elapsed_days: s.elapsed_days,
    scheduled_days: s.scheduled_days,
    learning_steps: s.learning_steps,
    reps: s.reps,
    lapses: s.lapses,
    state: s.state,
    last_review: s.last_review,
  };
}

/** A card's schedule as logged in card_nudges.before / after. */
function nudgeView(s: SchedState, suspended: number) {
  return {
    state: STATE_NAMES[s.state],
    due: iso(s.due),
    stability_days: Math.round(s.stability * 10) / 10,
    suspended: !!suspended,
  };
}

/** Name the constraint behind a UNIQUE failure (nothing was written). */
export function uniqueMessage(msg: string, schema?: LanguageSchema) {
  const lang = schema?.notes.uniqueReason?.(msg) ?? null;
  const why = msg.includes("study_sessions.id")
    ? "This study session was already ended (by another or a retried session_end); start a new session"
    : lang
      ? lang
      : msg.includes("notes.external_id") || msg.includes("notes_external")
        ? "Another note already has this external_id"
        : msg.includes("decks.")
          ? "A deck with this name was created at the same time; retry"
          : msg.includes("cards.")
            ? "That card already exists (concurrent change); retry"
            : msg.includes("note_tags")
              ? "Duplicate tag"
              : `Duplicate value (${msg.replace(/^Error:\s*/, "").slice(0, 200)})`;
  return `${why}. Nothing was written.`;
}

/**
 * Language-neutral store core. Every query is scoped to one user and runs against the
 * tables of `schema`. Type parameters: D = direction names, NI / NU = note insert and
 * note update rows of this language (see Writes).
 *
 * Public methods here are complete tools (rate, gradeLater, setSchedule, markFeedbackSeen,
 * listDecks, stats). Protected methods are building blocks a language store composes
 * into get_due, session_start, session_end, lookup and note_history.
 */
export class StoreCore<
  D extends string = string,
  NI extends BaseNoteInsert = BaseNoteInsert,
  NU extends BaseNoteFieldUpdate = BaseNoteFieldUpdate,
> {
  constructor(
    protected db: D1Database,
    readonly userId: string,
    protected clock: () => number,
    readonly defaultTz: string,
    readonly schema: LanguageSchema,
  ) {}

  protected get t(): LanguageTables {
    return this.schema.tables;
  }

  protected id() {
    return crypto.randomUUID();
  }

  protected tz(tz?: string | null) {
    const t = tz || this.defaultTz;
    if (!isValidTz(t)) throw new UserError(`Unknown time zone "${t}" (use an IANA name like Europe/Paris)`);
    return t;
  }

  protected writes(now = this.clock()) {
    return new Writes<NI, NU>(this.db, this.userId, now, emptyState(now), this.schema);
  }

  /** Run all collected writes in one atomic batch; returns the statement count. */
  protected async commit(w: Writes<NI, NU>) {
    await this.unparkGroups(w);
    const stmts = w.statements();
    if (!stmts.length) return 0;
    try {
      await this.db.batch(stmts);
    } catch (e) {
      const msg = String(e);
      if (msg.includes("UNIQUE")) throw new UserError(uniqueMessage(msg, this.schema));
      throw e;
    }
    return stmts.length;
  }

  /** SQL condition on cards `c`: no answer waiting for grading (such cards are not asked or counted as due). */
  protected get notPending() {
    return `NOT EXISTS (SELECT 1 FROM ${this.t.pendingAnswers} pa WHERE pa.card_id = c.id AND pa.graded_at IS NULL)`;
  }

  /**
   * Staged directions on card alias c in deck alias d (no bindings). gated: a never-reviewed card whose direction
   * waits for another one; locked: and that one isn't stable yet. A review starts the card, and a
   * sooner / due / unsuspend nudge opens it by hand: neither is gated any more.
   */
  protected get staged() {
    const stages = Object.entries(this.schema.stages ?? {});
    if (!stages.length) return { gated: "0", locked: "0" };
    const t = this.t;
    const pick = (f: (s: { from: string; wait: StageWait }) => string) =>
      `CASE c.direction ${stages.map(([d, s]) => `WHEN '${d}' THEN ${f(s)}`).join(" ")} END`;
    const from = `g.note_id = c.note_id AND g.suspended = 0 AND g.direction = ${pick((s) => `'${s.from}'`)}`;
    const gated = `(c.state = 0
      AND COALESCE((SELECT json_extract(us.settings, '$.staged.${this.schema.language}') FROM user_settings us WHERE us.user_id = c.user_id), 1)
      AND EXISTS (SELECT 1 FROM ${t.cards} g WHERE ${from})
      AND NOT EXISTS (SELECT 1 FROM card_nudges u WHERE u.user_id = c.user_id AND u.card_id = c.id
                        AND u.action IN ('sooner', 'due', 'unsuspend')))`;
    const stable = `EXISTS (SELECT 1 FROM ${t.cards} g WHERE ${from} AND g.state != 0 AND g.stability >= ${pick((s) => `COALESCE(json_extract(d.stage_days, '$.${s.wait}'), ${STAGE_DAYS[s.wait]})`)})`;
    return { gated, locked: `(${gated} AND NOT ${stable})` };
  }

  /** Cards opened by staged directions and first reviewed today: note_id, direction. */
  private unlocksStartedQuery(now: number) {
    const t = this.t;
    const [start] = localDayBounds(now, this.tz());
    return this.db
      .prepare(
        `SELECT c.note_id, c.direction FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
         JOIN json_each(?3) s ON s.key = c.direction
         WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND c.suspended = 0
           AND NOT EXISTS (SELECT 1 FROM ${t.reviewLog} e WHERE e.card_id = c.id AND e.reviewed_at < ?2)
           AND EXISTS (SELECT 1 FROM ${t.cards} g JOIN ${t.reviewLog} e ON e.card_id = g.id
                       WHERE g.note_id = c.note_id AND g.direction = json_extract(s.value, '$.from') AND e.reviewed_at < ?2)
         GROUP BY c.id`,
      )
      .bind(this.userId, start, JSON.stringify(this.schema.stages ?? {}));
  }

  /** session_start `unlocked_today`: words whose next direction opened (staged directions), with what to ask. */
  private async unlockedToday(now: number) {
    if (!this.schema.stages) return [];
    const q = this.dueRowsQuery({}, now, true);
    const [settings, ...rs] = await this.db.batch([this.settingsStatement(), ...q.stmts]);
    if (!this.isStaged(this.parseSettings(settings))) return [];
    const open = q.finish(rs).results.filter((r) => r.gated);
    const started = (rs[2]?.results ?? []) as { note_id: string; direction: string }[];
    const dirs = groupBy([...started, ...open], (r) => r.note_id);
    const { results } = await this.db
      .prepare(
        `SELECT n.id AS note_id, n.type, ${this.summarySql} FROM ${this.t.notes} n
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify([...dirs.keys()]))
      .all<Record<string, unknown> & { note_id: string; type: string }>();
    return results.map((r) => ({
      ...this.splitSummary(r)[0],
      directions: dirs.get(r.note_id)!.map((x) => x.direction),
      note_id: r.note_id,
    }));
  }

  protected async setStaged(on: boolean) {
    await this.patchUserSettings({ staged: { [this.schema.language]: on } });
  }

  /** Staged directions are on for this language (default; user_settings can switch them off). */
  protected isStaged(settings: Record<string, unknown>) {
    return (
      !!this.schema.stages && (settings.staged as Record<string, unknown> | undefined)?.[this.schema.language] !== false
    );
  }

  /**
   * HAVING clause for "hardest notes" (grouped by n.id, cards c): only notes that are
   * actually struggling, so the list may be short or empty. Takes one positional
   * parameter (the window start) for the again/hard check.
   */
  protected get struggling() {
    return `(SUM(c.lapses) > 0
  OR SUM(c.reps >= 2 AND c.stability < 1) > 0
  OR EXISTS (SELECT 1 FROM ${this.t.reviewLog} hr JOIN ${this.t.cards} hc ON hc.id = hr.card_id
             WHERE hc.note_id = n.id AND hr.rating <= 2 AND hr.affects_schedule = 1 AND hr.reviewed_at >= ?))`;
  }

  /** Summary columns on alias n, e.g. "n.kanji, n.kana, n.meaning, n.front". */
  protected get summarySql() {
    return this.schema.notes.summaryColumns.map((c) => `n.${c}`).join(", ");
  }

  /** Split a row with `type` + summary columns into [faces, the remaining fields]. */
  protected splitSummary<R extends Record<string, unknown>>(
    row: R,
  ): [Record<string, unknown>, Record<string, unknown>] {
    const rest: Record<string, unknown> = { ...row };
    delete rest.type;
    for (const c of this.schema.notes.summaryColumns) delete rest[c];
    return [this.schema.notes.summaryFaces(row as { type: string } & Record<string, unknown>), rest];
  }

  /** `AND <alias>language = ?` (study_sessions is shared between languages), with its binding. */
  private sessLang(alias = "") {
    return { sql: ` AND ${alias}language = ?`, vals: [this.schema.sessionLanguage] as unknown[] };
  }

  // ---------- decks ----------

  /** Tags in use, with how many notes carry each. */
  async listTags() {
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `SELECT g.tag, COUNT(*) AS notes FROM ${t.noteTags} g JOIN ${t.notes} n ON n.id = g.note_id
         WHERE n.user_id = ? GROUP BY g.tag ORDER BY g.tag`,
      )
      .bind(this.userId)
      .all<{ tag: string; notes: number }>();
    return results;
  }

  /**
   * Cards browser: ids of the notes matching the filters, in the asked order, one page, and
   * the total match count. Note-level keys come from the note's active cards (suspended ones
   * only count for state "suspended" and lapses): next due = earliest due of a started card,
   * stability = the weakest started card. Notes without such a card sort last.
   * `search` is the language's text-search condition on n; `alpha` its sort key on n.
   */
  protected async browseIds(opts: BrowseOptions, search: SqlPart | null, alpha: string) {
    const t = this.t;
    const now = this.clock();
    const where = ["n.user_id = ?"];
    const vals: unknown[] = [this.userId];
    const add = (sql: string, ...v: unknown[]) => {
      where.push(sql);
      vals.push(...v);
    };
    if (search) add(search.sql, ...search.vals);
    if (opts.deck) add("d.name = ?", opts.deck);
    if (opts.type) add("n.type = ?", opts.type);
    if (opts.untagged) add(`NOT EXISTS (SELECT 1 FROM ${t.noteTags} g WHERE g.note_id = n.id)`);
    else if (opts.tags?.length) {
      const tags = [...new Set(opts.tags)];
      if (opts.tag_mode === "all")
        add(
          `(SELECT COUNT(*) FROM ${t.noteTags} g WHERE g.note_id = n.id AND g.tag IN (SELECT value FROM json_each(?))) = ?`,
          JSON.stringify(tags),
          tags.length,
        );
      else
        add(
          `EXISTS (SELECT 1 FROM ${t.noteTags} g WHERE g.note_id = n.id AND g.tag IN (SELECT value FROM json_each(?)))`,
          JSON.stringify(tags),
        );
    }
    if (opts.state === "new") add("a.n_new > 0");
    else if (opts.state === "learning") add("a.n_learning > 0");
    else if (opts.state === "review") add("a.n_review > 0");
    else if (opts.state === "suspended") add("a.n_susp > 0");
    if (opts.due) {
      const tz = this.tz(opts.tz);
      const today = formatLocal(now, tz).slice(0, 10);
      const [y, m, d] = today.split("-").map(Number) as [number, number, number];
      const tomorrow = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
      if (opts.due === "now") add("a.next_due <= ?", now);
      else if (opts.due === "today") add("a.next_due < ?", parseTime(tomorrow, tz));
      else add("a.next_due < ?", parseTime(today, tz));
    }
    if (opts.weak_below_days != null && opts.weak_below_days > 0) add("a.min_stab < ?", opts.weak_below_days);

    // NULL keys (no started card) last whatever the direction; n.id keeps pages stable.
    const order: Record<BrowseSort, string> = {
      due: "a.next_due IS NULL, a.next_due, n.created_at DESC",
      last_reviewed: "a.last_review IS NULL, a.last_review DESC",
      weakest: "a.min_stab IS NULL, a.min_stab, a.next_due",
      strongest: "a.min_stab IS NULL, a.min_stab DESC",
      lapses: "COALESCE(a.lapses, 0) DESC, a.min_stab IS NULL, a.min_stab",
      added: "n.created_at DESC",
      alpha: `${alpha} COLLATE NOCASE, n.created_at`,
    };
    const sort = opts.sort && order[opts.sort] ? opts.sort : "due";
    const from = `WITH a AS (
        SELECT c.note_id,
               MIN(CASE WHEN c.suspended = 0 AND c.state != 0 THEN c.due END) AS next_due,
               MIN(CASE WHEN c.suspended = 0 AND c.state != 0 THEN c.stability END) AS min_stab,
               MAX(c.last_review) AS last_review,
               SUM(c.lapses) AS lapses,
               SUM(c.suspended = 0 AND c.state = 0) AS n_new,
               SUM(c.suspended = 0 AND c.state IN (1, 3)) AS n_learning,
               SUM(c.suspended = 0 AND c.state = 2) AS n_review,
               SUM(c.suspended = 1) AS n_susp
        FROM ${t.cards} c WHERE c.user_id = ? GROUP BY c.note_id)
      SELECT %COLS% FROM ${t.notes} n JOIN ${t.decks} d ON d.id = n.deck_id LEFT JOIN a ON a.note_id = n.id
      WHERE ${where.join(" AND ")}`;
    const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 50) || 50, 100));
    const offset = Math.max(0, Math.floor(opts.offset ?? 0) || 0);
    const [page, count] = await this.db.batch<{ id: string } | { n: number }>([
      this.db
        .prepare(`${from.replace("%COLS%", "n.id")} ORDER BY ${order[sort]}, n.id LIMIT ? OFFSET ?`)
        .bind(this.userId, ...vals, limit, offset),
      this.db.prepare(from.replace("%COLS%", "COUNT(*) AS n")).bind(this.userId, ...vals),
    ]);
    return {
      ids: (page!.results as { id: string }[]).map((r) => r.id),
      total: (count!.results[0] as { n: number } | undefined)?.n ?? 0,
      sort,
      limit,
      offset,
    };
  }

  async listDecks() {
    const now = this.clock();
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `SELECT d.id, d.name, d.description, d.default_directions, d.basic_directions, d.new_order, d.stage_days,
           (SELECT COUNT(*) FROM ${t.notes} n WHERE n.deck_id = d.id) AS notes,
           (SELECT COUNT(*) FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
              WHERE n.deck_id = d.id AND c.suspended = 0) AS cards,
           (SELECT COUNT(*) FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
              WHERE n.deck_id = d.id AND c.suspended = 0 AND c.state != 0 AND c.due <= ? AND ${this.notPending}) AS due_reviews,
           (SELECT COUNT(*) FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
              WHERE n.deck_id = d.id AND c.suspended = 0 AND c.state = 0 AND ${this.notPending} AND NOT ${this.staged.locked}) AS new_cards,
           (SELECT COUNT(*) FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id JOIN ${t.notes} n ON n.id = c.note_id
              WHERE n.deck_id = d.id AND p.graded_at IS NULL) AS pending_grading
         FROM ${t.decks} d WHERE d.user_id = ? ORDER BY d.name`,
      )
      .bind(now, this.userId)
      .all<{
        id: string;
        name: string;
        description: string | null;
        default_directions: string | null;
        basic_directions: string | null;
        new_order: string | null;
        stage_days: string | null;
      }>();
    const waits = new Set(Object.values(this.schema.stages ?? {}).map((s) => s.wait));
    return results.map(({ basic_directions, new_order, stage_days, ...d }) => {
      const days = { ...STAGE_DAYS, ...parseJson<Partial<typeof STAGE_DAYS>>(stage_days, {}) };
      const basic = parseJson<BasicDirection[] | null>(basic_directions, null);
      return {
        ...d,
        default_directions: parseJson<D[] | null>(d.default_directions, null),
        ...(basic ? { basic_directions: basic } : {}),
        ...(new_order ? { new_order } : {}),
        ...(waits.has("production") ? { production_after_days: days.production } : {}),
        ...(waits.has("kanji") ? { kanji_after_days: days.kanji } : {}),
      };
    });
  }

  /** update_deck's new_order: the statement setting it (null = back to the default order). */
  protected deckNewOrderStatement(deckId: string, order: NewOrder | null) {
    return this.db
      .prepare(`UPDATE ${this.t.decks} SET new_order = ? WHERE id = ? AND user_id = ?`)
      .bind(order, deckId, this.userId);
  }

  protected async getDeck(name: string): Promise<DeckInfo<D> | null> {
    const d = await this.db
      .prepare(
        `SELECT id, name, default_directions, basic_directions FROM ${this.t.decks} WHERE user_id = ? AND name = ?`,
      )
      .bind(this.userId, name.trim())
      .first<DeckRow>();
    return d ? deckInfo<D>(d) : null;
  }

  protected async loadDecks() {
    const { results } = await this.db
      .prepare(`SELECT id, name, default_directions, basic_directions FROM ${this.t.decks} WHERE user_id = ?`)
      .bind(this.userId)
      .all<DeckRow>();
    return new Map<string, DeckInfo<D>>(results.map((d) => [d.name, deckInfo<D>(d)]));
  }

  /** Decks are created on first use (inside the same batch), so "add to deck X" just works. */
  protected deckResolver(w: Writes<NI, NU>, decks: Map<string, DeckInfo<D>>) {
    return (name: string): DeckInfo<D> => {
      const n = name.trim();
      if (!n) throw new UserError("Deck name is empty");
      let d = decks.get(n);
      if (!d) {
        // "lessons" means the deck "Lessons": a new deck only for a new name.
        const same = [...decks.values()].filter((x) => x.name.toLowerCase() === n.toLowerCase());
        if (same.length === 1) d = same[0]!;
      }
      if (!d) {
        d = { id: this.id(), name: n, default_directions: null, basic_directions: null };
        decks.set(n, d);
        w.decks.push({ id: d.id, name: n, description: null, default_directions: null });
      }
      return d;
    };
  }

  // ---------- shared deck / note operations (language hooks first) ----------

  /** Word directions of a deck without its own default_directions (session_start overview, apply_to_existing). */
  protected get defaultWordDirections(): readonly D[] {
    return [];
  }

  /** Checks word directions given for a deck (throws a UserError); returns the list to use. */
  protected wordDirections(dirs: readonly string[]): D[] {
    return [...dirs] as D[];
  }

  /** Throws a UserError when `d` can't be switched on or off on a note of this type (set_directions). */
  protected checkNoteDirection(d: string, type: "word" | "basic") {
    const basic = (BASIC_DIRECTIONS as readonly string[]).includes(d);
    if (type === "basic" ? !basic : basic) throw new UserError(`${d} is not a ${type} direction`);
  }

  /** Which cards to create, reactivate and suspend so a note has exactly its enabled directions. */
  protected cardPlan(
    _note: { id: string },
    enabled: readonly D[],
    existing: readonly CoreCardRow<D>[],
  ): { create: D[]; activate: D[]; suspend: D[] } {
    const have = new Map(existing.map((c) => [c.direction, c]));
    const plan = { create: [] as D[], activate: [] as D[], suspend: [] as D[] };
    for (const d of enabled) {
      const c = have.get(d);
      if (!c) plan.create.push(d);
      else if (c.suspended) plan.activate.push(d);
    }
    for (const c of existing) if (!enabled.includes(c.direction) && !c.suspended) plan.suspend.push(c.direction);
    return plan;
  }

  /**
   * Create/suspend/reactivate cards (in `w`) so they match the note's enabled directions (cardPlan).
   * `already`: directions that were on before this change. A suspended card of one of those was
   * set aside on purpose (by the teacher, or a retired sentence) and stays suspended.
   */
  protected planReconcile(
    w: Writes<NI, NU>,
    note: { id: string },
    enabled: readonly D[],
    existing: readonly CoreCardRow<D>[],
    already: readonly D[],
  ) {
    const plan = this.cardPlan(note, enabled, existing);
    plan.activate = plan.activate.filter((d) => !already.includes(d));
    const byDir = new Map(existing.map((c) => [c.direction, c.id]));
    for (const d of plan.create) w.cards.push([this.id(), note.id, d]);
    for (const d of plan.activate) w.cardFlags.push([byDir.get(d)!, 0]);
    for (const d of plan.suspend) w.cardFlags.push([byDir.get(d)!, 1]);
    return plan;
  }

  /** create_deck: inserts the deck unless it exists (nothing changes then); returns the trimmed name. */
  protected async insertDeck(
    name: string,
    description?: string | null,
    defaultDirections?: readonly string[] | null,
    basicDirs?: readonly string[] | null,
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
    return name;
  }

  /**
   * Change a deck's description / default directions / new-note order. Defaults apply to notes
   * added later; apply_to_existing also sets enabled_directions on every word note in the deck
   * (only where it differs) and reconciles its cards (suspends, never deletes).
   */
  async updateDeck(
    name: string,
    opts: {
      default_directions?: readonly string[] | null;
      basic_directions?: readonly string[] | null;
      description?: string | null;
      apply_to_existing?: boolean;
      /** Order of new notes in get_due; null = back to the default (card due date, ≈ oldest first). */
      new_order?: NewOrder | null;
      /** Staged directions: days of stable recognition before production / kanji open; null = default. */
      production_after_days?: number | null;
      kanji_after_days?: number | null;
    },
  ) {
    for (const k of ["production_after_days", "kanji_after_days"] as const) {
      const v = opts[k];
      if (v != null && !(Number.isInteger(v) && v >= 0 && v <= 365))
        throw new UserError(`${k} must be a whole number from 0 to 365`);
    }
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
    // json_patch: a field left out keeps its value, null removes it (back to the default).
    if (opts.production_after_days !== undefined || opts.kanji_after_days !== undefined)
      w.pre.push(
        this.db
          .prepare(
            `UPDATE ${this.t.decks} SET stage_days = json_patch(COALESCE(stage_days, '{}'), ?) WHERE id = ? AND user_id = ?`,
          )
          .bind(
            JSON.stringify({ production: opts.production_after_days, kanji: opts.kanji_after_days }),
            deck.id,
            this.userId,
          ),
      );
    let applied: {
      word_notes: number;
      cards_created: number;
      cards_suspended: number;
      cards_reactivated: number;
    } | null = null;
    if (opts.apply_to_existing) {
      const enabled = [...(opts.default_directions ?? deck.default_directions ?? this.defaultWordDirections)] as D[];
      const [notes, cards] = await Promise.all([
        this.db
          .prepare(`SELECT * FROM ${this.t.notes} WHERE user_id = ? AND deck_id = ? AND type = 'word'`)
          .bind(this.userId, deck.id)
          .all<BaseNoteInsert>(),
        this.db
          .prepare(
            `SELECT c.* FROM ${this.t.cards} c JOIN ${this.t.notes} n ON n.id = c.note_id
             WHERE c.user_id = ? AND n.deck_id = ? AND n.type = 'word'`,
          )
          .bind(this.userId, deck.id)
          .all<CoreCardRow<D>>(),
      ]);
      const byNote = groupBy(cards.results, (c) => c.note_id);
      applied = { word_notes: notes.results.length, cards_created: 0, cards_suspended: 0, cards_reactivated: 0 };
      const enabledJson = JSON.stringify(enabled);
      for (const n of notes.results) {
        if (n.enabled_directions !== enabledJson) w.patchNote({ id: n.id, enabled_directions: enabledJson } as NU);
        const before = parseJson<D[]>(n.enabled_directions, []);
        const plan = this.planReconcile(w, n, enabled, byNote.get(n.id) ?? [], before);
        applied.cards_created += plan.create.length;
        applied.cards_suspended += plan.suspend.length;
        applied.cards_reactivated += plan.activate.length;
      }
    }
    await this.commit(w);
    return { ...(await this.listDecks()).find((d) => d.id === deck.id), applied_to_existing: applied };
  }

  /** set_directions: switch directions on / off on one note and reconcile its cards, in one batch. */
  protected async changeDirections(noteId: string, enable: readonly string[], disable: readonly string[]) {
    const n = await this.db
      .prepare(`SELECT * FROM ${this.t.notes} WHERE id = ? AND user_id = ?`)
      .bind(noteId, this.userId)
      .first<BaseNoteInsert>();
    if (!n) throw new UserError(`No note ${noteId}`);
    for (const d of [...enable, ...disable]) this.checkNoteDirection(d, n.type);
    const cur = new Set(parseJson<D[]>(n.enabled_directions, []));
    // Enabling a direction explicitly also brings back a card that was set aside.
    const already = [...cur].filter((d) => !enable.includes(d));
    enable.forEach((d) => cur.add(d as D));
    disable.forEach((d) => cur.delete(d as D));
    n.enabled_directions = JSON.stringify([...cur]);
    const w = this.writes();
    w.patchNote({ id: n.id, enabled_directions: n.enabled_directions } as NU);
    this.planReconcile(w, n, [...cur], await this.cardsOf(n.id), already);
    await this.commit(w);
  }

  /**
   * delete_notes: deletes several notes (cascades to cards, tags, history); reports what was
   * deleted, each note as `brief` shows it.
   */
  protected async removeNotes<B extends object>(
    noteIds: string[],
    opts: { confirm?: boolean },
    brief: (n: BaseNoteInsert & { deck_name: string }) => B,
  ) {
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
      .all<BaseNoteInsert & { deck_name: string; cards: number; reviews: number }>();
    if (results.length) {
      await this.db
        .prepare(`DELETE FROM ${t.notes} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .bind(this.userId, JSON.stringify(results.map((r) => r.id)))
        .run();
    }
    const found = new Set(results.map((r) => r.id));
    return {
      deleted: results.map((r) => ({ ...brief(r), cards: r.cards, reviews: r.reviews })),
      not_found: ids.filter((id) => !found.has(id)),
    };
  }

  /**
   * Feedback inbox: reviews with teacher feedback, newest first, and the count not seen yet.
   * `note` gives each item's note part (between note_id and rating).
   */
  protected async feedbackItems<F extends object>(
    opts: { unseen_only?: boolean; limit?: number },
    note: (r: BaseNoteInsert & { direction: D }) => F,
  ) {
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
    const results = (list?.results ?? []) as (BaseNoteInsert & {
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
        ...note(r),
        rating: RATING_NAMES[r.rating] ?? r.rating,
        answer: r.answer,
        feedback: r.feedback,
        reviewed_at: iso(r.reviewed_at),
        seen: r.feedback_seen_at != null,
      })),
    };
  }

  /** Text search for search_notes / the cards browser: a LIKE per face column and on notes. */
  protected searchWhere(query?: string): SqlPart | null {
    if (!query) return null;
    const pat = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cols = [...this.schema.notes.faceColumns, "notes"];
    return { sql: `(${cols.map((c) => `n.${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`, vals: cols.map(() => pat) };
  }

  /** search_notes rows, newest first: `select` over `n` (note) and `d` (deck); `extra` is ANDed after the text search. */
  protected async searchRows<R>(opts: SearchNotesOptions, select: string, extra: SqlPart | null = null) {
    const where = ["n.user_id = ?"];
    const vals: unknown[] = [this.userId];
    for (const part of [this.searchWhere(opts.query), extra]) {
      if (!part) continue;
      where.push(part.sql);
      vals.push(...part.vals);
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
        `SELECT ${select} FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`,
      )
      .bind(...vals)
      .all<R>();
    return results;
  }

  /**
   * session_start: opens a study session; per-deck overview since the last session (or `since`)
   * and, unless compact, the first due prompts (`getDue`: the language's get_due, with its ask_mode). The returned
   * session_id goes to session_end.
   */
  protected async startSession<Due extends object>(
    opts: SessionStartOptions,
    getDue: (q: { decks: string[]; limit: number; new_today: NewToday }) => Promise<Due>,
  ) {
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const allDecks = await this.listDecks();
    const wanted = opts.decks?.length ? opts.decks.map((d) => d.trim()) : null;
    const unknown = wanted ? wanted.filter((d) => !allDecks.some((x) => x.name === d)) : [];
    const decks = wanted ? allDecks.filter((d) => wanted.includes(d.name)) : allDecks;
    const { sessionId, since, sinceSource, openSessions, recentLessons, patterns, extras } = await this.openSession(
      { since: opts.since, tz, kind: opts.kind, decks: wanted, changes_days: opts.changes_days },
      now,
    );
    const perDeck = await this.deckOverview(decks, since, now, this.defaultWordDirections);
    const newToday = await this.newToday(now, tz);
    const due =
      !opts.compact && (opts.include_due ?? true)
        ? await getDue({
            decks: decks.map((d) => d.name),
            limit: opts.due_limit ?? 20,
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

  // ---------- times and schedules ----------

  protected parseReviewTime(v: string | number | undefined, now: number, tz: string) {
    const at = v == null || v === "" ? now : parseTime(v, tz);
    if (Number.isNaN(at)) throw new UserError(`Bad reviewed_at: ${v} (use ISO 8601, e.g. 2026-11-20T15:04:00+01:00)`);
    if (at > now + 5 * 60_000) throw new UserError(`reviewed_at is in the future: ${v}`);
    return at;
  }

  /** Validate an imported schedule (times in ISO or local "YYYY-MM-DD HH:mm" in tz). */
  protected parseSchedule(s: ScheduleArg, tz: string, what = "schedule"): SchedState {
    const time = (v: string | number | undefined, name: string) => {
      if (v == null || v === "") return undefined;
      const t = typeof v === "number" ? v : parseTime(v, tz);
      if (Number.isNaN(t)) throw new UserError(`${what}: bad ${name} "${v}" (ISO 8601 or 'YYYY-MM-DD HH:mm')`);
      return t;
    };
    try {
      return importedState(
        { ...s, due: time(s.due, "due")!, last_review: time(s.last_review, "last_review") },
        this.clock(),
      );
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError(`${what}: ${(e as Error).message}`);
    }
  }

  // ---------- reviews ----------

  protected async cardsByIds(ids: readonly string[]) {
    const { results } = await this.cardsByIdsStatement(ids).all<CoreCardRow<D>>();
    return results;
  }

  // Id lookups are driven by the json_each list (CROSS JOIN keeps it the outer loop), so they
  // use the primary key / note_id index instead of scanning the user's cards.
  private cardsByIdsStatement(ids: readonly string[]) {
    return this.db
      .prepare(
        `SELECT c.* FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${this.t.cards} c ON c.id = j.value
         WHERE c.user_id = ?1 ORDER BY c.suspended, c.due, c.rowid`,
      )
      .bind(this.userId, JSON.stringify(ids));
  }

  /**
   * The reads of a rating batch as statements for ONE db.batch: the cards (`cardIds`, or with
   * `siblings` every card of their notes, or of `noteIds`), the teacher's later/sooner nudges of
   * the last 24 h on those siblings (planSiblingPushes), the answers waiting for grading of
   * `cardIds` (with `pending`), and which `reviewIds` already exist (idempotent retries).
   */
  private ratingReadQuery(o: {
    cardIds: readonly string[];
    noteIds?: readonly string[];
    siblings: boolean;
    pending: boolean;
    reviewIds?: readonly string[];
  }) {
    const t = this.t;
    const ids = JSON.stringify(o.cardIds);
    const notes = o.noteIds
      ? `(SELECT DISTINCT value AS note_id FROM json_each(?2))`
      : `(SELECT DISTINCT c.note_id FROM json_each(?2) j CROSS JOIN ${t.cards} c ON c.id = j.value WHERE c.user_id = ?1)`;
    const noteArg = o.noteIds ? JSON.stringify(o.noteIds) : ids;
    const stmts: D1PreparedStatement[] = [];
    const at = { cards: -1, nudges: -1, settings: -1, pending: -1, dupes: -1 };
    if (o.siblings) {
      at.cards = stmts.length;
      stmts.push(
        this.db
          .prepare(
            `SELECT s.*, (SELECT d.stage_days FROM ${t.notes} n JOIN ${t.decks} d ON d.id = n.deck_id WHERE n.id = s.note_id) AS stage_days
             FROM ${notes} k CROSS JOIN ${t.cards} s ON s.note_id = k.note_id
             WHERE +s.user_id = ?1 ORDER BY s.suspended, s.due, s.rowid`,
          )
          .bind(this.userId, noteArg),
      );
      // The teacher's own later/sooner of the last 24 h wins (earlier sibling pushes don't block).
      at.nudges = stmts.length;
      stmts.push(
        this.db
          .prepare(
            `SELECT DISTINCT cn.card_id FROM card_nudges cn
             WHERE cn.user_id = ?1 AND cn.language = ?3 AND cn.action IN ('later', 'sooner') AND cn.review_id IS NULL
               AND cn.created_at > ?4 AND cn.card_id IN (SELECT s.id FROM ${notes} k CROSS JOIN ${t.cards} s ON s.note_id = k.note_id)`,
          )
          .bind(this.userId, noteArg, this.schema.language, this.clock() - DAY),
      );
      if (this.schema.stages) at.settings = stmts.push(this.settingsStatement()) - 1;
    } else if (!o.noteIds && o.cardIds.length) {
      at.cards = stmts.length;
      stmts.push(this.cardsByIdsStatement(o.cardIds));
    }
    if (o.pending && o.cardIds.length) {
      at.pending = stmts.length;
      stmts.push(
        this.db
          .prepare(
            `SELECT p.id, p.card_id, p.answer, p.answered_at, p.source
             FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${t.pendingAnswers} p ON p.card_id = j.value
             WHERE +p.user_id = ?1 AND +p.graded_at IS NULL ORDER BY p.answered_at`,
          )
          .bind(this.userId, ids),
      );
    }
    if (o.reviewIds?.length) {
      at.dupes = stmts.length;
      stmts.push(
        this.db
          .prepare(
            `SELECT r.id FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${t.reviewLog} r ON r.id = j.value
             WHERE r.user_id = ?1`,
          )
          .bind(this.userId, JSON.stringify(o.reviewIds)),
      );
    }
    const finish = (rs: readonly (D1Result | undefined)[]): RatingContext<D> => {
      const rows = <T>(i: number) => (i < 0 ? [] : ((rs[i]?.results ?? []) as T[]));
      const cards = rows<CoreCardRow<D>>(at.cards);
      const pending: RatingContext<D>["pending"] = new Map();
      for (const p of rows<PendingRow>(at.pending)) if (!pending.has(p.card_id)) pending.set(p.card_id, p);
      return {
        cards,
        byNote: o.siblings ? groupBy(cards, (c) => c.note_id) : null,
        nudged: new Set(rows<{ card_id: string }>(at.nudges).map((r) => r.card_id)),
        staged: at.settings >= 0 && this.isStaged(this.parseSettings(rs[at.settings])),
        pending,
        duplicates: new Set(rows<{ id: string }>(at.dupes).map((r) => r.id)),
      };
    };
    return { stmts, finish };
  }

  private async ratingRead(o: Parameters<StoreCore<D, NI, NU>["ratingReadQuery"]>[0]) {
    const q = this.ratingReadQuery(o);
    return q.finish(q.stmts.length ? await this.db.batch(q.stmts) : []);
  }

  protected async cardsOf(noteId: string) {
    const { results } = await this.db
      .prepare(`SELECT * FROM ${this.t.cards} WHERE note_id = ? AND user_id = ?`)
      .bind(noteId, this.userId)
      .all<CoreCardRow<D>>();
    return results;
  }

  protected async cardsOfNotes(ids: readonly string[]) {
    if (!ids.length) return new Map<string, CoreCardRow<D>[]>();
    const { results } = await this.db
      .prepare(
        `SELECT c.* FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${this.t.cards} c ON c.note_id = j.value
         WHERE c.user_id = ?1 ORDER BY c.suspended, c.due, c.rowid`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<CoreCardRow<D>>();
    return groupBy(results, (c) => c.note_id);
  }

  /**
   * Record reviews. All validation happens before any write, and all writes go
   * in one batch (atomic). Reviews older than a card's last review trigger a
   * replay of its whole history; equal timestamps keep insertion order.
   * reviewed_at without an offset ("2026-11-20 15:04") is read in `tz`.
   */
  async rate(reviews: ReviewInput[], opts: { tz?: string } = {}) {
    if (reviews.length > 100) throw new UserError("At most 100 reviews per call");
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const parsed = reviews.map((r) => {
      const rating = RATINGS[r.rating];
      if (!rating) throw new UserError(`Unknown rating "${r.rating}" (again|hard|good|easy)`);
      return {
        r,
        rating,
        at: this.parseReviewTime(r.reviewed_at, now, tz),
        timeGiven: r.reviewed_at != null && r.reviewed_at !== "",
        reviewId: clientId(r.review_id),
      };
    });

    // One read batch: the cards (with every sibling when an Easy may push them), waiting answers,
    // recent nudges and which review_ids are already logged.
    const ids = [...new Set(parsed.map((p) => p.r.card_id))];
    const reviewIds = parsed.map((p) => p.reviewId).filter((x) => x != null);
    const ctx = await this.ratingRead({
      cardIds: ids,
      siblings: parsed.some((p) => this.mayPush(p.rating, p.r)),
      pending: true,
      reviewIds,
    });
    const byId = new Map(ctx.cards.map((c) => [c.id, c]));
    // A retried review (its review_id is logged, or repeated in this call) is skipped.
    const seen = new Set<string>();
    const isDuplicate = parsed.map(({ reviewId }) => {
      if (reviewId == null) return false;
      const dup = ctx.duplicates.has(reviewId) || seen.has(reviewId);
      seen.add(reviewId);
      return dup;
    });
    const fresh = parsed.filter((_, i) => !isDuplicate[i]);
    const missing = [...new Set(fresh.map((p) => p.r.card_id))].filter((id) => !byId.has(id));
    if (missing.length) throw new UserError(`No card ${missing.join(", ")}`);

    const w = this.writes(now);
    const { final, entries, siblings } = await this.planRatings(
      w,
      fresh.map((p) => ({
        card: byId.get(p.r.card_id)!,
        rating: p.rating,
        at: p.at,
        timeGiven: p.timeGiven,
        source: p.r.source,
        defaultSource: "chat",
        answer: p.r.answer ?? null,
        session_id: p.r.session_id ?? null,
        verified: p.r.verified,
        early: p.r.early,
        feedback: p.r.feedback,
        parts: p.r.parts,
        think_ms: p.r.think_ms,
        answer_ms: p.r.answer_ms,
        asked_via: p.r.asked_via,
        logId: p.reviewId,
      })),
      { tz, context: ctx },
    );
    await this.commit(w);

    let k = 0;
    return parsed.map(({ r, reviewId }, i): RateResult<D> => {
      if (isDuplicate[i]) {
        // Already recorded by an earlier attempt: nothing changed; report the card as it is.
        const card = byId.get(r.card_id);
        return {
          card_id: r.card_id,
          ...(card ? { direction: card.direction } : {}),
          rating: r.rating,
          review_id: reviewId,
          duplicate: true,
          schedule_changed: false,
          ...(card ? { state: STATE_NAMES[card.state], next_due: iso(card.due) } : {}),
        };
      }
      const e = entries[k++]!;
      const pushed = siblings.byLog.get(e.logId);
      const { state, replayed } = final.get(r.card_id)!;
      return {
        card_id: r.card_id,
        direction: byId.get(r.card_id)!.direction,
        rating: r.rating,
        reviewed_at: iso(e.at),
        replayed_history: replayed,
        state: STATE_NAMES[state.state],
        next_due: iso(state.due),
        interval_days: r.early ? null : intervalDays(state, e.at),
        ...(e.graded
          ? { graded_pending_answer: { answer: e.graded.answer, answered_at: iso(e.graded.answered_at) } }
          : {}),
        ...(r.feedback ? { feedback: r.feedback } : {}),
        ...(r.verified === false ? { verified: false } : {}),
        ...(r.early ? { early: true, schedule_changed: false } : {}),
        ...(r.parts && this.schema.reviewParts ? { parts: r.parts } : {}),
        ...(pushed ? { siblings_pushed: pushed } : {}),
        ...(reviewId ? { review_id: reviewId } : {}),
      };
    });
  }

  /** Whether a review may push its siblings (planSiblingPushes): a verified, scheduling Easy. */
  private mayPush(rating: number, r: { early?: boolean; verified?: boolean }) {
    const EASY: number = RATINGS.easy;
    return rating === EASY && !r.early && r.verified !== false;
  }

  /**
   * Shared core of rate and session_end: compute each card's new state and add
   * the review_log inserts and card updates to `w` (nothing is executed here
   * except reads of past history / pending answers).
   * Per card, reviews apply in time order (stable: equal times keep input order);
   * a review older than the card's last review replays its whole history.
   * Cards may be new ones planned in the same batch (last_review null).
   *
   * Grading: a scheduling review of a card with an answer waiting for grading ("grade later"
   * in the UI) grades it. Without reviewed_at/answer/source, the waiting answer's time,
   * text and source are used.
   */
  protected async planRatings(
    w: Writes<NI, NU>,
    input: RatingEntry<D>[],
    /** context: the reads already done by the caller (rate); else one read batch here. */
    opts: { tz?: string; context?: RatingContext<D> } = {},
  ) {
    const ctx =
      opts.context ??
      (await this.ratingRead({
        cardIds: [...new Set(input.map((e) => e.card.id))],
        noteIds: [...new Set(input.map((e) => e.card.note_id))],
        siblings: input.some((e) => this.mayPush(e.rating, e)),
        pending: true,
      }));
    const pending = ctx.pending;
    const entries = input.map((e) => {
      const p = !e.early ? pending.get(e.card.id) : undefined;
      return {
        ...e,
        at: p && !e.timeGiven ? p.answered_at : e.at,
        answer: e.answer ?? (p ? p.answer : null),
        source: e.source ?? (p?.source as ReviewSource | undefined) ?? e.defaultSource,
        graded: undefined as undefined | { id: string; answer: string | null; answered_at: number },
        logId: e.logId ?? this.id(),
      };
    });
    // The latest scheduling review of each card grades its waiting answer.
    for (const [cardId, p] of pending) {
      const last = entries
        .filter((e) => e.card.id === cardId && !e.early)
        .sort((x, y) => x.at - y.at)
        .at(-1);
      if (!last) continue;
      last.graded = { id: p.id, answer: p.answer, answered_at: p.answered_at };
      w.graded.push([p.id, last.logId]);
    }

    const perCard = new Map<string, typeof entries>();
    for (const e of entries) perCard.set(e.card.id, [...(perCard.get(e.card.id) ?? []), e]);
    for (const list of perCard.values()) list.sort((x, y) => x.at - y.at);
    const scheduling = (list: typeof entries) => list.filter((p) => !p.early);

    const needReplay = [...perCard]
      .filter(([, list]) => {
        const sched = scheduling(list);
        const last = list[0]!.card.last_review;
        return sched.length > 0 && last != null && sched[0]!.at < last;
      })
      .map(([id]) => id);
    const history = await this.replayData(needReplay);

    const final = new Map<string, { state: SchedState; replayed: boolean }>();
    for (const [id, list] of perCard) {
      const card = list[0]!.card;
      const sched = scheduling(list);
      const replayed = needReplay.includes(id);
      let state: SchedState;
      if (replayed) {
        const initial = parseJson<SchedState | null>(card.initial_state ?? null, null);
        state = replay(
          card.created_at,
          [...history.reviews(id), ...sched.map((p) => ({ rating: p.rating, reviewed_at: p.at }))],
          initial,
          history.nudges(id),
        );
      } else {
        state = card;
        for (const p of sched) state = applyReview(state, p.rating, p.at);
      }
      final.set(id, { state, replayed });
      for (const p of list) {
        w.logs.push({
          id: p.logId,
          card_id: id,
          rating: p.rating,
          reviewed_at: p.at,
          source: p.source,
          answer: p.answer,
          session_id: p.session_id,
          verified: p.verified === false ? 0 : 1,
          affects_schedule: p.early ? 0 : 1,
          feedback: clean(p.feedback),
          think_ms: validMs(p.think_ms),
          answer_ms: validMs(p.answer_ms),
          asked_via: validVia(p.asked_via),
          ...(this.schema.reviewParts && p.parts && Object.keys(p.parts).length
            ? { parts: JSON.stringify(p.parts) }
            : {}),
        });
      }
      if (sched.length) w.states.push({ id, ...pickState(state) });
    }
    const siblings = await this.planSiblingPushes(w, entries, final, {
      exclude: new Set(entries.map((e) => e.card.id)),
      tz: this.tz(opts.tz),
      context: ctx,
    });
    return { final, entries, siblings };
  }

  /**
   * Easy pushes siblings forward: for each card whose latest scheduling review in this batch is a
   * verified Easy, the note's other cards move forward like a "later" nudge at the review's time
   * with weight SIBLING_PUSH_WEIGHT: a NEW sibling gets that share of what an Easy would give it
   * (it becomes a review card, see newSiblingState); a started sibling whose stability is below
   * that share of the Easy card's new stability gets the usual later (share of a Good). Skipped:
   * suspended cards, cards in `exclude` (rated in the same batch), cards reviewed (or nudged) on
   * or after the start of the Easy review's local day, cards the teacher nudged later/sooner in the last 24 h,
   * and early / verified: false Easy reviews. Each push is a card_nudges row (action later,
   * reason "sibling rated easy (<direction>)", review_id = the Easy review) and, like any nudge, an
   * event that replays apply in its place. Cards created in the same batch (session_end) count as siblings.
   */
  private async planSiblingPushes(
    w: Writes<NI, NU>,
    entries: readonly {
      card: CoreCardRow<D>;
      rating: number;
      at: number;
      early?: boolean;
      verified?: boolean;
      logId: string;
    }[],
    final: ReadonlyMap<string, { state: SchedState }>,
    opts: {
      exclude: ReadonlySet<string>;
      tz: string;
      context?: Pick<RatingContext<D>, "byNote" | "nudged" | "staged">;
    },
  ) {
    const out = { pushed: 0, byLog: new Map<string, number>(), cards: new Set<string>() };
    const latest = new Map<string, (typeof entries)[number]>();
    for (const e of entries.filter((x) => !x.early).sort((a, b) => a.at - b.at)) latest.set(e.card.id, e);
    const EASY: number = RATINGS.easy;
    const easy = [...latest.values()].filter((e) => e.rating === EASY && e.verified !== false);
    if (!easy.length) return out;
    const now = this.clock();
    const noteIds = [...new Set(easy.map((e) => e.card.note_id))];
    // The caller's read batch has the siblings and recent nudges; else read them in one batch.
    const ctx = opts.context?.byNote
      ? opts.context
      : await this.ratingRead({ cardIds: [], noteIds, siblings: true, pending: false });
    const byNote = new Map<string, CoreCardRow<D>[]>();
    for (const id of noteIds) {
      const cards = ctx.byNote!.get(id);
      if (cards) byNote.set(id, [...cards]);
    }
    const known = new Set([...byNote.values()].flat().map((c) => c.id));
    for (const [id, noteId, direction] of w.cards) {
      if (known.has(id) || !noteIds.includes(noteId)) continue;
      const planned = {
        ...emptyState(now),
        id,
        note_id: noteId,
        direction: direction as D,
        suspended: 0,
        created_at: now,
      };
      byNote.set(noteId, [...(byNote.get(noteId) ?? []), planned]);
    }
    // The teacher's own later/sooner of the last 24 h wins (earlier sibling pushes don't block).
    const nudged = ctx.nudged;
    // Staged directions: an Easy doesn't start a card that is still waiting for its turn.
    const stages = (ctx.staged && this.schema.stages) || {};
    const waiting = (c: CoreCardRow<D>, sibs: readonly CoreCardRow<D>[]) => {
      const s = c.state === 0 ? stages[c.direction] : undefined;
      if (!s) return false;
      const days = parseJson<Partial<typeof STAGE_DAYS>>(c.stage_days ?? null, {})[s.wait] ?? STAGE_DAYS[s.wait];
      return sibs.some((x) => x.direction === s.from && !x.suspended && (x.state === 0 || x.stability < days));
    };
    for (const e of easy) {
      const [dayStart] = localDayBounds(e.at, opts.tz);
      const implied = SIBLING_PUSH_WEIGHT * (final.get(e.card.id)?.state.stability ?? 0);
      const sibs = [...(byNote.get(e.card.note_id) ?? [])].sort((a, b) => a.direction.localeCompare(b.direction));
      let n = 0;
      for (const c of sibs) {
        if (c.id === e.card.id || opts.exclude.has(c.id) || c.suspended || out.cards.has(c.id) || nudged.has(c.id))
          continue;
        if (c.last_review != null && c.last_review >= dayStart) continue;
        if (waiting(c, sibs)) continue;
        const before = pickState(c);
        if (c.state !== 0 && c.stability >= implied) continue;
        const event: NudgeEvent = { type: "later", at: e.at, weight: SIBLING_PUSH_WEIGHT };
        const after = applyNudge(before, event);
        w.states.push({ id: c.id, ...after });
        this.logNudge(w, now, {
          card_id: c.id,
          action: "later",
          weight: SIBLING_PUSH_WEIGHT,
          reason: `${SIBLING_PUSH_REASON} (${e.card.direction})`,
          before: nudgeView(before, 0),
          after: nudgeView(after, 0),
          review_id: e.logId,
          event,
        });
        out.cards.add(c.id);
        n++;
      }
      if (n) {
        out.byLog.set(e.logId, n);
        out.pushed += n;
      }
    }
    return out;
  }

  /**
   * Look-alike groups (see GROUP_PREFIX): for each note that joins a group in this batch (a group:<name>
   * tag it didn't have), the other notes' cards parked for that group (latest nudge: suspend with reason
   * "group:<name>", optionally followed by a space and more text) are unsuspended, logged as an
   * unsuspend nudge with reason "group:<name> joined" (session_start lists them as unparked_cards).
   */
  private async unparkGroups(w: Writes<NI, NU>) {
    const joins = w.tags.filter(([, tag]) => tag.startsWith(GROUP_PREFIX));
    if (!joins.length) return;
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `WITH j AS (
           SELECT DISTINCT json_extract(value, '$[0]') AS note_id, json_extract(value, '$[1]') AS tag FROM json_each(?1)
         ), joined AS (
           SELECT * FROM j WHERE NOT EXISTS (SELECT 1 FROM ${t.noteTags} g WHERE g.note_id = j.note_id AND g.tag = j.tag)
         ), parked AS (
           SELECT c.*, (SELECT g.reason FROM card_nudges g
                        WHERE g.user_id = ?2 AND g.language = ?3 AND g.card_id = c.id AND g.action = 'suspend'
                          AND g.created_at >= COALESCE((SELECT MAX(u.created_at) FROM card_nudges u
                            WHERE u.user_id = ?2 AND u.language = ?3 AND u.card_id = c.id AND u.action = 'unsuspend'), 0)
                        ORDER BY g.created_at DESC LIMIT 1) AS reason
           FROM ${t.cards} c WHERE c.user_id = ?2 AND c.suspended = 1
             AND c.id IN (SELECT card_id FROM card_nudges WHERE user_id = ?2 AND language = ?3 AND action = 'suspend'
                            AND substr(reason, 1, ${GROUP_PREFIX.length}) = ?4)
         )
         SELECT DISTINCT p.id AS card_id, p.due, p.stability, p.state, x.tag
         FROM parked p JOIN joined x ON (p.reason = x.tag OR substr(p.reason, 1, length(x.tag) + 1) = x.tag || ' ')
           AND p.note_id <> x.note_id`,
      )
      .bind(JSON.stringify(joins), this.userId, this.schema.language, GROUP_PREFIX)
      .all<{ card_id: string; due: number; stability: number; state: number; tag: string }>();
    const now = this.clock();
    const done = new Set<string>();
    for (const r of results) {
      if (done.has(r.card_id)) continue;
      done.add(r.card_id);
      const s = r as unknown as SchedState;
      w.cardFlags.push([r.card_id, 0]);
      this.logNudge(w, now, {
        card_id: r.card_id,
        action: "unsuspend",
        weight: null,
        reason: `${r.tag} joined`,
        before: nudgeView(s, 1),
        after: nudgeView(s, 0),
      });
    }
  }

  /** Reviews and nudges to replay for some cards (no ids: no query). */
  private async replayData(cardIds: readonly string[]) {
    type Review = { id: string; card_id: string; rating: number; reviewed_at: number };
    type Nudge = { id: string; card_id: string; event: string };
    let reviews = new Map<string, Review[]>();
    let nudges = new Map<string, Nudge[]>();
    if (cardIds.length) {
      const ids = JSON.stringify(cardIds);
      const [log, events] = await this.db.batch([
        this.db
          .prepare(
            `SELECT r.id, r.card_id, r.rating, r.reviewed_at
             FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${this.t.reviewLog} r ON r.card_id = j.value
             WHERE +r.user_id = ?1 AND r.affects_schedule = 1 ORDER BY r.reviewed_at, r.rowid`,
          )
          .bind(this.userId, ids),
        this.db
          .prepare(
            `SELECT id, card_id, event FROM card_nudges WHERE user_id = ?1 AND language = ?3 AND event IS NOT NULL
               AND card_id IN (SELECT value FROM json_each(?2)) ORDER BY created_at, rowid`,
          )
          .bind(this.userId, ids, this.schema.language),
      ]);
      reviews = groupBy(log!.results as Review[], (x) => x.card_id);
      nudges = groupBy(events!.results as Nudge[], (x) => x.card_id);
    }
    return {
      reviews: (id: string) => reviews.get(id) ?? [],
      nudges: (id: string, skip?: ReadonlySet<string>) =>
        (nudges.get(id) ?? []).filter((x) => !skip?.has(x.id)).map((x) => JSON.parse(x.event) as NudgeEvent),
    };
  }

  /** Add one card_nudges row to the batch (event: what a replay applies; review_id: sibling pushes only). */
  private logNudge(
    w: Writes<NI, NU>,
    now: number,
    n: {
      card_id: string;
      action: string;
      weight: number | null;
      reason: string | null;
      before: unknown;
      after: unknown;
      review_id?: string;
      event?: NudgeEvent | null;
    },
  ) {
    w.post.push(
      this.db
        .prepare(
          `INSERT INTO card_nudges (id, user_id, language, card_id, action, weight, reason, before, after, created_at, review_id, event)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          this.id(),
          this.userId,
          this.schema.language,
          n.card_id,
          n.action,
          n.weight,
          n.reason,
          JSON.stringify(n.before),
          JSON.stringify(n.after),
          now,
          n.review_id ?? null,
          n.event ? JSON.stringify(n.event) : null,
        ),
    );
  }

  /** Review history and answers waiting for grading of one note's cards (note_history). */
  protected async reviewHistory(noteId: string) {
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `SELECT r.id AS review_id, c.direction, r.rating, r.reviewed_at, r.source, r.answer, r.feedback, r.verified, r.affects_schedule, r.superseded_by${this.schema.reviewParts ? ", r.parts" : ""} FROM ${t.reviewLog} r
         JOIN ${t.cards} c ON c.id = r.card_id WHERE c.note_id = ? AND r.user_id = ? ORDER BY r.reviewed_at, r.rowid`,
      )
      .bind(noteId, this.userId)
      .all<{
        review_id: string;
        direction: D;
        rating: number;
        reviewed_at: number;
        source: string;
        answer: string | null;
        feedback: string | null;
        verified: number;
        affects_schedule: number;
        superseded_by: string | null;
        parts?: string | null;
      }>();
    const { results: waiting } = await this.db
      .prepare(
        `SELECT p.card_id, c.direction, p.answer, p.answered_at FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id
         WHERE c.note_id = ? AND p.user_id = ? AND p.graded_at IS NULL ORDER BY p.answered_at`,
      )
      .bind(noteId, this.userId)
      .all<{ card_id: string; direction: D; answer: string | null; answered_at: number }>();
    const { results: nudges } = await this.db
      .prepare(
        `SELECT c.direction, g.action, g.weight, g.reason, g.after, g.created_at, g.review_id FROM card_nudges g
         JOIN ${t.cards} c ON c.id = g.card_id
         WHERE c.note_id = ? AND g.user_id = ? AND g.language = ? ORDER BY g.created_at`,
      )
      .bind(noteId, this.userId, this.schema.language)
      .all<{
        direction: D;
        action: string;
        weight: number | null;
        reason: string | null;
        after: string | null;
        created_at: number;
        review_id: string | null;
      }>();
    return {
      ...(waiting.length
        ? { waiting_for_grading: waiting.map((x) => ({ ...x, answered_at: iso(x.answered_at) })) }
        : {}),
      ...(nudges.length
        ? {
            nudges: nudges.map(({ after, created_at, weight, reason, review_id, ...n }) => ({
              ...n,
              ...(weight != null ? { weight } : {}),
              ...(reason ? { reason } : {}),
              // Sibling push (or its undo): the Easy review behind it.
              ...(review_id ? { review_id } : {}),
              at: iso(created_at),
              after: parseJson(after, null),
            })),
          }
        : {}),
      history: results.map(({ verified, affects_schedule, feedback, parts, superseded_by, ...r }) => ({
        ...r,
        ...(feedback ? { feedback } : {}),
        ...(parts ? { parts: parseJson(parts, null) } : {}),
        rating: RATING_NAMES[r.rating],
        reviewed_at: iso(r.reviewed_at),
        verified: !!verified,
        // Superseded = regraded (regrade_reviews); early = volunteered, never scheduled.
        early: !affects_schedule && !superseded_by,
        ...(superseded_by ? { superseded_by } : {}),
      })),
    };
  }

  /** Per-note card summaries with the latest rating (lookup), keyed by note id. */
  protected async cardSummaries(noteIds: readonly string[]) {
    const cards = new Map<string, Record<string, unknown>[]>();
    if (!noteIds.length) return cards;
    const { results: rows } = await this.db
      .prepare(
        `SELECT c.note_id, c.direction, c.state, c.due, c.lapses, c.reps, c.suspended, c.last_review,
           (SELECT r.rating FROM ${this.t.reviewLog} r WHERE r.card_id = c.id ORDER BY r.reviewed_at DESC, r.rowid DESC LIMIT 1) AS last_rating
         FROM ${this.t.cards} c WHERE c.user_id = ? AND c.note_id IN (SELECT value FROM json_each(?))
         ORDER BY c.note_id, c.direction`,
      )
      .bind(this.userId, JSON.stringify(noteIds))
      .all<{
        note_id: string;
        direction: D;
        state: number;
        due: number;
        lapses: number;
        reps: number;
        suspended: number;
        last_review: number | null;
        last_rating: number | null;
      }>();
    for (const c of rows) {
      const list = cards.get(c.note_id) ?? [];
      list.push({
        direction: c.direction,
        state: STATE_NAMES[c.state],
        suspended: !!c.suspended,
        last_rating: c.last_rating == null ? null : RATING_NAMES[c.last_rating],
        last_review: iso(c.last_review),
        next_due: iso(c.due),
        reps: c.reps,
        lapses: c.lapses,
      });
      cards.set(c.note_id, list);
    }
    return cards;
  }

  // ---------- grade later ----------

  /**
   * Store answers to grade later (UI "Grade later"): the schedule isn't changed and the card is
   * not asked again until a review grades it. A second answer for a card that is still waiting
   * replaces the first.
   */
  async gradeLater(
    items: {
      card_id: string;
      answer?: string | null;
      answered_at?: string | number;
      /** Client-generated UUID (retries): the pending answer's id; an id already stored is a duplicate. */
      review_id?: string | null;
      asked_via?: string | null;
    }[],
    opts: { tz?: string; source?: ReviewSource } = {},
  ) {
    if (!items.length) throw new UserError("Nothing to store");
    if (items.length > 50) throw new UserError("At most 50 answers per call");
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const t = this.t;
    const ids = [...new Set(items.map((i) => i.card_id))];
    const rows = items.map((i) => {
      const given = clientId(i.review_id);
      return {
        id: given ?? this.id(),
        given: given != null,
        card_id: i.card_id,
        answer: clean(i.answer)?.slice(0, FIELD_MAX) ?? null,
        answered_at: this.parseReviewTime(i.answered_at, now, tz),
        asked_via: validVia(i.asked_via),
      };
    });
    // A repeated id within the call: only its first answer is stored.
    const firstOf = new Map<string, number>();
    rows.forEach((r, i) => firstOf.has(r.id) || firstOf.set(r.id, i));
    const json = JSON.stringify(rows.filter((r, i) => firstOf.get(r.id) === i));
    // ONE batch: the checks read the state before the writes, and the writes only happen when
    // every card is the user's (else nothing changes and the call fails). Answers whose id is
    // already stored (a retry) are neither deleted nor inserted again.
    const allCards = `(SELECT COUNT(*) FROM (SELECT DISTINCT value FROM json_each(?3)) j CROSS JOIN ${t.cards} c ON c.id = j.value WHERE c.user_id = ?2) = ?4`;
    const fresh = `SELECT value FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM ${t.pendingAnswers} x WHERE x.id = json_extract(value, '$.id'))`;
    const [found, dupes] = await this.db.batch([
      this.db
        .prepare(
          `SELECT c.id FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${t.cards} c ON c.id = j.value WHERE c.user_id = ?1`,
        )
        .bind(this.userId, JSON.stringify(ids)),
      this.db
        .prepare(
          `SELECT p.id, p.answer, p.answered_at FROM (SELECT DISTINCT json_extract(value, '$.id') AS id FROM json_each(?2)) j
           CROSS JOIN ${t.pendingAnswers} p ON p.id = j.id WHERE p.user_id = ?1`,
        )
        .bind(this.userId, json),
      this.db
        .prepare(
          `DELETE FROM ${t.pendingAnswers} WHERE user_id = ?2 AND graded_at IS NULL
             AND card_id IN (SELECT json_extract(value, '$.card_id') FROM (${fresh}))
             AND id NOT IN (SELECT json_extract(value, '$.id') FROM json_each(?1)) AND ${allCards}`,
        )
        .bind(json, this.userId, JSON.stringify(ids), ids.length),
      this.db
        .prepare(
          `INSERT INTO ${t.pendingAnswers} (id, user_id, card_id, answer, answered_at, asked_via, source, created_at)
           SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.card_id'), json_extract(value, '$.answer'),
                  json_extract(value, '$.answered_at'), json_extract(value, '$.asked_via'), ?5, ?6
           FROM (${fresh}) WHERE ${allCards}`,
        )
        .bind(json, this.userId, JSON.stringify(ids), ids.length, opts.source ?? "ui", now),
    ]);
    const have = new Set(((found?.results ?? []) as { id: string }[]).map((r) => r.id));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) throw new UserError(`No card ${missing.join(", ")}`);
    const stored = new Map(
      ((dupes?.results ?? []) as { id: string; answer: string | null; answered_at: number }[]).map((d) => [d.id, d]),
    );
    return {
      stored: rows.map((r, i) => {
        const dup = stored.get(r.id) ?? (firstOf.get(r.id) !== i ? rows[firstOf.get(r.id)!] : undefined);
        if (r.given && dup)
          return {
            card_id: r.card_id,
            answer: dup.answer,
            answered_at: iso(dup.answered_at),
            review_id: r.id,
            duplicate: true,
          };
        return {
          card_id: r.card_id,
          answer: r.answer,
          answered_at: iso(r.answered_at),
          ...(r.given ? { review_id: r.id } : {}),
        };
      }),
    };
  }

  async markFeedbackSeen(reviewIds: string[]) {
    if (!Array.isArray(reviewIds) || reviewIds.length > 200)
      throw new UserError("review_ids must be a list of at most 200");
    await this.db
      .prepare(
        `UPDATE ${this.t.reviewLog} SET feedback_seen_at = ? WHERE user_id = ? AND feedback_seen_at IS NULL AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.clock(), this.userId, JSON.stringify(reviewIds))
      .run();
    return { ok: true };
  }

  /**
   * Set existing cards' schedules from another tool (migration). The given state becomes the
   * card's starting point; reviews logged here after its last_review are applied on top.
   */
  async setSchedule(
    items: { card_id: string; schedule: ScheduleArg; discard_existing_reviews?: boolean }[],
    opts: { tz?: string } = {},
  ) {
    if (!items.length || items.length > 500) throw new UserError("Give 1 to 500 cards");
    const tz = this.tz(opts.tz);
    const parsed = items.map((it, i) => ({
      card_id: it.card_id,
      discard: !!it.discard_existing_reviews,
      state: this.parseSchedule(it.schedule, tz, `cards[${i}].schedule`),
    }));
    const ids = [...new Set(parsed.map((p) => p.card_id))];
    if (ids.length !== parsed.length) throw new UserError("A card is listed twice");
    const cards = await this.cardsByIds(ids);
    const missing = ids.filter((id) => !cards.some((c) => c.id === id));
    if (missing.length) throw new UserError(`No card ${missing.join(", ")}`);
    const { results: log } = await this.db
      .prepare(
        `SELECT card_id, rating, reviewed_at FROM ${this.t.reviewLog}
         WHERE user_id = ? AND affects_schedule = 1 AND card_id IN (SELECT value FROM json_each(?)) ORDER BY reviewed_at, rowid`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<{ card_id: string; rating: number; reviewed_at: number }>();
    const w = this.writes();
    const out = parsed.map((p) => {
      const card = cards.find((c) => c.id === p.card_id)!;
      // discard_existing_reviews: earlier reviews here were placeholders (e.g. a "good" logged by an
      // import); they stay in history but no longer affect the schedule.
      const hist = p.discard ? [] : log.filter((l) => l.card_id === p.card_id);
      if (p.discard) {
        w.post.push(
          this.db
            .prepare(`UPDATE ${this.t.reviewLog} SET affects_schedule = 0 WHERE user_id = ? AND card_id = ?`)
            .bind(this.userId, p.card_id),
        );
      }
      const state = replay(card.created_at, hist, p.state);
      w.imported.push({ id: p.card_id, ...p.state });
      w.states.push({ id: p.card_id, ...pickState(state) });
      // The new starting point replaces earlier nudges.
      w.post.push(
        this.db
          .prepare(`UPDATE card_nudges SET event = NULL WHERE user_id = ? AND language = ? AND card_id = ?`)
          .bind(this.userId, this.schema.language, p.card_id),
      );
      return {
        card_id: p.card_id,
        direction: card.direction,
        state: STATE_NAMES[state.state],
        next_due: iso(state.due),
        stability_days: Math.round(state.stability * 10) / 10,
        reviews_applied_after_import: hist.filter((h) => h.reviewed_at > (p.state.last_review ?? -Infinity)).length,
      };
    });
    await this.commit(w);
    return out;
  }

  /**
   * Teacher nudges: change cards' schedules without a review (see NudgeInput). Each nudge is
   * logged in card_nudges (shared table, with the language) as an event, so a later backdated
   * review is replayed with it and doesn't undo it. later/sooner: at most once per card per day.
   */
  async nudgeCards(items: NudgeInput[], opts: { tz?: string } = {}) {
    if (!items.length) throw new UserError("Give 1 to 200 cards");
    const now = this.clock();
    const w = this.writes(now);
    const out = await this.planNudges(w, items, now, this.tz(opts.tz));
    await this.commit(w);
    return out;
  }

  /**
   * Content-addressed nudges (no card_id): find each one's note. Language stores override
   * this; invalid fields (unknown direction, nothing to match on) throw a UserError.
   */
  protected matchNudgeNotes(items: readonly NudgeInput[]): Promise<NudgeNoteMatch[]> {
    return Promise.resolve(items.map(() => ({ status: "unmatched", reason: "give card_id" })));
  }

  /** Echo of a nudge's identifying fields for its problem entry. */
  private nudgeEcho(it: NudgeInput) {
    const { weight: _w, due: _d, reason: _r, ...rest } = it;
    return Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null && v !== ""));
  }

  /**
   * Resolve nudges to cards: card_id as given, content forms through matchNudgeNotes (one card
   * for a direction, else all of the note's active cards). Unknown, ambiguous or repeated
   * entries become problems.
   */
  private async nudgeTargets(items: readonly NudgeInput[]) {
    const problems: EntryProblem[] = [];
    const problem = (index: number, status: string, reason: string, candidates?: unknown[]) => {
      problems.push({
        index,
        status,
        reason,
        input: this.nudgeEcho(items[index]!),
        ...(candidates?.length ? { candidates } : {}),
      });
    };
    const content = items.map((it, i) => ({ it, i })).filter((x) => !x.it.card_id);
    const matches = content.length ? await this.matchNudgeNotes(content.map((x) => x.it)) : [];
    const noteOf = new Map<number, { note_id: string; fuzzy?: boolean; deck_mismatch?: boolean }>();
    content.forEach(({ i }, k) => {
      const m = matches[k]!;
      if ("note_id" in m) noteOf.set(i, m);
      else problem(i, m.status, m.reason, m.candidates);
    });
    const ids = items.map((i) => i.card_id).filter((x): x is string => !!x);
    const [byId, byNote] = await Promise.all([
      this.cardsByIds([...new Set(ids)]).then((cs) => new Map(cs.map((c) => [c.id, c]))),
      this.cardsOfNotes([...new Set([...noteOf.values()].map((m) => m.note_id))]),
    ]);
    const targets: { index: number; item: NudgeInput; card: CoreCardRow<D>; flags: NudgeFlags }[] = [];
    const taken = new Set<string>();
    items.forEach((it, index) => {
      let cards: CoreCardRow<D>[];
      const flags: NudgeFlags = {};
      if (it.card_id) {
        const c = byId.get(it.card_id);
        if (!c) return problem(index, "unmatched", `no card ${it.card_id}`);
        cards = [c];
      } else {
        const m = noteOf.get(index);
        if (!m) return;
        const all = [...(byNote.get(m.note_id) ?? [])].sort((a, b) => a.direction.localeCompare(b.direction));
        if (it.direction) {
          cards = all.filter((c) => c.direction === it.direction);
          if (!cards.length) return problem(index, "not_applicable", `this note has no ${it.direction} card`);
        } else {
          cards = it.action === "unsuspend" ? all : all.filter((c) => !c.suspended);
          if (!cards.length) return problem(index, "not_applicable", "this note has no active card");
        }
        flags.note_id = m.note_id;
        if (m.fuzzy) flags.fuzzy = true;
        if (m.deck_mismatch) flags.deck_mismatch = true;
      }
      for (const card of cards) {
        if (taken.has(card.id)) {
          problem(index, "duplicate", `card ${card.id} (${card.direction}) is already nudged in this call`);
          continue;
        }
        taken.add(card.id);
        targets.push({ index, item: it, card, flags });
      }
    });
    return { targets, problems };
  }

  /**
   * nudge_cards without the commit (session_end adds nudges to its own batch).
   * `skip`: cards rated in the same batch (their review wins; the nudge is reported as skipped).
   * Returns the planned nudges (one per card) and the entries that matched no card.
   */
  protected async planNudges(
    w: Writes<NI, NU>,
    items: NudgeInput[],
    now: number,
    tz: string,
    skip: ReadonlySet<string> = new Set(),
    pushed: ReadonlySet<string> = new Set(),
  ) {
    if (items.length > 200) throw new UserError("At most 200 nudges per call");
    const actions = ["later", "sooner", "due", "reset", "suspend", "unsuspend"];
    items.forEach((it, i) => {
      if (!actions.includes(it.action))
        throw new UserError(`nudges[${i}]: unknown action "${String(it.action)}" (${actions.join("|")})`);
    });
    const { targets, problems } = items.length
      ? await this.nudgeTargets(items)
      : { targets: [], problems: [] as EntryProblem[] };
    const ids = targets.map((t) => t.card.id);
    const { results: recent } = await this.db
      .prepare(
        `SELECT DISTINCT card_id FROM card_nudges WHERE user_id = ? AND language = ? AND action IN ('later', 'sooner')
           AND created_at > ? AND card_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, this.schema.language, now - DAY, JSON.stringify(ids))
      .all<{ card_id: string }>();
    const nudgedToday = new Set(recent.map((r) => r.card_id));
    const view = nudgeView;
    const nudges = targets.map(({ index, item: it, card, flags }) => {
      const before = pickState(card);
      const base = { index, card_id: card.id, direction: card.direction, action: it.action, ...flags };
      const skipped = (why: string) => ({ ...base, skipped: why });
      if (skip.has(card.id)) return skipped("rated in this session_end: the review counts, not the nudge");
      if (pushed.has(card.id)) return skipped("moved forward by a sibling's Easy review in this session_end");
      let event: NudgeEvent | null = null;
      let suspended = card.suspended;
      let weight: number | null = null;
      switch (it.action) {
        case "later": {
          if (card.state === 0) return skipped("new card: nothing to push back (rate it, or use set_schedule)");
          if (nudgedToday.has(card.id)) return skipped("already nudged later/sooner in the last 24 h");
          weight = Math.min(1, Math.max(0, it.weight ?? 0.5));
          event = { type: "later", at: now, weight };
          break;
        }
        case "sooner":
          if (nudgedToday.has(card.id)) return skipped("already nudged later/sooner in the last 24 h");
          event = { type: "sooner", at: now };
          break;
        case "due": {
          const at =
            it.due == null || it.due === "" ? NaN : typeof it.due === "number" ? it.due : parseTime(it.due, tz);
          if (Number.isNaN(at))
            throw new UserError(`nudges[${index}]: bad due ${String(it.due)} (ISO 8601 or "YYYY-MM-DD HH:mm")`);
          event = { type: "due", at: now, due: at };
          break;
        }
        case "reset":
          // Back to new; history is kept but earlier reviews no longer count.
          event = { type: "reset", at: now };
          break;
        case "suspend":
        case "unsuspend":
          suspended = it.action === "suspend" ? 1 : 0;
          w.cardFlags.push([card.id, suspended]);
          break;
        default:
          throw new UserError(`Unknown action "${String(it.action)}" (later|sooner|due|reset|suspend|unsuspend)`);
      }
      const after = event ? applyNudge(before, event) : null;
      if (after) w.states.push({ id: card.id, ...after });
      const res = { before: view(before, card.suspended), after: view(after ?? before, suspended) };
      this.logNudge(w, now, {
        card_id: card.id,
        action: it.action,
        weight,
        reason: clean(it.reason),
        before: res.before,
        after: res.after,
        event,
      });
      return { ...base, ...res, ...(weight != null ? { weight } : {}) };
    });
    return { nudges, problems };
  }

  /**
   * Correct earlier reviews (e.g. a right answer the UI rated "again"). The old review stays in
   * the history with affects_schedule = 0 and superseded_by; a new review with the corrected
   * rating takes its place (same time, answer, source, session) and the card's schedule is
   * replayed. `reason` becomes the new review's feedback (shown to the learner) unless omitted.
   */
  async regradeReviews(
    items: { review_id: string; rating: RatingName; reason?: string | null }[],
    opts: { tz?: string } = {},
  ) {
    const tz = this.tz(opts.tz);
    if (!items.length || items.length > 100) throw new UserError("Give 1 to 100 reviews");
    const t = this.t;
    const ids = items.map((i) => i.review_id);
    if (new Set(ids).size !== ids.length) throw new UserError("A review is listed twice");
    const { results: olds } = await this.db
      .prepare(
        `SELECT id, card_id, rating, reviewed_at, source, answer, session_id, verified, affects_schedule, feedback, superseded_by, asked_via
         FROM ${t.reviewLog} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<{
        id: string;
        card_id: string;
        rating: number;
        reviewed_at: number;
        source: string;
        answer: string | null;
        session_id: string | null;
        verified: number;
        affects_schedule: number;
        feedback: string | null;
        superseded_by: string | null;
        asked_via: string | null;
      }>();
    const byId = new Map(olds.map((o) => [o.id, o]));
    for (const it of items) {
      const o = byId.get(it.review_id);
      if (!o) throw new UserError(`No review ${it.review_id} (review ids are in note_history)`);
      if (o.superseded_by) throw new UserError(`Review ${o.id} was already regraded (by ${o.superseded_by})`);
      if (!o.affects_schedule) throw new UserError(`Review ${o.id} doesn't count for the schedule (early answer)`);
      if (!RATINGS[it.rating]) throw new UserError(`Unknown rating "${String(it.rating)}" (again|hard|good|easy)`);
    }
    // A review regraded away from easy takes its sibling pushes with it: those cards are replayed too.
    const EASY: number = RATINGS.easy;
    const away = items.filter((it) => byId.get(it.review_id)!.rating === EASY && it.rating !== "easy");
    const { results: undone } = away.length
      ? await this.db
          .prepare(
            `SELECT id, card_id, review_id FROM card_nudges WHERE user_id = ? AND language = ? AND event IS NOT NULL
               AND review_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(this.userId, this.schema.language, JSON.stringify(away.map((it) => it.review_id)))
          .all<{ id: string; card_id: string; review_id: string }>()
      : { results: [] };
    const skip = new Set(undone.map((u) => u.id));
    const cardIds = [...new Set([...olds, ...undone].map((o) => o.card_id))];
    const [cards, history] = await Promise.all([this.cardsByIds(cardIds), this.replayData(cardIds)]);
    const w = this.writes();
    const replaced = new Map<string, number>(); // old review id → new rating
    const out = items.map((it) => {
      const o = byId.get(it.review_id)!;
      const newId = this.id();
      replaced.set(o.id, RATINGS[it.rating]);
      w.logs.push({
        id: newId,
        card_id: o.card_id,
        rating: RATINGS[it.rating],
        reviewed_at: o.reviewed_at,
        source: o.source,
        answer: o.answer,
        session_id: o.session_id,
        verified: o.verified,
        affects_schedule: 1,
        feedback: clean(it.reason) ?? o.feedback,
        asked_via: o.asked_via,
      });
      w.post.push(
        this.db
          .prepare(`UPDATE ${t.reviewLog} SET affects_schedule = 0, superseded_by = ? WHERE id = ? AND user_id = ?`)
          .bind(newId, o.id, this.userId),
      );
      return { review_id: newId, replaces: o.id, card_id: o.card_id, rating: it.rating, was: RATING_NAMES[o.rating] };
    });
    const after = new Map<string, { state: SchedState }>();
    for (const card of cards) {
      const hist = history
        .reviews(card.id)
        .map((l) => ({ rating: replaced.get(l.id) ?? l.rating, reviewed_at: l.reviewed_at }));
      const initial = parseJson<SchedState | null>(card.initial_state ?? null, null);
      const state = replay(card.created_at, hist, initial, history.nudges(card.id, skip));
      after.set(card.id, { state });
      w.states.push({ id: card.id, ...pickState(state) });
    }
    // Sibling pushes follow the Easy: a review regraded TO easy pushes now (as of its own time);
    // one regraded AWAY from easy undoes its pushes.
    const cardById = new Map(cards.map((c) => [c.id, c]));
    const toEasy = out.filter((r) => r.rating === "easy" && r.was !== "easy");
    const pushes = await this.planSiblingPushes(
      w,
      toEasy.map((r) => {
        const o = byId.get(r.replaces)!;
        return {
          card: cardById.get(r.card_id)!,
          rating: RATINGS.easy,
          at: o.reviewed_at,
          verified: o.verified !== 0,
          logId: r.review_id,
        };
      }),
      after,
      { exclude: new Set(cardIds), tz },
    );
    const restored = new Map<string, number>();
    const newId = new Map(out.map((r) => [r.replaces, r.review_id]));
    if (undone.length)
      w.post.push(
        this.db
          .prepare(`UPDATE card_nudges SET event = NULL WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
          .bind(this.userId, JSON.stringify([...skip])),
      );
    for (const u of undone) {
      const card = cardById.get(u.card_id);
      if (!card) continue;
      this.logNudge(w, this.clock(), {
        card_id: card.id,
        action: "undo",
        weight: null,
        reason: "sibling push undone: the Easy review was regraded",
        before: nudgeView(card, card.suspended),
        after: nudgeView(after.get(card.id)!.state, card.suspended),
        review_id: newId.get(u.review_id)!,
      });
      restored.set(u.review_id, (restored.get(u.review_id) ?? 0) + 1);
    }
    await this.commit(w);
    return out.map((r) => {
      const s = after.get(r.card_id)!.state;
      const p = pushes.byLog.get(r.review_id);
      const u = restored.get(r.replaces);
      return {
        ...r,
        state: STATE_NAMES[s.state],
        next_due: iso(s.due),
        lapses: s.lapses,
        ...(p ? { siblings_pushed: p } : {}),
        ...(u ? { siblings_restored: u } : {}),
      };
    });
  }

  // ---------- due cards ----------

  /**
   * Due (or, practice ahead, all active) cards with their note's columns, split into askable
   * rows and rows held back by the sibling gap. A card is held back if a sibling was reviewed
   * within the gap *and after this card's own last review*: siblings rated together with it
   * (same prompt) don't block its short-term relearning steps.
   * Order: overdue reviews (most overdue first), then new cards in the deck's new_order (default:
   * by the card's due date, which for a new card is its creation time, so oldest first; 'oldest' /
   * 'newest' by note creation; 'random' a fixed shuffle by note id), then (practice ahead only)
   * not-yet-due cards by due date.
   */
  protected dueRowsQuery<F extends object = Record<string, string | null>>(
    opts: DueQuery<D>,
    now: number,
    /** Counts only: card and note ids, state and due, no note text. */
    slim = false,
  ) {
    const t = this.t;
    const gap = opts.sibling_gap_hours != null ? opts.sibling_gap_hours * HOUR : DEFAULT_SIBLING_GAP;
    const ahead = !!opts.include_not_due;
    // Cards with an answer waiting for grading are neither asked nor counted.
    const where = ["c.user_id = ?"];
    const vals: unknown[] = [this.userId];
    if (opts.cards) {
      where.push(
        "(c.id IN (SELECT value FROM json_each(?)) OR (c.suspended = 0 AND c.note_id IN (SELECT value FROM json_each(?))))",
      );
      vals.push(JSON.stringify(opts.cards), JSON.stringify(opts.cards));
    } else where.push("c.suspended = 0", this.notPending);
    if (!ahead) {
      where.push("c.due <= ?");
      vals.push(now);
    }
    if (opts.deck) {
      where.push("d.name = ?");
      vals.push(opts.deck);
    }
    if (opts.decks) {
      where.push("d.name IN (SELECT value FROM json_each(?))");
      vals.push(JSON.stringify(opts.decks));
    }
    if (opts.tag) {
      where.push(`EXISTS (SELECT 1 FROM ${t.noteTags} t WHERE t.note_id = n.id AND t.tag = ?)`);
      vals.push(opts.tag);
    }
    if (opts.directions?.length) {
      where.push(`c.direction IN (SELECT value FROM json_each(?))`);
      vals.push(JSON.stringify(opts.directions));
    }
    if (opts.include_new === false) where.push("c.state != 0");
    // Practice ahead shows everything, locked directions included.
    const staged = !!this.schema.stages && !ahead;
    if (staged) where.push(`NOT ${this.staged.locked}`);
    const faces = this.schema.notes.faceColumns.map((f) => `n.${f}`).join(", ");
    const noteCols = slim ? "" : `, n.type, ${faces}, n.notes, n.trap, n.extra, d.name AS deck_name`;
    const stmts = [
      this.db
        .prepare(
          `SELECT c.id AS card_id, c.direction, c.state, c.due, c.note_id, NULL AS held_since,
                CASE WHEN c.state != 0 THEN 1 ELSE EXISTS (SELECT 1 FROM ${t.cards} s2 WHERE s2.note_id = c.note_id AND s2.state != 0) END AS note_started
                ${noteCols}${staged ? `, ${this.staged.gated} AS gated` : ""}, c.last_review AS held_after
         FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id
         WHERE ${where.join(" AND ")}
         ORDER BY (c.state != 0 AND c.due > ?), (c.state = 0),
           CASE WHEN c.state = 0 AND d.new_order = 'random' THEN n.id END,
           CASE WHEN c.state != 0 OR d.new_order IS NULL THEN c.due WHEN d.new_order = 'newest' THEN -n.created_at ELSE n.created_at END,
           c.due, n.created_at, c.direction
         LIMIT 2000`,
        )
        .bind(...vals, now),
    ];
    // held_since: latest sibling review within the gap that holds a card back (computed, not
    // filtered, so held-back cards can be reported and the counts reconcile). The gap's reviews
    // are few, so they are read once (review_log_user_time) instead of per due card.
    if (!ahead)
      stmts.push(
        this.db
          .prepare(
            `SELECT s.note_id, r.card_id, r.reviewed_at FROM ${t.reviewLog} r JOIN ${t.cards} s ON s.id = r.card_id
             WHERE r.user_id = ? AND r.reviewed_at > ?`,
          )
          .bind(this.userId, Math.floor(now - gap)),
      );
    if (staged) stmts.push(this.unlocksStartedQuery(now));
    const finish = (rs: readonly (D1Result | undefined)[]) => {
      const rows = (rs[0]?.results ?? []) as (DueRow<D> & F & { held_after?: number | null })[];
      const recent = groupBy(
        (rs[1]?.results ?? []) as { note_id: string; card_id: string; reviewed_at: number }[],
        (x) => x.note_id,
      );
      for (const row of rows) {
        // Siblings rated after this card's own last review (same prompt: not after it).
        const after = row.held_after ?? -1;
        let held: number | null = null;
        for (const x of recent.get(row.note_id) ?? [])
          if (x.card_id !== row.card_id && x.reviewed_at > after && (held == null || x.reviewed_at > held))
            held = x.reviewed_at;
        row.held_since = held;
        delete row.held_after;
      }
      // Staged directions: only so many notes a day get their next direction.
      const opened = new Set(((staged ? rs[2]?.results : null) ?? []).map((x) => (x as { note_id: string }).note_id));
      const allowed = (x: { gated?: number; note_id: string }) => {
        if (!x.gated || opened.has(x.note_id)) return true;
        return opened.size < UNLOCKS_PER_DAY && !!opened.add(x.note_id);
      };
      return {
        gap,
        ahead,
        results: rows.filter((x) => x.held_since == null && allowed(x)),
        held: rows.filter((x) => x.held_since != null),
      };
    };
    return { stmts, finish };
  }

  /** dueRowsQuery run on its own. */
  protected async dueRows<F extends object = Record<string, string | null>>(opts: DueQuery<D>, now: number) {
    const q = this.dueRowsQuery<F>(opts, now);
    return q.finish(await this.db.batch(q.stmts));
  }

  /**
   * Everything get_due reads before picking, in ONE batch: user settings, today's new-note budget
   * (unless precomputed), the due rows, unknown deck names and, with inbox_counts (web UI), the
   * pending-answer count (same scope as pendingGrading) and the unseen feedback count.
   */
  protected async loadDue<F extends object = Record<string, string | null>>(
    opts: DueQuery<D> & { tz?: string; new_today?: NewToday; inbox_counts?: boolean },
    now: number,
  ) {
    const nt = opts.new_today ? null : this.newTodayQuery(now, this.tz(opts.tz));
    const dq = this.dueRowsQuery<F>(opts, now);
    const decks = opts.decks?.length ? opts.decks : null;
    const pend = opts.inbox_counts ? this.pendingScope(opts.deck) : null;
    const stmts = [this.settingsStatement(), ...(nt?.stmts ?? []), ...dq.stmts];
    if (decks)
      stmts.push(
        this.db
          .prepare(`SELECT name FROM ${this.t.decks} WHERE user_id = ? AND name IN (SELECT value FROM json_each(?))`)
          .bind(this.userId, JSON.stringify(decks)),
      );
    if (pend)
      stmts.push(
        this.db.prepare(`SELECT COUNT(*) AS n ${pend.sql}`).bind(...pend.vals),
        this.unseenFeedbackStatement(),
      );
    const rs = await this.db.batch(stmts);
    let i = 0;
    const settings = this.parseSettings(rs[i++]);
    const budget = opts.new_today ?? nt!.finish(rs.slice(i, (i += nt!.stmts.length)), settings);
    const due = dq.finish(rs.slice(i, (i += dq.stmts.length)));
    const known = decks ? ((rs[i++]?.results ?? []) as { name: string }[]) : [];
    const unknownDecks = decks ? decks.filter((d) => !known.some((k) => k.name === d)) : [];
    const count = (r: D1Result | undefined) => (r?.results[0] as { n?: number } | undefined)?.n ?? 0;
    const inbox = pend ? { pending: count(rs[i]), unseen: count(rs[i + 1]) } : null;
    return { settings, budget, due, unknownDecks, inbox };
  }

  /**
   * Due reviews askable now and new cards available within today's budget (the numbers get_due
   * reports as due_review_cards / new_cards_available), as statements for a caller's batch (the
   * home page batches every language) and the post-processor of their results.
   */
  dueSummaryQuery(now = this.clock()) {
    const nt = this.newTodayQuery(now, this.tz());
    const dq = this.dueRowsQuery({}, now, true);
    return {
      stmts: [this.settingsStatement(), ...nt.stmts, ...dq.stmts],
      finish: (rs: readonly (D1Result | undefined)[]) => {
        const budget = nt.finish(rs.slice(1, 1 + nt.stmts.length), this.parseSettings(rs[0]));
        const due = dq.finish(rs.slice(1 + nt.stmts.length));
        const picked = this.pickDueNotes(due.results, { limit: 1 }, budget, now);
        return {
          due_reviews: due.results.filter((r) => r.state !== 0 && r.due <= now).length,
          new_cards: picked.newCardsAvailable,
        };
      },
    };
  }

  /** FROM/WHERE (with values) of the answers waiting for grading, optionally in one deck. */
  protected pendingScope(deck?: string) {
    const t = this.t;
    const where = ["p.user_id = ?", "p.graded_at IS NULL"];
    const vals: unknown[] = [this.userId];
    if (deck) {
      where.push("d.name = ?");
      vals.push(deck);
    }
    const sql = `FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id
                 WHERE ${where.join(" AND ")}`;
    return { sql, vals };
  }

  /** Count of reviews with teacher feedback the learner hasn't seen (`n`). */
  protected unseenFeedbackStatement() {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${this.t.reviewLog} WHERE user_id = ? AND feedback IS NOT NULL AND feedback_seen_at IS NULL`,
      )
      .bind(this.userId);
  }

  /** Teacher feedback from the latest scheduling review of each card (shown after the answer). */
  protected async latestFeedback(cardIds: readonly string[]) {
    const q = this.latestFeedbackQuery(cardIds);
    return q.stmt ? q.finish(await q.stmt.all()) : [];
  }

  /** latestFeedback as a statement for a caller's batch (null when there are no cards). */
  protected latestFeedbackQuery(cardIds: readonly string[]) {
    const t = this.t;
    // Driven by the ids (review_log_card), not by the user's whole log.
    const stmt = cardIds.length
      ? this.db
          .prepare(
            `SELECT r.card_id, c.direction, r.feedback, r.rating, r.answer, r.reviewed_at
             FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${t.reviewLog} r ON r.card_id = j.value
             JOIN ${t.cards} c ON c.id = r.card_id
             WHERE +r.user_id = ?1 AND r.feedback IS NOT NULL
               AND r.reviewed_at = (SELECT MAX(x.reviewed_at) FROM ${t.reviewLog} x WHERE x.card_id = r.card_id AND x.affects_schedule = 1)
             ORDER BY r.reviewed_at, r.rowid`,
          )
          .bind(this.userId, JSON.stringify(cardIds))
      : null;
    return { stmt, finish: (r: D1Result | undefined) => this.mapFeedback(r) };
  }

  private mapFeedback(r: D1Result | undefined) {
    const results = (r?.results ?? []) as {
      card_id: string;
      direction: D;
      feedback: string;
      rating: number;
      answer: string | null;
      reviewed_at: number;
    }[];
    return results.map((f) => ({
      card_id: f.card_id,
      direction: f.direction,
      feedback: f.feedback,
      rating: RATING_NAMES[f.rating]!,
      answer: f.answer,
      reviewed_at: iso(f.reviewed_at),
    }));
  }

  /**
   * The count block of get_due. Counts use the same filters; new cards are "available", not "due".
   * due_review_cards (askable now) + held_back.due_review_cards = all due reviews (session_start's due_reviews).
   */
  protected dueCounts(
    due: { gap: number; ahead: boolean; results: DueRow<D>[]; held: DueRow<D>[] },
    now: number,
    /** From pickDueNotes (the budget applied); default: every askable new card. */
    newCardsAvailable = due.results.filter((r) => r.state === 0).length,
  ) {
    const { results, held, gap, ahead } = due;
    return {
      due_review_cards: results.filter((r) => r.state !== 0 && r.due <= now).length,
      held_back: {
        due_review_cards: held.filter((r) => r.state !== 0).length,
        new_cards: held.filter((r) => r.state === 0).length,
        // Only held-back due reviews are listed; held-back new cards are just counted (new_cards).
        cards: held
          .filter((r) => r.state !== 0)
          .slice(0, 100)
          .map((r) => ({
            card_id: r.card_id,
            note_id: r.note_id,
            direction: r.direction,
            ...this.schema.notes.summaryFaces(r as unknown as { type: string } & Record<string, unknown>),
            until: iso(r.held_since! + gap),
          })),
      },
      ...(ahead ? { not_due_cards: results.filter((r) => r.state !== 0 && r.due > now).length } : {}),
      // New cards askable today: those of the notes still within today's budget, plus new cards of
      // notes already started (a sibling direction was reviewed; they don't use the budget).
      new_cards_available: newCardsAvailable,
    };
  }

  // ---------- daily new-note budget ----------

  /** The user_settings JSON object (shared by every language). */
  protected async userSettings(): Promise<Record<string, unknown>> {
    return this.parseSettings(await this.settingsStatement().all());
  }

  /** The statement behind userSettings, to run inside a batch (parse with parseSettings). */
  protected settingsStatement() {
    return this.db.prepare(`SELECT settings FROM user_settings WHERE user_id = ?`).bind(this.userId);
  }

  protected parseSettings(r: D1Result | undefined): Record<string, unknown> {
    const row = r?.results[0] as { settings?: string } | undefined;
    return parseJson<Record<string, unknown>>(row?.settings ?? null, {});
  }

  /** Merge `patch` into the user_settings JSON (RFC 7396: nested objects merge, null removes). */
  protected async patchUserSettings(patch: Record<string, unknown>) {
    await this.db
      .prepare(
        `INSERT INTO user_settings (user_id, settings, updated_at) VALUES (?1, json_patch('{}', ?2), ?3)
         ON CONFLICT(user_id) DO UPDATE SET settings = json_patch(settings, ?2), updated_at = ?3`,
      )
      .bind(this.userId, JSON.stringify(patch), this.clock())
      .run();
  }

  /** Topics: the teacher's short descriptions, and from which known share (both ways) a topic counts as done. */
  private topicSettings(all: Record<string, unknown>) {
    const mine = ((all.topics as Record<string, unknown> | undefined)?.[this.schema.language] ?? {}) as {
      done_pct?: number;
      descriptions?: Record<string, string>;
    };
    return { done_pct: mine.done_pct ?? TOPIC_DONE_PCT, descriptions: mine.descriptions ?? {} };
  }

  async updateTopicSettings(patch: { topic_done_pct?: number; topic_descriptions?: Record<string, string | null> }) {
    const descriptions = Object.fromEntries(
      Object.entries(patch.topic_descriptions ?? {}).map(([k, v]) => [
        k.startsWith(TOPIC_PREFIX) ? k.slice(TOPIC_PREFIX.length) : k,
        clean(v),
      ]),
    );
    await this.patchUserSettings({
      topics: {
        [this.schema.language]: { ...(patch.topic_done_pct ? { done_pct: patch.topic_done_pct } : {}), descriptions },
      },
    });
    const now = this.topicSettings(await this.userSettings());
    return { topic_done_pct: now.done_pct, topic_descriptions: now.descriptions };
  }

  /** This language's daily new-note budget settings (defaults: 8 per day, floor 3). */
  async getNewCardSettings(all?: Record<string, unknown>): Promise<NewCardSettings> {
    return this.newCardSettingsFrom(all ?? (await this.userSettings()));
  }

  /** getNewCardSettings from an already loaded user_settings object. */
  protected newCardSettingsFrom(s: Record<string, unknown>): NewCardSettings {
    const mine = ((s.new_cards as Record<string, unknown> | undefined)?.[this.schema.language] ?? {}) as Partial<
      Record<keyof NewCardSettings, unknown>
    >;
    const num = (v: unknown, d: number) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : d);
    return {
      new_per_day: num(mine.new_per_day, DEFAULT_NEW_CARDS.new_per_day),
      new_min: num(mine.new_min, DEFAULT_NEW_CARDS.new_min),
    };
  }

  /** Change new_per_day / new_min for this language; 0 <= new_min <= new_per_day <= 200, whole numbers. */
  async updateNewCardSettings(patch: Partial<NewCardSettings>) {
    const next = { ...(await this.getNewCardSettings()) };
    for (const k of ["new_per_day", "new_min"] as const) {
      if (patch[k] === undefined) continue;
      const v = Number(patch[k]);
      if (!Number.isInteger(v) || v < 0 || v > 200) throw new UserError(`${k} must be a whole number from 0 to 200`);
      next[k] = v;
    }
    if (next.new_min > next.new_per_day)
      throw new UserError(`new_min (${next.new_min}) must not exceed new_per_day (${next.new_per_day})`);
    await this.patchUserSettings({ new_cards: { [this.schema.language]: next } });
    return next;
  }

  /**
   * Today's new-note budget in `tz` (see NewToday):
   * - introduced = notes whose FIRST scheduling review (review_log row with affects_schedule = 1,
   *   or a regraded one; any source: ui, lesson, chat, self) falls on today's local date. Early
   *   answers, nudges, seen marks and bulk imports don't write such rows, so they don't count;
   *   a word added in a lesson and quizzed does, and so does an answer still waiting for grading.
   * - backlog: due reviews now (all decks, held-back siblings included) above BACKLOG_FACTOR x the
   *   typical daily load (scheduling reviews per studied local day over the previous 14 days, at
   *   least MIN_DAILY_LOAD; DEFAULT_DAILY_LOAD without history) → budget = new_min (at least 1
   *   unless new_per_day is 0) instead of new_per_day.
   * - "Learn more" in the app (moreNewToday) adds to the budget until the end of that day.
   */
  protected async newToday(now: number, tz: string): Promise<NewToday> {
    const q = this.newTodayQuery(now, tz);
    const [settings, ...rs] = await this.db.batch([this.settingsStatement(), ...q.stmts]);
    return q.finish(rs, this.parseSettings(settings));
  }

  /**
   * newToday as statements for a caller's batch, plus the post-processor that takes their results
   * (in order) and the user_settings object (settingsStatement, run in the same batch).
   */
  protected newTodayQuery(now: number, tz: string) {
    const t = this.t;
    const [start, end] = localDayBounds(now, tz);
    const sched = (a: string) => `(${a}.affects_schedule = 1 OR ${a}.superseded_by IS NOT NULL)`;
    // Day number of a time, counted from local midnights (the offset of today's midnight; DST shifts ignored).
    const offset = (DAY - (start % DAY)) % DAY;
    const stmts = [
      this.db
        .prepare(
          `SELECT COUNT(DISTINCT x.note_id) AS n FROM (
             SELECT c.note_id FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
             WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.reviewed_at < ?3 AND ${sched("r")}
             UNION ALL
             SELECT c.note_id FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id
             WHERE p.user_id = ?1 AND p.graded_at IS NULL AND p.answered_at >= ?2 AND p.answered_at < ?3) x
           WHERE NOT EXISTS (SELECT 1 FROM ${t.cards} c2 JOIN ${t.reviewLog} r2 ON r2.card_id = c2.id
                             WHERE c2.note_id = x.note_id AND r2.reviewed_at < ?2 AND ${sched("r2")})`,
        )
        .bind(this.userId, start, end),
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${t.cards} c
           WHERE c.user_id = ? AND c.suspended = 0 AND c.state != 0 AND c.due <= ? AND ${this.notPending}`,
        )
        .bind(this.userId, now),
      this.db
        .prepare(
          `SELECT COUNT(*) AS n, COUNT(DISTINCT CAST((r.reviewed_at + ?4) / ${DAY} AS INTEGER)) AS days FROM ${t.reviewLog} r
           WHERE r.user_id = ?1 AND r.affects_schedule = 1 AND r.reviewed_at >= ?2 AND r.reviewed_at < ?3`,
        )
        .bind(this.userId, start - LOAD_WINDOW_DAYS * DAY, start, offset),
    ];
    const finish = (rs: readonly (D1Result | undefined)[], settings: Record<string, unknown>): NewToday => {
      const cfg = this.newCardSettingsFrom(settings);
      const [intro, dueNow, load] = rs;
      const first = (x: D1Result | undefined) => x?.results[0] as { n: number; days?: number } | undefined;
      const introduced = first(intro)?.n ?? 0;
      const reviews = first(load)?.n ?? 0;
      const days = first(load)?.days ?? 0;
      const typical = days ? Math.max(MIN_DAILY_LOAD, reviews / days) : DEFAULT_DAILY_LOAD;
      const floor = cfg.new_per_day ? Math.min(cfg.new_per_day, Math.max(1, cfg.new_min)) : 0;
      const reduced = floor < cfg.new_per_day && (first(dueNow)?.n ?? 0) > BACKLOG_FACTOR * typical;
      const more = this.moreNew(settings);
      const budget = (reduced ? floor : cfg.new_per_day) + (more.until > now ? more.count : 0);
      const remaining = Math.max(0, budget - introduced);
      return {
        introduced,
        budget,
        remaining,
        ...(reduced ? { reduced_by_backlog: true as const } : {}),
        reserve: Math.min(remaining, cfg.new_min),
      };
    };
    return { stmts, finish };
  }

  /** user_settings more_new.<language>: new notes added to the budget, until a time. */
  private moreNew(settings: Record<string, unknown>) {
    const all = settings.more_new as Record<string, { count: number; until: number }> | undefined;
    return all?.[this.schema.language] ?? { count: 0, until: 0 };
  }

  /** The app's "Learn N more": at least `count` new notes can still be started today, whatever the limit. */
  async moreNewToday(count: number, tz?: string) {
    if (!Number.isInteger(count) || count < 1 || count > 50) throw new UserError("count must be from 1 to 50");
    const now = this.clock();
    const zone = this.tz(tz);
    const settings = await this.userSettings();
    const today = await this.newToday(now, zone);
    const had = this.moreNew(settings);
    const missing = Math.max(0, today.introduced + count - today.budget);
    await this.patchUserSettings({
      more_new: {
        [this.schema.language]: {
          count: (had.until > now ? had.count : 0) + missing,
          until: localDayBounds(now, zone)[1],
        },
      },
    });
    return this.newTodayView(await this.newToday(now, zone));
  }

  /** new_today as reported by get_due / session_start (without the internal reserve). */
  protected newTodayView(n: NewToday) {
    const { reserve: _, ...view } = n;
    return view;
  }

  /**
   * Pick the notes of one get_due batch from dueRows results (see dueRows for the order).
   * New notes (no started card) are limited to today's remaining budget (newToday), further capped
   * by new_limit; none with include_new false. Notes of every other kind (reviews, and new cards of
   * notes already started) keep their order. When they would fill `limit`, up to `reserve` slots
   * still go to new notes, and the new notes are spread evenly among the reviews, so a lesson that
   * stops early still meets some. Returns the picked notes in ask order and the new cards
   * available today (dueCounts' new_cards_available).
   */
  protected pickDueNotes<R extends DueRow<D>>(
    results: readonly R[],
    opts: { limit: number; new_limit?: number; include_new?: boolean; no_budget?: boolean },
    budget: NewToday,
    now: number,
  ) {
    const groups = [...groupBy(results, (r) => r.note_id)].map(([noteId, rows]) => ({
      noteId,
      rows,
      isNew: rows.every((r) => r.state === 0),
      budgetNew: rows.every((r) => r.state === 0 && !r.note_started),
      // Practice ahead: reviews not due yet stay after everything due (and new).
      ahead: rows.every((r) => r.state !== 0 && r.due > now),
    }));
    const today = opts.include_new === false ? 0 : opts.no_budget ? Infinity : budget.remaining;
    const allNew = groups.filter((g) => g.budgetNew);
    const news = allNew.slice(0, today);
    const others = groups.filter((g) => !g.budgetNew && !g.ahead);
    const ahead = groups.filter((g) => g.ahead);
    const newCardsAvailable =
      news.reduce((a, g) => a + g.rows.length, 0) +
      others.reduce((a, g) => a + g.rows.filter((r) => r.state === 0).length, 0);
    const limit = Math.max(0, opts.limit);
    const allowed = news.slice(0, Math.min(news.length, opts.new_limit ?? Infinity));
    // The reserve takes at most half the batch, so a small batch still starts with reviews.
    const reserve = Math.min(budget.reserve, allowed.length, Math.floor(limit / 2));
    const nNew = Math.min(allowed.length, Math.max(reserve, limit - others.length));
    const nRev = Math.min(others.length, limit - nNew);
    const picked: typeof groups = [];
    let r = 0;
    for (let i = 0; i < nNew; i++) {
      // New note i goes after ceil((i + 1) * nRev / (nNew + 1)) reviews: evenly spread, a review first.
      const upTo = Math.ceil(((i + 1) * nRev) / (nNew + 1));
      while (r < upTo) picked.push(others[r++]!);
      picked.push(allowed[i]!);
    }
    while (r < nRev) picked.push(others[r++]!);
    picked.push(...ahead.slice(0, limit - picked.length));
    return {
      notes: picked,
      newCardsAvailable,
      notesAvailable: news.length + others.length,
      newWaiting: allNew.length - news.length,
    };
  }

  // ---------- study sessions ----------

  /**
   * session_start bookkeeping: auto-close sessions open for more than 12 h (at their last
   * logged review, else their start), list open and recently closed sessions, resolve
   * `since` (given, else the last session end, else 7 days) and insert the new session.
   */
  protected async openSession(
    opts: { since?: string | number; tz: string; kind?: string | null; decks: string[] | null; changes_days?: number },
    now: number,
  ) {
    const t = this.t;
    const lang = this.sessLang();
    const langS = this.sessLang(`${t.studySessions}.`);
    await this.db
      .prepare(
        `UPDATE ${t.studySessions} SET closed_by = 'auto',
           ended_at = MAX(started_at, COALESCE((SELECT MAX(r.reviewed_at) FROM ${t.reviewLog} r WHERE r.session_id = ${t.studySessions}.id AND r.user_id = ${t.studySessions}.user_id), started_at))
         WHERE user_id = ? AND ended_at IS NULL AND started_at < ?${langS.sql}`,
      )
      .bind(this.userId, now - OPEN_SESSION_MAX, ...langS.vals)
      .run();
    const { results: openRows } = await this.db
      .prepare(
        `SELECT id, kind, started_at FROM ${t.studySessions} WHERE user_id = ? AND ended_at IS NULL${lang.sql} ORDER BY started_at`,
      )
      .bind(this.userId, ...lang.vals)
      .all<{ id: string; kind: string | null; started_at: number }>();
    const openSessions = openRows.map((o) => ({
      session_id: o.id,
      started_at: iso(o.started_at),
      age_hours: Math.round(((now - o.started_at) / HOUR) * 10) / 10,
      kind: o.kind,
    }));
    // The START of the last closed session that saved something, so that lesson's own reviews are
    // included in `since` (voice reviews are timed inside the session, before its end). An empty
    // session (opened and closed to look around) doesn't move it.
    const langL = this.sessLang("s.");
    const last = await this.db
      .prepare(
        `SELECT s.started_at AS t FROM ${t.studySessions} s WHERE s.user_id = ? AND s.ended_at IS NOT NULL${langL.sql}
           AND NOT ${this.emptySessionSql("s")}
         ORDER BY s.ended_at DESC, s.started_at ASC LIMIT 1`,
      )
      .bind(this.userId, ...langL.vals)
      .first<{ t: number | null }>();
    // What changed for the teacher since then (nothing for a first lesson: it is all new).
    const changesFrom = opts.changes_days ? now - opts.changes_days * DAY : last?.t;
    const changes = changesFrom != null ? changesSince(this.schema.language, changesFrom, now) : [];
    let since: number;
    let sinceSource: string;
    if (opts.since != null && opts.since !== "") {
      since = parseTime(opts.since, opts.tz);
      if (Number.isNaN(since)) throw new UserError(`Bad since: ${opts.since}`);
      sinceSource = "given";
    } else {
      since = last?.t ?? now - 7 * DAY;
      sinceSource = last?.t != null ? "last_session_start" : "default_7_days";
    }

    const sessionId = this.id();
    await this.db
      .prepare(
        `INSERT INTO ${t.studySessions} (id, user_id, kind, decks, since, started_at, language) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sessionId,
        this.userId,
        opts.kind ?? null,
        opts.decks ? JSON.stringify(opts.decks) : null,
        since,
        now,
        this.schema.sessionLanguage,
      )
      .run();
    // The last 3 lessons, plus any other closed in the last 24 h (up to 10); empty sessions are only counted.
    const recent = await this.recentLessons(10, (l, i) => i < 3 || Date.parse(l.ended_at!) >= now - 24 * HOUR);
    const stale = await this.staleRows({ days: STALE_DAYS, decks: opts.decks ?? undefined, limit: 5 }, now);
    const topics = await this.topicSummary(opts.decks ?? undefined);
    const teaching = await this.teaching.brief();
    const unlocked = await this.unlockedToday(now);
    // Sentence cards retired since (extra.retire_after_good): the teacher writes replacements.
    const { results: retired } = await this.db
      .prepare(
        `SELECT n.id AS note_id, n.front, n.back, c.id AS card_id, c.direction, MAX(g.created_at) AS retired_at
         FROM card_nudges g JOIN ${t.cards} c ON c.id = g.card_id JOIN ${t.notes} n ON n.id = c.note_id
         WHERE g.user_id = ? AND g.language = ? AND g.reason = 'retired' AND g.created_at >= ? AND c.suspended = 1
         GROUP BY c.id ORDER BY retired_at`,
      )
      .bind(this.userId, this.schema.language, since)
      .all<{ note_id: string; front: string; back: string; card_id: string; direction: string; retired_at: number }>();
    // Cards parked for a look-alike group and unsuspended since (see unparkGroups).
    const { results: unparked } = await this.db
      .prepare(
        `SELECT n.id AS note_id, n.type, ${this.summarySql}, c.id AS card_id, c.direction,
           substr(g.reason, 1, length(g.reason) - 7) AS "group", MAX(g.created_at) AS at
         FROM card_nudges g JOIN ${t.cards} c ON c.id = g.card_id JOIN ${t.notes} n ON n.id = c.note_id
         WHERE g.user_id = ? AND g.language = ? AND g.action = 'unsuspend' AND g.reason LIKE '${GROUP_PREFIX}% joined'
           AND g.created_at >= ? AND c.suspended = 0
         GROUP BY c.id ORDER BY at`,
      )
      .bind(this.userId, this.schema.language, since)
      .all<Record<string, unknown> & { type: string; at: number }>();
    // "Grade later" answers waiting for longer than PENDING_OLD_DAYS.
    const old = await this.db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(answered_at) AS oldest FROM ${t.pendingAnswers}
         WHERE user_id = ? AND graded_at IS NULL AND answered_at < ?`,
      )
      .bind(this.userId, now - PENDING_OLD_DAYS * DAY)
      .first<{ n: number; oldest: number | null }>();
    return {
      sessionId,
      since,
      sinceSource,
      openSessions,
      recentLessons: recent.lessons,
      patterns: await this.errorPatterns(since, now),
      extras: {
        ...(changes.length
          ? {
              changes: {
                note:
                  "New in this connector since the last lesson (shown until a lesson is saved): update any notes you keep about how to use it. " +
                  "If a tool or field named here is missing, ask the user to reconnect the connector.",
                list: changes,
              },
            }
          : {}),
        ...(recent.empty_sessions_skipped ? { empty_sessions_skipped: recent.empty_sessions_skipped } : {}),
        // The words not seen in a lesson for the longest (see staleWords), first 5.
        ...(stale.total ? { stale_words: { days: STALE_DAYS, total: stale.total, words: stale.words } } : {}),
        // Per topic tag: words known by ear / in production, the weakest ones.
        ...(topics.length ? { topics } : {}),
        // The teacher's own state: the plan for this lesson, the queue of items, the red thread.
        ...(teaching ? { teaching } : {}),
        ...(old?.n
          ? {
              pending_grading_old: {
                note: `"Grade later" answers waiting more than ${PENDING_OLD_DAYS} days: grade them first (get_pending_grading).`,
                answers: old.n,
                oldest_answered_at: iso(old.oldest),
              },
            }
          : {}),
        ...(unlocked.length
          ? {
              unlocked_today: {
                note:
                  "Staged directions: these words are known well enough for their next direction; bring them into the lesson. " +
                  "To open another word's direction early, review it or nudge its card (sooner).",
                words: unlocked,
              },
            }
          : {}),
        ...(unparked.length
          ? {
              unparked_cards: {
                note: "Suspended until a look-alike joined their group (nudge suspend, reason group:<name>); back in review now: contrast them with the new note.",
                cards: unparked.map((r) => {
                  const [faces, rest] = this.splitSummary(r);
                  return {
                    ...faces,
                    direction: rest.direction,
                    group: rest.group,
                    card_id: rest.card_id,
                    note_id: rest.note_id,
                  };
                }),
              },
            }
          : {}),
        ...(retired.length
          ? {
              retired_cards: {
                note: "Suspended after their retire_after_good streak: write a replacement sentence for each.",
                cards: retired.map((r) => ({ ...r, retired_at: iso(r.retired_at) })),
              },
            }
          : {}),
      },
    };
  }

  // ---------- teaching state (src/db/teaching.ts) ----------

  /** The teacher's items, results and plans for this language. */
  protected get teaching() {
    return new Teaching(this.db, this.userId, this.schema.sessionLanguage);
  }

  /**
   * session_end's teaching fields: validated (throws), then the statements to add to the session's
   * batch and the report for the result; null when there are none.
   */
  protected async planTeaching(
    input: TeachingInput,
    sessionId: string,
    now: number,
    tz: string,
    created: readonly Record<string, unknown>[] = [],
  ) {
    const refs = await this.resolveNoteRefs(input.items ?? [], created);
    const res = await this.teaching.plan({ ...input, items: refs.items }, sessionId, now, (v) =>
      this.parseReviewTime(v, now, tz),
    );
    if (!res || !refs.problems.length) return res;
    const problems = [...((res.report as { problems?: unknown[] }).problems ?? []), ...refs.problems];
    return { ...res, report: { ...res.report, problems } };
  }

  /**
   * Items' note_refs (content references, as in reviews and nudges) → ref_note_ids, through the
   * language's matchNudgeNotes; a reference nothing matches may name a note created in the same
   * session_end (`created`, its face fields). Unmatched or ambiguous references are reported, not linked.
   */
  private async resolveNoteRefs(items: readonly TeachItemInput[], created: readonly Record<string, unknown>[] = []) {
    const refs = items.flatMap((it, i) => (it.note_refs ?? []).map((ref, k) => ({ i, k, ref })));
    if (refs.length > 500) throw new UserError("At most 500 note_refs per call");
    const problems: {
      index: number;
      field: string;
      item_id: string;
      reason: string;
      ref: unknown;
      candidates?: unknown[];
    }[] = [];
    if (!refs.length) return { items: [...items], problems };
    const matches = await this.matchNudgeNotes(refs.map((r) => ({ ...r.ref, action: "later" as const })));
    const ids = new Map<number, string[]>();
    refs.forEach((r, j) => {
      const m = matches[j]!;
      const fresh = "note_id" in m || m.status !== "unmatched" ? null : matchCreated(r.ref, created);
      if ("note_id" in m || fresh) ids.set(r.i, [...(ids.get(r.i) ?? []), "note_id" in m ? m.note_id : fresh!]);
      else
        problems.push({
          index: r.i,
          field: `items[${r.i}].note_refs[${r.k}]`,
          item_id: items[r.i]!.id,
          reason: m.reason,
          ref: r.ref,
          ...(m.candidates?.length ? { candidates: m.candidates } : {}),
        });
    });
    return { items: items.map((it, i) => (ids.has(i) ? { ...it, ref_note_ids: ids.get(i) } : it)), problems };
  }

  /**
   * teaching_items export: compact markdown views that can replace the teacher's project documents.
   * handoff: the plan, the queue and the red thread. settled: solid items and well-known words (every
   * active card stable for STABLE_DAYS). vocabulary: word notes by topic tag, each with what is known
   * (ear / say: that direction stable for TOPIC_KNOWN_DAYS) or "new" (met in fewer than 2 lessons).
   */
  async teachingExport(view: "handoff" | "settled" | "vocabulary", tzIn?: string) {
    const tz = this.tz(tzIn);
    const day = (ms: number) => formatLocal(ms, tz).slice(0, 10);
    const title = { handoff: "Handoff", settled: "Settled", vocabulary: "Vocabulary" }[view];
    const head = [`# ${title} (${this.schema.language}, ${formatLocal(this.clock(), tz)})`, ""];
    if (view !== "vocabulary") {
      const lines = await this.teaching.exportMd(view, day);
      if (view === "handoff") return [...head, ...lines].join("\n");
      const words = await this.exportWords();
      const known = words.filter((w) => w.min_days != null && w.min_days >= STABLE_DAYS);
      return [
        ...head,
        ...lines,
        "",
        `## Well-known words (${known.length}; every card stable ${STABLE_DAYS}+ days)`,
        ...known.map((w) => `- ${w.label}`),
      ].join("\n");
    }
    const words = await this.exportWords();
    const topics = new Map((await this.topicSummary()).map((t) => [t.topic, t]));
    const byTopic = new Map<string, typeof words>();
    for (const w of words) byTopic.set(w.topic ?? "", [...(byTopic.get(w.topic ?? "") ?? []), w]);
    const order = [...byTopic.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    const lines = [
      ...head,
      `${words.length} words; ear / say: understood / produced (stable ${TOPIC_KNOWN_DAYS}+ days).`,
    ];
    for (const k of order) {
      const ws = byTopic.get(k)!;
      const t = topics.get(k);
      lines.push("", `## ${k || "No topic"} (${ws.length})`);
      if (t?.description) lines.push(t.description);
      // A topic that is done: its description says what it holds.
      if (t?.done && t.description) {
        lines.push(`Known: ${t.known_by_ear_pct}% by ear, ${t.known_in_production_pct}% in production.`);
        continue;
      }
      for (const w of ws) {
        const known = [w.ear ? "ear" : "", w.say ? "say" : ""].filter(Boolean).join(" + ");
        lines.push(`- ${w.label} · ${w.lessons < NEW_UNTIL_LESSONS ? "new" : known || "learning"}`);
      }
    }
    return lines.join("\n");
  }

  /** Every word note with an active card: label, topic, known directions, lesson count, lowest stability. */
  private async exportWords() {
    const t = this.t;
    const { ear, production } = this.schema.topicDirections;
    const { results } = await this.db
      .prepare(
        `SELECT n.id, n.type, ${this.summarySql},
           (SELECT substr(MIN(g.tag), ${TOPIC_PREFIX.length + 1}) FROM ${t.noteTags} g
            WHERE g.note_id = n.id AND substr(g.tag, 1, ${TOPIC_PREFIX.length}) = ?2) AS topic,
           MAX(CASE WHEN c.direction = ?3 AND c.state > 0 THEN c.stability END) AS ear_days,
           MAX(CASE WHEN c.direction = ?4 AND c.state > 0 THEN c.stability END) AS say_days,
           MIN(CASE WHEN c.state > 0 THEN c.stability ELSE 0 END) AS min_days,
           (SELECT COUNT(*) FROM (
              SELECT session_id FROM note_seen WHERE user_id = ?1 AND language = ?5 AND note_id = n.id
              UNION
              SELECT r.session_id FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
              WHERE rc.note_id = n.id AND r.session_id IS NOT NULL AND r.source IN ('lesson', 'chat'))) AS lessons
         FROM ${t.notes} n JOIN ${t.cards} c ON c.note_id = n.id AND c.suspended = 0
         WHERE n.user_id = ?1 AND n.type = 'word'
         GROUP BY n.id ORDER BY n.created_at, n.id`,
      )
      .bind(this.userId, TOPIC_PREFIX, ear, production, this.schema.language)
      .all<
        Record<string, unknown> & {
          type: string;
          topic: string | null;
          ear_days: number | null;
          say_days: number | null;
          min_days: number | null;
          lessons: number;
        }
      >();
    return results.map((r) => {
      const [f] = this.splitSummary(r);
      const name = ["article", "kanji", "lemma", "word", "kana"]
        .map((k) => f[k])
        .filter((v) => typeof v === "string" && v)
        .join(" ");
      const pos = typeof f.pos === "string" && f.pos ? ` (${f.pos})` : "";
      return {
        label: `${name}${pos} — ${typeof f.meaning === "string" ? f.meaning : ""}`,
        topic: r.topic,
        ear: (r.ear_days ?? 0) >= TOPIC_KNOWN_DAYS,
        say: (r.say_days ?? 0) >= TOPIC_KNOWN_DAYS,
        min_days: r.min_days,
        lessons: r.lessons,
      };
    });
  }

  /** teaching_items `exercises`: past exercises (the lesson log), see Teaching.searchExercises. */
  async searchExercises(opts: { query?: string; session_id?: string; item_id?: string; limit?: number }) {
    return this.teaching.searchExercises(opts);
  }

  /** teaching_items: create or edit items (upsert), then list them with their latest results. */
  async teachingItems(opts: {
    upsert?: TeachItemInput[];
    plan?: TeachPlanInput | null;
    ids?: string[];
    status?: ItemStatus[];
    kind?: ItemKind;
    tag?: string;
    results?: number;
  }) {
    const t = this.teaching;
    const refs = await this.resolveNoteRefs(opts.upsert ?? []);
    const changed = refs.items.length || opts.plan ? await t.upsert(refs.items, this.clock(), opts.plan) : null;
    const ids = opts.ids ?? (changed ? [...changed.created, ...changed.updated] : undefined);
    // Only a plan written: no items listed unless asked for (ids, status, kind, tag).
    const planOnly = !!changed && !changed.created.length && !changed.updated.length;
    const filtered = opts.ids || opts.status || opts.kind || opts.tag;
    const items = planOnly && !filtered ? [] : await t.list({ ...opts, ids });
    const problems = [...(changed?.problems ?? []), ...refs.problems];
    return {
      ...(changed?.created.length ? { created: changed.created } : {}),
      ...(changed?.updated.length ? { updated: changed.updated } : {}),
      ...(changed?.plan_saved ? { plan_saved: true } : {}),
      ...(problems.length ? { problems } : {}),
      items,
    };
  }

  /**
   * The app's lessons page: the last lessons, each with its exercises and the notes added in it: those
   * created after it started (session_end included) and before the next one, within 12 hours.
   */
  async lessonsView(limit = 100) {
    const t = this.t;
    const { lessons } = await this.recentLessons(limit);
    if (!lessons.length) return { lessons: [] };
    const ids = JSON.stringify(lessons.map((l) => l.session_id));
    const lang = this.sessLang("s.");
    const [added, exercises] = await this.db.batch<Record<string, unknown>>([
      this.db
        .prepare(
          `SELECT n.id AS note_id, n.type, ${this.summarySql},
             (SELECT s.id FROM ${t.studySessions} s
              WHERE s.user_id = n.user_id AND s.started_at <= n.created_at AND s.started_at > n.created_at - ${12 * HOUR}${lang.sql}
                AND NOT ${this.emptySessionSql("s")}
              ORDER BY s.started_at DESC LIMIT 1) AS session_id
           FROM ${t.notes} n WHERE n.user_id = ? AND n.created_at >= ? ORDER BY n.created_at, n.rowid`,
        )
        .bind(...lang.vals, this.userId, Math.min(...lessons.map((l) => Date.parse(l.started_at!)))),
      this.db
        .prepare(
          `SELECT session_id, prompt, prompt_en, answer, expected, result, note FROM exercises
           WHERE user_id = ? AND language = ? AND session_id IN (SELECT value FROM json_each(?)) ORDER BY at, created_at`,
        )
        .bind(this.userId, this.schema.sessionLanguage ?? this.schema.language, ids),
    ]);
    const notesBy = groupBy(added!.results, (r) => r.session_id as string);
    const exBy = groupBy(exercises!.results, (r) => r.session_id as string);
    return {
      lessons: lessons.map((l) => ({
        ...l,
        added: (notesBy.get(l.session_id) ?? []).map((r) => {
          const [faces, rest] = this.splitSummary(r as Record<string, unknown> & { type: string });
          return { note_id: rest.note_id, ...faces };
        }),
        exercises: (exBy.get(l.session_id) ?? []).map(({ session_id: _, ...x }) => x),
      })),
    };
  }

  /** The app's debug page of the teaching state. */
  async teachingView() {
    return this.teaching.view();
  }

  /**
   * session_end's progress report from the reviews just planned (before commit): share
   * recalled vs the previous lessons, new cards started, lapses, cards that became stable
   * (stability crossed STABLE_DAYS), with the notes' faces. Early (volunteered) answers are ignored.
   */
  protected async lessonProgress(
    sessionId: string,
    entries: readonly { card: CoreCardRow<D>; rating: number; early?: boolean }[],
    final: ReadonlyMap<string, { state: SchedState }>,
  ) {
    const sched = entries.filter((e) => !e.early);
    if (!sched.length) return null;
    const t = this.t;
    const ids = [...new Set(sched.map((e) => e.card.id))];
    const { results: rows } = await this.db
      .prepare(
        `SELECT c.id AS card_id, n.id AS note_id, n.type, ${this.summarySql} FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
         WHERE c.user_id = ? AND c.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<Record<string, unknown> & { card_id: string; note_id: string; type: string }>();
    const face = new Map(
      rows.map((r) => {
        const [faces] = this.splitSummary(r);
        return [r.card_id, { note_id: r.note_id, ...faces }];
      }),
    );
    const item = (e: { card: CoreCardRow<D> }) => ({ ...face.get(e.card.id), direction: e.card.direction });
    // First review of each card in this batch tells where it started.
    const firstOf = new Map<string, (typeof sched)[number]>();
    for (const e of sched) if (!firstOf.has(e.card.id)) firstOf.set(e.card.id, e);
    const lapsed = sched.filter((e) => e.rating === 1 && e.card.state === 2);
    const started = [...firstOf.values()].filter((e) => e.card.state === 0);
    const nowStable = [...firstOf.values()].filter(
      (e) => e.card.stability < STABLE_DAYS && (final.get(e.card.id)?.state.stability ?? 0) >= STABLE_DAYS,
    );
    const again = sched.filter((e) => e.rating === 1).length;
    const lang = this.sessLang("s.");
    const prev = await this.db
      .prepare(
        `SELECT COUNT(*) AS reviews, SUM(r.rating = 1) AS again FROM ${t.reviewLog} r
         WHERE r.user_id = ? AND r.affects_schedule = 1 AND r.session_id IN (
           SELECT s.id FROM ${t.studySessions} s WHERE s.user_id = ? AND s.ended_at IS NOT NULL AND s.id != ?${lang.sql}
           ORDER BY s.ended_at DESC LIMIT 5)`,
      )
      .bind(this.userId, this.userId, sessionId, ...lang.vals)
      .first<{ reviews: number; again: number | null }>();
    return {
      reviews: sched.length,
      recalled: round2(1 - again / sched.length),
      ...(prev?.reviews ? { previous_lessons_recalled: round2(1 - (prev.again ?? 0) / prev.reviews) } : {}),
      new_cards_started: started.length,
      lapsed: lapsed.map(item),
      now_stable: nowStable.map(item),
    };
  }

  /**
   * Recurring mistakes over the last `days` (and since `since`), for the lesson brief:
   * per direction (reviews, again, hard, fail share), per answer part where the language
   * logs parts (de: article/plural, en: past/participle) with the notes most often wrong,
   * and the teacher's nudges. Scheduling reviews only; all decks of the language.
   */
  protected async errorPatterns(since: number, now: number, days = 30) {
    const t = this.t;
    const from = now - days * DAY;
    const { results: dirs } = await this.db
      .prepare(
        `SELECT c.direction, COUNT(*) AS reviews, SUM(r.rating = 1) AS again, SUM(r.rating = 2) AS hard,
           SUM(r.reviewed_at >= ?3) AS reviews_since, SUM(r.rating = 1 AND r.reviewed_at >= ?3) AS again_since
         FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
         WHERE r.user_id = ?1 AND r.affects_schedule = 1 AND r.reviewed_at >= ?2
         GROUP BY c.direction ORDER BY (SUM(r.rating <= 2) * 1.0 / COUNT(*)) DESC`,
      )
      .bind(this.userId, from, since)
      .all<{
        direction: D;
        reviews: number;
        again: number;
        hard: number;
        reviews_since: number;
        again_since: number;
      }>();
    const byDirection = dirs.map((d) => ({
      direction: d.direction,
      reviews: d.reviews,
      again: d.again,
      hard: d.hard,
      fail_share: round2((d.again + d.hard) / d.reviews),
      ...(d.reviews_since ? { since_last: { reviews: d.reviews_since, again: d.again_since } } : {}),
    }));
    let parts: {
      part: string;
      graded: number;
      wrong: number;
      wrong_since: number;
      notes: Record<string, unknown>[];
    }[] = [];
    if (this.schema.reviewParts) {
      const { results: totals } = await this.db
        .prepare(
          `SELECT j.key AS part, COUNT(*) AS graded, SUM(j.value = 0) AS wrong, SUM(j.value = 0 AND r.reviewed_at >= ?3) AS wrong_since
           FROM ${t.reviewLog} r, json_each(r.parts) j
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.parts IS NOT NULL
           GROUP BY j.key ORDER BY wrong DESC`,
        )
        .bind(this.userId, from, since)
        .all<{ part: string; graded: number; wrong: number; wrong_since: number }>();
      const { results: worst } = await this.db
        .prepare(
          `SELECT j.key AS part, n.id AS note_id, n.type, ${this.summarySql}, COUNT(*) AS wrong
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id JOIN ${t.notes} n ON n.id = c.note_id, json_each(r.parts) j
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.parts IS NOT NULL AND j.value = 0
           GROUP BY j.key, n.id ORDER BY wrong DESC LIMIT 60`,
        )
        .bind(this.userId, from)
        .all<Record<string, unknown> & { part: string; note_id: string; type: string; wrong: number }>();
      parts = totals
        .filter((p) => p.wrong > 0)
        .map((p) => ({
          ...p,
          notes: worst
            .filter((w) => w.part === p.part)
            .slice(0, 5)
            .map((w) => {
              const [faces] = this.splitSummary(w);
              return { note_id: w.note_id, ...faces, wrong: w.wrong };
            }),
        }));
    }
    const { results: nudges } = await this.db
      .prepare(
        `SELECT CASE WHEN review_id IS NULL THEN action ELSE 'sibling_' || action END AS action, COUNT(*) AS n
         FROM card_nudges WHERE user_id = ? AND language = ? AND created_at >= ? GROUP BY 1`,
      )
      .bind(this.userId, this.schema.language, from)
      .all<{ action: string; n: number }>();
    return {
      window_days: days,
      by_direction: byDirection,
      ...(parts.length ? { parts } : {}),
      ...(nudges.length ? { nudges: Object.fromEntries(nudges.map((x) => [x.action, x.n])) } : {}),
    };
  }

  /**
   * session_start's result, shared by every language. compact: counts, struggled notes (with
   * their failed answers), pending grading, patterns and lessons only (a voice lesson's start).
   * held_back.cards (the list) only with includeHeldCards; the counts are always there.
   */
  protected sessionBrief<O, L, P, Due extends object>(o: {
    sessionId: string;
    now: number;
    tz: string;
    since: number;
    sinceSource: string;
    unknown: string[];
    openSessions: O[];
    recentLessons: L[];
    patterns: P;
    perDeck: Awaited<ReturnType<StoreCore<D, NI, NU>["deckOverview"]>>;
    due: Due | null;
    compact?: boolean;
    includeHeldCards?: boolean;
    /** From openSession: empty_sessions_skipped, stale_words (only when non-empty). */
    extras?: Record<string, unknown>;
    /** Today's new-note budget (newToday). */
    newToday: NewToday;
  }) {
    // Compact decks drop the per-direction counts, hardest_notes and reviews by source; typed as the
    // full deck overview so callers keep one shape (the dropped fields are simply absent).
    const decks = o.compact
      ? (o.perDeck.map((d) => ({
          deck: d.deck,
          due: { ...d.due, by_direction: undefined },
          struggled_since: d.struggled_since,
          pending_grading: d.pending_grading,
        })) as unknown as typeof o.perDeck)
      : o.perDeck;
    let due: Due | null = o.compact ? null : o.due;
    const held = (due as { held_back?: unknown } | null)?.held_back;
    if (due && !o.includeHeldCards && held && typeof held === "object") {
      const { cards: _, ...counts } = held as Record<string, unknown>;
      due = { ...due, held_back: counts };
    }
    // new_today is reported once, at the top level.
    if (due && "new_today" in due) {
      const { new_today: _, ...rest } = due as Record<string, unknown>;
      due = rest as Due;
    }
    return {
      session_id: o.sessionId,
      now: iso(o.now),
      tz: o.tz,
      since: iso(o.since),
      since_source: o.sinceSource,
      ...(o.unknown.length ? { unknown_decks: o.unknown } : {}),
      open_sessions: o.openSessions,
      recent_lessons: o.recentLessons,
      ...o.extras,
      patterns: o.patterns,
      pending_grading: o.perDeck.reduce((a, d) => a + d.pending_grading, 0),
      new_today: this.newTodayView(o.newToday),
      decks,
      ...(due ? { due } : {}),
    };
  }

  /** lesson_history: the last `limit` closed lessons (1..50, default 10), see recentLessons. */
  async lessonHistory(opts: { limit?: number } = {}) {
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
    const { lessons, empty_sessions_skipped } = await this.recentLessons(limit);
    return { lessons, ...(empty_sessions_skipped ? { empty_sessions_skipped } : {}) };
  }

  /**
   * Word notes whose faces (meaning, word, kana / kanji) contain `fragment`, case-insensitive, up to
   * `limit`: suggestions when front_contains / back_contains finds no basic note (a lesson phrase
   * may be stored as a word note, e.g. まだ 思い出せません).
   */
  protected async wordsContaining(fragment: string, limit = 3) {
    const cols = this.schema.notes.summaryColumns.filter((c) => c !== "front");
    if (!fragment.trim() || !cols.length) return [];
    const { results } = await this.db
      .prepare(
        `SELECT * FROM ${this.t.notes} WHERE user_id = ? AND type = 'word'
           AND (${cols.map((c) => `instr(lower(COALESCE(${c}, '')), lower(?2)) > 0`).join(" OR ")})
         ORDER BY created_at DESC LIMIT ?3`,
      )
      .bind(this.userId, fragment.trim(), limit)
      .all<{ id: string; type: string } & Record<string, unknown>>();
    return results.map((n) => ({ note_id: n.id, ...this.schema.notes.summaryFaces(n) }));
  }

  /**
   * SQL condition: session `s` (an alias of study_sessions) saved nothing: no review, seen mark,
   * lesson_note, next_steps, teaching item result, plan or exercise. Such sessions don't count as lessons (lesson_history) and don't set
   * session_start's since.
   */
  protected emptySessionSql(s: string) {
    const t = this.t;
    return `(NOT EXISTS (SELECT 1 FROM ${t.reviewLog} r WHERE r.session_id = ${s}.id AND r.user_id = ${s}.user_id)
      AND ${s}.lesson_note IS NULL AND ${s}.next_steps IS NULL
      AND NOT EXISTS (SELECT 1 FROM note_seen ns WHERE ns.session_id = ${s}.id AND ns.user_id = ${s}.user_id AND ns.language = '${this.schema.language}')
      AND NOT EXISTS (SELECT 1 FROM teach_item_results tr WHERE tr.session_id = ${s}.id AND tr.user_id = ${s}.user_id)
      AND NOT EXISTS (SELECT 1 FROM teach_plans tp WHERE tp.session_id = ${s}.id AND tp.user_id = ${s}.user_id)
      AND NOT EXISTS (SELECT 1 FROM exercises ex WHERE ex.session_id = ${s}.id AND ex.user_id = ${s}.user_id))`;
  }

  /**
   * The last closed lessons of this language, newest first: when, kind, the teacher's
   * lesson_note / next_steps, and what was reviewed (count, again/hard/good/easy, share recalled).
   * Empty sessions (no review, seen mark, lesson_note or next_steps, e.g. opened and auto-closed)
   * are left out and counted in empty_sessions_skipped, over the time the kept lessons cover
   * (all time when every lesson is shown). `keep` filters the lessons further (session_start).
   */
  protected async recentLessons(
    limit: number,
    keep: (l: { ended_at: string | null }, i: number) => boolean = () => true,
  ) {
    const t = this.t;
    const lang = this.sessLang("s.");
    const empty = this.emptySessionSql("s");
    const { results } = await this.db
      .prepare(
        `SELECT s.id, s.kind, s.started_at, s.ended_at, s.closed_by, s.lesson_note, s.next_steps,
           (SELECT COUNT(*) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS reviews,
           (SELECT SUM(r.rating = 1) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS again,
           (SELECT SUM(r.rating = 2) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS hard
         FROM ${t.studySessions} s
         WHERE s.user_id = ? AND s.ended_at IS NOT NULL${lang.sql} AND NOT ${empty}
         ORDER BY s.ended_at DESC LIMIT ?`,
      )
      .bind(this.userId, ...lang.vals, limit)
      .all<{
        id: string;
        kind: string | null;
        started_at: number;
        ended_at: number;
        closed_by: string | null;
        lesson_note: string | null;
        next_steps: string | null;
        reviews: number;
        again: number | null;
        hard: number | null;
      }>();
    const lessons = results
      .map((r) => ({
        session_id: r.id,
        kind: r.kind,
        started_at: iso(r.started_at),
        ended_at: iso(r.ended_at),
        ...endedBy(r.closed_by),
        reviews: r.reviews,
        ...(r.reviews
          ? { again: r.again ?? 0, hard: r.hard ?? 0, recalled: round2(1 - (r.again ?? 0) / r.reviews) }
          : {}),
        lesson_note: r.lesson_note,
        next_steps: r.next_steps,
      }))
      .filter(keep);
    // Empty sessions are counted over the window the lessons shown cover (all time if none was cut).
    const cut = results.length === limit || lessons.length < results.length;
    const from = cut && lessons.length ? Date.parse(lessons.at(-1)!.ended_at!) : -1;
    const skipped = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${t.studySessions} s
         WHERE s.user_id = ? AND s.ended_at IS NOT NULL AND s.ended_at >= ?${lang.sql} AND ${empty}`,
      )
      .bind(this.userId, from, ...lang.vals)
      .first<{ n: number }>();
    return { lessons, empty_sessions_skipped: skipped?.n ?? 0 };
  }

  // ---------- seen in a lesson / stale words ----------

  /**
   * session_end `seen`: mark notes as seen in this lesson (note_seen, one row per note and
   * session, latest time wins); no review, no nudge, schedule untouched. `resolve` (the language
   * store) matches each entry like a content review and may plan the creation of an unknown word.
   * `at` defaults to now and is checked like reviewed_at. Writes go into `w` (session_end's batch).
   */
  protected planSeen<T extends { at?: string | number }>(
    w: Writes<NI, NU>,
    sessionId: string,
    items: readonly (T | string)[] | undefined,
    now: number,
    tz: string,
    resolve: (item: T | string, i: number) => SeenResolution,
  ) {
    const seen: Record<string, unknown>[] = [];
    const problems: {
      index: number;
      field: "seen";
      status: string;
      reason: string;
      input: Record<string, unknown>;
      candidates?: unknown[];
    }[] = [];
    if (!items?.length) return { seen, problems };
    if (items.length > 300) throw new UserError("At most 300 seen entries per session_end");
    const times = items.map((x, i) => {
      try {
        return this.parseReviewTime(typeof x === "string" ? undefined : x.at, now, tz);
      } catch (e) {
        throw new UserError(`seen[${i}]: ${(e as Error).message.replace("reviewed_at", "at")}`);
      }
    });
    const latest = new Map<string, number>();
    items.forEach((x, i) => {
      const r = resolve(x, i);
      if ("status" in r) {
        problems.push({
          index: i,
          field: "seen",
          status: r.status,
          reason: r.reason,
          input: typeof x === "string" ? { text: x } : x,
          ...(r.candidates?.length ? { candidates: r.candidates } : {}),
        });
        return;
      }
      latest.set(r.note_id, Math.max(latest.get(r.note_id) ?? 0, times[i]!));
      seen.push({ index: i, note_id: r.note_id, ...r.faces, ...(r.created ? { note_created: true } : {}) });
    });
    for (const [id, at] of latest) w.seen.push([id, sessionId, at]);
    return { seen, problems };
  }

  /**
   * Topic summary (session_start `topics`): per topic tag (topic:food), the word notes in it, the
   * share known by ear (of the words with an ear card, those stable for TOPIC_KNOWN_DAYS; new words
   * count as not known; null when no word has that direction) and in production,
   * and the 3 weakest started words (lowest stability over both directions). Listening and production
   * stay separate: a learner may understand a topic well and still fail to produce it.
   */
  async topicSummary(decks?: string[], allWords = false) {
    const t = this.t;
    const { done_pct, descriptions } = this.topicSettings(await this.userSettings());
    const { ear, production } = this.schema.topicDirections;
    const { results } = await this.db
      .prepare(
        `SELECT g.tag, n.id AS note_id, n.type, ${this.summarySql},
           MAX(CASE WHEN c.direction = ?3 THEN c.state > 0 END) AS ear_has,
           MAX(CASE WHEN c.direction = ?3 AND c.state > 0 THEN c.stability END) AS ear_days,
           MAX(CASE WHEN c.direction = ?4 THEN c.state > 0 END) AS prod_has,
           MAX(CASE WHEN c.direction = ?4 AND c.state > 0 THEN c.stability END) AS prod_days,
           (SELECT COUNT(*) FROM (
              SELECT session_id FROM note_seen WHERE user_id = ?1 AND language = ?6 AND note_id = n.id
              UNION
              SELECT r.session_id FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
              WHERE rc.note_id = n.id AND r.session_id IS NOT NULL AND r.source IN ('lesson', 'chat'))) AS lessons
         FROM ${t.noteTags} g JOIN ${t.notes} n ON n.id = g.note_id JOIN ${t.decks} d ON d.id = n.deck_id
         JOIN ${t.cards} c ON c.note_id = n.id AND c.suspended = 0
         WHERE n.user_id = ?1 AND n.type = 'word' AND substr(g.tag, 1, ${TOPIC_PREFIX.length}) = ?2
           AND (?5 IS NULL OR d.name IN (SELECT value FROM json_each(?5)))
         GROUP BY g.tag, n.id ORDER BY g.tag`,
      )
      .bind(
        this.userId,
        TOPIC_PREFIX,
        ear,
        production,
        decks?.length ? JSON.stringify(decks) : null,
        this.schema.language,
      )
      .all<
        Record<string, unknown> & {
          tag: string;
          /** 1 started, 0 new, null no active card in that direction. */
          ear_has: number | null;
          ear_days: number | null;
          prod_has: number | null;
          /** Lesson sessions the word was reviewed or seen in. */
          lessons: number;
          prod_days: number | null;
        }
      >();
    const byTopic = new Map<string, typeof results>();
    for (const r of results) byTopic.set(r.tag, [...(byTopic.get(r.tag) ?? []), r]);
    const share = (rows: typeof results, card: "ear_has" | "prod_has", days: "ear_days" | "prod_days") => {
      const has = rows.filter((r) => r[card] != null);
      return has.length
        ? Math.round((100 * has.filter((r) => (r[days] ?? 0) >= TOPIC_KNOWN_DAYS).length) / has.length)
        : null;
    };
    const round = (d: number | null) => (d == null ? null : Math.round(d * 10) / 10);
    return [...byTopic].map(([tag, rows]) => {
      const topic = tag.slice(TOPIC_PREFIX.length);
      const ear = share(rows, "ear_has", "ear_days");
      const production = share(rows, "prod_has", "prod_days");
      const done = ear != null && production != null && Math.min(ear, production) >= done_pct;
      const word = (r: (typeof results)[number]) => {
        const [faces, rest] = this.splitSummary(r);
        return { note_id: rest.note_id, ...faces, ear_days: round(r.ear_days), production_days: round(r.prod_days) };
      };
      const weakest = rows
        .map((r) => ({ r, min: Math.min(r.ear_days ?? Infinity, r.prod_days ?? Infinity) }))
        .filter((x) => x.min < TOPIC_KNOWN_DAYS)
        .sort((a, b) => a.min - b.min)
        .slice(0, 3)
        .map(({ r }) => word(r));
      return {
        topic,
        ...(descriptions[topic] ? { description: descriptions[topic] } : {}),
        ...(done ? { done } : {}),
        words: rows.length,
        new: rows.filter((r) => r.lessons < NEW_UNTIL_LESSONS).length,
        known_by_ear_pct: ear,
        known_in_production_pct: production,
        weakest: done ? [] : weakest,
        ...(allWords ? { list: rows.map(word) } : {}),
      };
    });
  }

  /**
   * stale_words: word notes whose last lesson sighting is older than `days` days, oldest first.
   * A sighting is a seen mark (session_end `seen`) or a review with source lesson or chat;
   * ui/self reviews and nudges don't count, and notes never sighted in a lesson are not listed.
   * Notes whose cards are all suspended are left out.
   */
  async staleWords(opts: { days?: number; deck?: string; tag?: string; limit?: number } = {}) {
    const days = opts.days ?? STALE_DAYS;
    if (!(days >= 0)) throw new UserError("days must be 0 or more");
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
    const { total, words } = await this.staleRows(
      { days, decks: opts.deck ? [opts.deck.trim()] : undefined, tag: clean(opts.tag) ?? undefined, limit },
      this.clock(),
    );
    return { days, total, words };
  }

  private async staleRows(opts: { days: number; decks?: string[]; tag?: string; limit: number }, now: number) {
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `WITH sightings AS (
           SELECT note_id, seen_at AS at, 'seen' AS via FROM note_seen WHERE user_id = ?1 AND language = ?2
           UNION ALL
           SELECT c.note_id, r.reviewed_at, r.source FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
           WHERE r.user_id = ?1 AND r.source IN ('lesson', 'chat')
         ), last AS (
           SELECT note_id, MAX(at) AS last_seen, via FROM sightings GROUP BY note_id
         )
         SELECT n.id AS note_id, n.type, ${this.summarySql}, d.name AS deck, l.last_seen, l.via, COUNT(*) OVER () AS total
         FROM last l JOIN ${t.notes} n ON n.id = l.note_id JOIN ${t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ?1 AND n.type = 'word' AND l.last_seen < ?3
           AND EXISTS (SELECT 1 FROM ${t.cards} c WHERE c.note_id = n.id AND c.suspended = 0)
           AND (?4 IS NULL OR d.name IN (SELECT value FROM json_each(?4)))
           AND (?5 IS NULL OR EXISTS (SELECT 1 FROM ${t.noteTags} g WHERE g.note_id = n.id AND g.tag = ?5))
         ORDER BY l.last_seen, n.id LIMIT ?6`,
      )
      .bind(
        this.userId,
        this.schema.language,
        now - opts.days * DAY,
        opts.decks?.length ? JSON.stringify(opts.decks) : null,
        opts.tag ?? null,
        opts.limit,
      )
      .all<Record<string, unknown> & { type: string; last_seen: number; total: number }>();
    return {
      total: results[0]?.total ?? 0,
      words: results.map(({ last_seen, total: _, ...row }) => {
        const [faces, rest] = this.splitSummary(row);
        return {
          note_id: rest.note_id,
          ...faces,
          deck: rest.deck,
          last_seen: iso(last_seen),
          days_ago: Math.floor((now - last_seen) / DAY),
          via: rest.via,
        };
      }),
    };
  }

  /**
   * session_start's per-deck overview since `since`: due counts per direction (with the
   * sibling-gap held_back), struggled_since, hardest_notes, reviews by source, pending grading.
   * `defaultDirections` is shown for decks without their own default_directions.
   */
  protected async deckOverview(
    decks: { id: string; name: string; description: string | null; default_directions: unknown }[],
    since: number,
    now: number,
    defaultDirections: readonly D[],
  ) {
    const t = this.t;
    const deckIds = JSON.stringify(decks.map((d) => d.id));
    const join = `JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id`;
    const inDecks = `d.id IN (SELECT value FROM json_each(?))`;
    const summary = this.summarySql;
    const [counts, struggled, hardest, bySource, pendingRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT d.name AS deck, c.direction,
             SUM(c.state != 0 AND c.due <= ?1) AS due_reviews,
             SUM(c.state = 0 AND NOT ${this.staged.locked}) AS new_available,
             SUM(c.state IN (1, 3)) AS learning,
             SUM(c.state != 0 AND c.due <= ?1 AND EXISTS (
               SELECT 1 FROM ${t.cards} s JOIN ${t.reviewLog} r ON r.card_id = s.id
               WHERE s.note_id = c.note_id AND s.id != c.id AND r.reviewed_at > ?4
                 AND r.reviewed_at > COALESCE(c.last_review, -1))) AS held_back
           FROM ${t.cards} c ${join}
           WHERE c.user_id = ?2 AND c.suspended = 0 AND ${this.notPending} AND ${inDecks.replace("?", "?3")}
           GROUP BY d.id, c.direction ORDER BY c.direction`,
        )
        .bind(now, this.userId, deckIds, now - DEFAULT_SIBLING_GAP)
        .all<{
          deck: string;
          direction: D;
          due_reviews: number;
          new_available: number;
          learning: number;
          held_back: number;
        }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, n.id AS note_id, n.type, ${summary}, n.trap,
             c.id AS card_id, c.direction, c.lapses, c.due,
             SUM(r.rating = 1) AS again, SUM(r.rating = 2) AS hard, MAX(r.reviewed_at) AS last_failed_at,
             (SELECT x.rating FROM ${t.reviewLog} x WHERE x.card_id = c.id AND x.affects_schedule = 1 ORDER BY x.reviewed_at DESC, x.rowid DESC LIMIT 1) AS latest_rating,
             (SELECT json_object('review_id', x.id, 'answer', x.answer, 'source', x.source, 'rating', x.rating) FROM ${t.reviewLog} x
                WHERE x.card_id = c.id AND x.affects_schedule = 1 AND x.rating <= 2 ORDER BY x.reviewed_at DESC, x.rowid DESC LIMIT 1) AS last_failed
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${join}
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.rating <= 2 AND r.affects_schedule = 1 AND ${inDecks.replace("?", "?3")}
           GROUP BY c.id ORDER BY again DESC, last_failed_at DESC LIMIT 300`,
        )
        .bind(this.userId, since, deckIds)
        .all<
          Record<string, unknown> & {
            deck: string;
            type: string;
            direction: D;
            latest_rating: number;
            due: number;
            last_failed_at: number;
            last_failed: string | null;
          }
        >(),
      this.db
        .prepare(
          `SELECT * FROM (
             SELECT d.name AS deck, n.id AS note_id, n.type, ${summary}, n.trap,
               SUM(c.lapses) AS lapses, ROUND(MIN(c.stability), 2) AS min_stability_days,
               GROUP_CONCAT(c.direction || ' (lapses ' || c.lapses || ', stability ' || ROUND(c.stability, 1) || 'd)', '; ') AS directions,
               ROW_NUMBER() OVER (PARTITION BY d.id ORDER BY SUM(c.lapses) DESC, MIN(c.stability) ASC) AS rk
             FROM ${t.cards} c ${join}
             WHERE c.user_id = ?1 AND c.suspended = 0 AND c.state != 0 AND ${inDecks.replace("?", "?2")}
             GROUP BY n.id HAVING ${this.struggling.replace("?", "?3")}
           ) WHERE rk <= 15 ORDER BY deck, rk`,
        )
        .bind(this.userId, deckIds, since)
        .all<Record<string, unknown> & { deck: string; rk: number }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, r.source, COUNT(*) AS reviews FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${join}
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND ${inDecks.replace("?", "?3")} GROUP BY d.id, r.source`,
        )
        .bind(this.userId, since, deckIds)
        .all<{ deck: string; source: string; reviews: number }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, COUNT(*) AS n FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id ${join}
           WHERE p.user_id = ?1 AND p.graded_at IS NULL AND ${inDecks.replace("?", "?2")} GROUP BY d.id`,
        )
        .bind(this.userId, deckIds)
        .all<{ deck: string; n: number }>(),
    ]);

    return decks.map((d) => {
      const dirs = counts.results.filter((c) => c.deck === d.name).map(({ deck: _, ...c }) => c);
      const sum = (k: "due_reviews" | "new_available" | "learning" | "held_back") =>
        dirs.reduce((a, c) => a + (c[k] ?? 0), 0);
      return {
        deck: d.name,
        description: d.description,
        default_directions: d.default_directions ?? [...defaultDirections],
        // due_reviews = available_now + held_back (held back by the sibling gap after a sibling was just reviewed).
        due: {
          due_reviews: sum("due_reviews"),
          available_now: sum("due_reviews") - sum("held_back"),
          held_back: sum("held_back"),
          new_available: sum("new_available"),
          learning: sum("learning"),
          by_direction: dirs,
        },
        struggled_since: struggled.results
          .filter((s) => s.deck === d.name)
          .slice(0, 40)
          .map(
            ({
              deck: _,
              latest_rating,
              due,
              last_failed_at,
              last_failed,
              ...row
            }): Record<string, unknown> & { last_failed_at: string | null; next_due: string | null } => {
              const [faces, s] = this.splitSummary(row);
              // The latest failed answer, so a false negative (e.g. kanji typed on a kana face) shows without note_history.
              const lf = parseJson<{
                review_id: string;
                answer: string | null;
                source: string;
                rating: number;
              } | null>(last_failed, null);
              const kanjiOnKana =
                !!lf?.answer &&
                String(row.direction).endsWith(">kana") &&
                /[\u3400-\u9fff\uf900-\ufaff]/.test(lf.answer);
              return {
                ...faces,
                ...s,
                last_failed_at: iso(last_failed_at),
                ...(lf
                  ? {
                      last_failed: {
                        // regrade_reviews takes it directly (no note_history needed).
                        review_id: lf.review_id,
                        answer: lf.answer,
                        source: lf.source,
                        rating: RATING_NAMES[lf.rating],
                        ...(kanjiOnKana ? { answer_has_kanji_on_kana_face: true } : {}),
                      },
                    }
                  : {}),
                latest_rating: RATING_NAMES[latest_rating],
                next_due: iso(due),
              };
            },
          ),
        // Notes already in struggled_since (with their failed answers) aren't listed again.
        hardest_notes: hardest.results
          .filter(
            (h) => h.deck === d.name && !struggled.results.some((x) => x.deck === d.name && x.note_id === h.note_id),
          )
          .map(({ deck: _, rk: __, ...row }): Record<string, unknown> => {
            const [faces, h] = this.splitSummary(row);
            return { ...faces, ...h };
          }),
        reviews_since_by_source: Object.fromEntries(
          bySource.results.filter((s) => s.deck === d.name).map((s) => [s.source, s.reviews]),
        ),
        // Answers typed in the UI with "Grade later": read them with get_pending_grading, grade with rate/session_end.
        pending_grading: pendingRows.results.find((p) => p.deck === d.name)?.n ?? 0,
      };
    });
  }

  /**
   * First step of session_end: load the session and decide whether this call may write.
   * - `duplicate`: the exact same request was already applied (client retry); return it as is.
   * - otherwise `appending` is true when adding to a session already closed by session_end
   *   (only with `append`); an auto-closed session may still be ended once.
   * `request` is everything that identifies the call (hashed for idempotency).
   */
  protected async beginSessionEnd(sessionId: string, request: object, append: boolean | undefined) {
    const requestHash = await sha256Hex(stableJson({ sessionId, ...request }));
    const lang = this.sessLang();
    const session = await this.db
      .prepare(`SELECT * FROM ${this.t.studySessions} WHERE id = ? AND user_id = ?${lang.sql}`)
      .bind(sessionId, this.userId, ...lang.vals)
      .first<SessionRow>();
    if (!session) {
      const { results: open } = await this.db
        .prepare(
          `SELECT id, started_at FROM ${this.t.studySessions} WHERE user_id = ? AND ended_at IS NULL${lang.sql}
           ORDER BY started_at DESC LIMIT 3`,
        )
        .bind(this.userId, ...lang.vals)
        .all<{ id: string; started_at: number }>();
      const ids = open.map((o) => `${o.id} (started ${iso(o.started_at)})`).join(", ");
      throw new UserError(
        `No study session ${sessionId}. ${ids ? `Open sessions: ${ids}` : "None is open: call session_start first"}`,
      );
    }
    let appending = false;
    if (session.ended_at != null && session.closed_by !== "auto") {
      const how = endedBy(session.closed_by);
      if (session.closed_by === "session_end" && session.end_request_hash === requestHash) {
        // The same call again (a client retry after a lost response): it was applied once, report that.
        return {
          session,
          requestHash,
          appending,
          duplicate: {
            session_id: sessionId,
            duplicate_request: true,
            note: "This exact session_end was already applied; nothing was written again.",
            started_at: iso(session.started_at),
            ended_at: iso(session.ended_at),
            ...how,
            summary: parseJson<Record<string, unknown>>(session.summary, {}),
          },
        };
      }
      if (!append) {
        throw new UserError(
          `Session ${sessionId} already ended at ${iso(session.ended_at)} (ended_by: ${how.ended_by}: ${how.ended_reason}; ` +
            `what it saved: ${session.summary ?? "no summary"}). Nothing was written. To add these reviews anyway, call session_end again with append: true ` +
            `(reviews identical to ones already saved in this session are skipped), or start a new session.`,
        );
      }
      appending = true;
    }
    return { session, requestHash, appending, duplicate: null };
  }

  /** Keys "card_id|rating|reviewed_at" of reviews already saved in a session (append: skip duplicates). */
  protected async savedReviewKeys(sessionId: string) {
    const { results: done } = await this.db
      .prepare(`SELECT card_id, rating, reviewed_at FROM ${this.t.reviewLog} WHERE user_id = ? AND session_id = ?`)
      .bind(this.userId, sessionId)
      .all<{ card_id: string; rating: number; reviewed_at: number }>();
    return new Set(done.map((d) => `${d.card_id}|${d.rating}|${d.reviewed_at}`));
  }

  /**
   * Voice sessions: reviews without reviewed_at are spread evenly, in the given order, between
   * the session's start and its end (now, or the time it was already closed at), instead of all
   * being stamped now. Text sessions and explicit times are unchanged.
   */
  /**
   * The lesson's end: session_end's ended_at (between the start and now), else for a voice lesson
   * the latest reviewed_at the teacher gave (voice lessons are written up after they end), else now.
   * `explicit`: an append moves the stored end only when ended_at is given.
   */
  protected lessonEnd(
    session: SessionRow,
    endedAt: string | null | undefined,
    given: readonly { at: number; timeGiven: boolean }[],
    now: number,
    tz: string,
  ) {
    if (endedAt) {
      let at: number;
      try {
        at = this.parseReviewTime(endedAt, now, tz);
      } catch (e) {
        throw new UserError(`ended_at: ${(e as Error).message}`);
      }
      if (at < session.started_at)
        throw new UserError(`ended_at: before the session started (${new Date(session.started_at).toISOString()})`);
      return { at, explicit: true };
    }
    const times = given.filter((x) => x.timeGiven).map((x) => x.at);
    if (session.kind === "voice" && times.length)
      return { at: Math.min(now, Math.max(session.started_at, ...times)), explicit: false };
    return { at: now, explicit: false };
  }

  protected spreadVoiceTimes(session: SessionRow, items: { at: number; timeGiven: boolean }[], now: number) {
    if (session.kind !== "voice") return;
    const open = items.filter((x) => !x.timeGiven);
    if (!open.length) return;
    const end = Math.min(now, session.ended_at ?? now);
    const start = Math.min(session.started_at, end);
    open.forEach((x, k) => {
      x.at = Math.round(start + ((end - start) * (k + 1)) / (open.length + 1));
    });
  }

  /**
   * Close the session FIRST in the batch, then abort the batch if that changed
   * nothing (already ended by a concurrent or retried call): the guard re-inserts
   * the session's own primary key only when changes() = 0, which fails the
   * whole transaction with a UNIQUE error -> nothing is written twice.
   * The update only applies if the session is still as read (open, auto-closed, or for
   * append the same end), so concurrent calls can't both write. Returns the stored end time.
   */
  protected closeSession(
    w: Writes<NI, NU>,
    session: SessionRow,
    summary: unknown,
    requestHash: string,
    now: number,
    lesson: LessonInput = {},
    appending = false,
    end: { at: number; explicit: boolean } = { at: now, explicit: false },
  ) {
    const t = this.t;
    // The update below only applies to the session as read, so joining here can't lose a concurrent note.
    const note = joinLessonText(session.lesson_note, lessonText(lesson.lesson_note, "lesson_note"));
    const next = joinLessonText(session.next_steps, lessonText(lesson.next_steps, "next_steps"));
    const l = this.schema.sessionLanguage;
    const endedAt = appending && session.ended_at != null && !end.explicit ? session.ended_at : end.at;
    w.first.push(
      this.db
        .prepare(
          // An append keeps the lesson's own end (lesson_history shows lesson length) and records
          // its time in appended_at; the request-hash guard keeps two concurrent appends apart.
          `UPDATE ${t.studySessions} SET ended_at = ?1, summary = ?2, closed_by = 'session_end', end_request_hash = ?3,
             lesson_note = ?8, next_steps = ?9, appended_at = ?11
           WHERE id = ?4 AND user_id = ?5 AND COALESCE(ended_at, -1) = ?6 AND COALESCE(closed_by, '') = ?7
             AND COALESCE(end_request_hash, '') = ?10`,
        )
        .bind(
          endedAt,
          JSON.stringify(summary),
          requestHash,
          session.id,
          this.userId,
          session.ended_at ?? -1,
          session.closed_by ?? "",
          note,
          next,
          session.end_request_hash ?? "",
          appending ? now : (session.appended_at ?? null),
        ),
      this.db
        .prepare(
          `INSERT INTO ${t.studySessions} (id, user_id, since, started_at, language) SELECT ?, ?, 0, 0, ? WHERE changes() = 0`,
        )
        .bind(session.id, this.userId, l),
    );
    return endedAt;
  }

  // ---------- stats ----------

  async stats(opts: { deck?: string; days?: number }) {
    const now = this.clock();
    const t = this.t;
    const since = now - (opts.days ?? 30) * DAY;
    const deckJoin = `JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id`;
    const deckWhere = opts.deck ? `AND d.name = ?` : "";
    const deckVal = opts.deck ? [opts.deck] : [];

    const perDirection = await this.db
      .prepare(
        `SELECT c.direction,
           COUNT(*) AS cards,
           SUM(c.state = 0) AS new,
           SUM(c.state IN (1, 3)) AS learning,
           SUM(c.state = 2) AS review,
           SUM(c.state != 0 AND c.due <= ?) AS due_reviews,
           SUM(c.lapses) AS lapses,
           AVG(CASE WHEN c.state = 2 THEN c.stability END) AS avg_stability_days
         FROM ${t.cards} c ${deckJoin}
         WHERE c.user_id = ? AND c.suspended = 0 ${deckWhere}
         GROUP BY c.direction ORDER BY c.direction`,
      )
      .bind(now, this.userId, ...deckVal)
      .all<{ direction: string; avg_stability_days: number | null }>();

    // Retention = share of scheduling reviews in the window not rated "again".
    // Unverified (IME) and early (not asked, no schedule effect) reviews are counted separately.
    const retention = await this.db
      .prepare(
        `SELECT c.direction,
           SUM(r.affects_schedule = 1) AS reviews,
           AVG(CASE WHEN r.affects_schedule = 1 THEN r.rating > 1 END) AS retention,
           SUM(r.affects_schedule = 1 AND r.verified = 0) AS reviews_unverified,
           AVG(CASE WHEN r.affects_schedule = 1 AND r.verified = 1 THEN r.rating > 1 END) AS retention_verified,
           SUM(r.affects_schedule = 0) AS reviews_early
         FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${deckJoin}
         WHERE r.user_id = ? AND r.reviewed_at >= ? ${deckWhere}
         GROUP BY c.direction`,
      )
      .bind(this.userId, since, ...deckVal)
      .all<{
        direction: string;
        reviews: number;
        retention: number | null;
        reviews_unverified: number;
        retention_verified: number | null;
        reviews_early: number;
      }>();

    const hardest = await this.db
      .prepare(
        `SELECT n.id AS note_id, ${this.summarySql}, SUM(c.lapses) AS lapses,
           ROUND(MIN(CASE WHEN c.state != 0 THEN c.stability END), 2) AS min_stability_days,
           GROUP_CONCAT(CASE WHEN c.lapses > 0 THEN c.direction || ':' || c.lapses END) AS by_direction
         FROM ${t.cards} c ${deckJoin}
         WHERE c.user_id = ? AND c.suspended = 0 ${deckWhere}
         GROUP BY n.id HAVING ${this.struggling} ORDER BY lapses DESC, MIN(CASE WHEN c.state != 0 THEN c.stability END) LIMIT 15`,
      )
      .bind(this.userId, ...deckVal, since)
      .all();

    const bySource = await this.db
      .prepare(
        `SELECT r.source, COUNT(*) AS reviews FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${deckJoin}
         WHERE r.user_id = ? AND r.reviewed_at >= ? ${deckWhere} GROUP BY r.source`,
      )
      .bind(this.userId, since, ...deckVal)
      .all();

    const ret = new Map(retention.results.map((r) => [r.direction, r]));
    return {
      deck: opts.deck ?? "(all)",
      window_days: opts.days ?? 30,
      by_direction: perDirection.results.map((d) => ({
        ...d,
        avg_stability_days: round2(d.avg_stability_days),
        reviews_in_window: ret.get(d.direction)?.reviews ?? 0,
        retention_in_window: round2(ret.get(d.direction)?.retention ?? null),
        reviews_unverified_in_window: ret.get(d.direction)?.reviews_unverified ?? 0,
        retention_verified_in_window: round2(ret.get(d.direction)?.retention_verified ?? null),
        reviews_early_in_window: ret.get(d.direction)?.reviews_early ?? 0,
      })),
      reviews_by_source: bySource.results,
      hardest_notes: hardest.results,
    };
  }

  /** Notes in the given order, presented like getNote; each language store implements it. */
  protected presentNotes(_ids: readonly string[]): Promise<unknown[]> {
    return Promise.reject(new Error("presentNotes is implemented by the language stores"));
  }

  /**
   * The learner UI's Stats page (GET /api/<lang>/stats). Richer than `stats` (the MCP tool,
   * kept compact for agents): reviews per local day over the window with the current run of
   * study days, per-direction card counts, a stability histogram (log bins, 1 d … 1 y, the Cards
   * meter's scale) and retention counts split verified / unverified, plus the struggling notes
   * presented like the cards browser. The window is whole local days in `tz`, today included.
   * Regraded (superseded) reviews are left out everywhere; early answers are counted apart.
   */
  async statsView(opts: { deck?: string; days?: number; tz?: string }) {
    const now = this.clock();
    const t = this.t;
    const tz = this.tz(opts.tz);
    const days = Math.max(7, Math.min(365, Math.floor(opts.days ?? 30) || 30));
    const today = formatLocal(now, tz).slice(0, 10);
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    const dateAt = (offset: number) => new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
    const since = parseTime(dateAt(1 - days), tz);
    // The run of study days may reach back further than the window.
    const lookback = Math.min(since, parseTime(dateAt(-STREAK_LOOKBACK_DAYS), tz));
    const deckJoin = `JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id`;
    const deckWhere = opts.deck ? `AND d.name = ?` : "";
    const deckVal = opts.deck ? [opts.deck] : [];
    const edges = Array.from({ length: STAB_BINS + 1 }, (_, k) => Math.round(Math.pow(365, k / STAB_BINS) * 100) / 100);
    const emptyBins = () => ({ review: zeros(STAB_BINS + 2), learning: zeros(STAB_BINS + 2) });

    const [cards, bins, retention, slots, sources, hardest] = await this.db.batch([
      this.db
        .prepare(
          `SELECT c.direction,
             SUM(c.suspended = 0) AS cards,
             SUM(c.suspended = 0 AND c.state = 0) AS new,
             SUM(c.suspended = 0 AND c.state IN (1, 3)) AS learning,
             SUM(c.suspended = 0 AND c.state = 2) AS review,
             SUM(c.suspended = 1) AS suspended,
             SUM(c.suspended = 0 AND c.state != 0 AND c.stability >= ?) AS stable,
             SUM(CASE WHEN c.suspended = 0 THEN c.lapses ELSE 0 END) AS lapses
           FROM ${t.cards} c ${deckJoin}
           WHERE c.user_id = ? ${deckWhere}
           GROUP BY c.direction`,
        )
        .bind(STABLE_DAYS, this.userId, ...deckVal),
      // Bin k counts stabilities in [edges[k-1], edges[k]): 0 is below 1 day, STAB_BINS + 1 a year or more.
      this.db
        .prepare(
          `SELECT c.direction, c.state = 2 AS rev,
             (SELECT COUNT(*) FROM json_each(?) WHERE value <= c.stability) AS bin, COUNT(*) AS n
           FROM ${t.cards} c ${deckJoin}
           WHERE c.user_id = ? AND c.suspended = 0 AND c.state != 0 ${deckWhere}
           GROUP BY c.direction, rev, bin`,
        )
        .bind(JSON.stringify(edges), this.userId, ...deckVal),
      this.db
        .prepare(
          `SELECT c.direction,
             SUM(r.affects_schedule = 1) AS reviews,
             SUM(r.affects_schedule = 1 AND r.rating > 1) AS passed,
             SUM(r.affects_schedule = 1 AND r.verified = 1) AS reviews_verified,
             SUM(r.affects_schedule = 1 AND r.verified = 1 AND r.rating > 1) AS passed_verified,
             SUM(r.affects_schedule = 0) AS early
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${deckJoin}
           WHERE r.user_id = ? AND r.reviewed_at >= ? AND r.superseded_by IS NULL ${deckWhere}
           GROUP BY c.direction`,
        )
        .bind(this.userId, since, ...deckVal),
      // 15-minute slots (every time zone offset is a multiple of 15 min), mapped to local days below.
      this.db
        .prepare(
          `SELECT r.reviewed_at / ${SLOT_MS} AS slot,
             SUM(r.affects_schedule = 1) AS reviews,
             SUM(r.affects_schedule = 1 AND r.rating = 1) AS again,
             SUM(r.affects_schedule = 0) AS early
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${deckJoin}
           WHERE r.user_id = ? AND r.reviewed_at >= ? AND r.superseded_by IS NULL ${deckWhere}
           GROUP BY slot`,
        )
        .bind(this.userId, lookback, ...deckVal),
      this.db
        .prepare(
          `SELECT r.source, COUNT(*) AS reviews
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${deckJoin}
           WHERE r.user_id = ? AND r.reviewed_at >= ? AND r.superseded_by IS NULL ${deckWhere}
           GROUP BY r.source ORDER BY reviews DESC, r.source`,
        )
        .bind(this.userId, since, ...deckVal),
      this.db
        .prepare(
          `SELECT n.id FROM ${t.cards} c ${deckJoin}
           WHERE c.user_id = ? AND c.suspended = 0 ${deckWhere}
           GROUP BY n.id HAVING ${this.struggling}
           ORDER BY SUM(c.lapses) DESC, MIN(CASE WHEN c.state != 0 THEN c.stability END), n.id LIMIT ?`,
        )
        .bind(this.userId, ...deckVal, since, HARDEST_MAX),
    ]);
    const rows = <T>(r: { results?: unknown[] } | undefined) => (r?.results ?? []) as T[];

    // Activity per local day.
    const byDate = new Map<string, DayActivity>();
    for (const s of rows<DayActivity & { slot: number }>(slots)) {
      const date = formatLocal(s.slot * SLOT_MS, tz).slice(0, 10);
      const a = byDate.get(date) ?? { reviews: 0, again: 0, early: 0 };
      a.reviews += s.reviews;
      a.again += s.again;
      a.early += s.early;
      byDate.set(date, a);
    }
    const studied = (date: string) => {
      const a = byDate.get(date);
      return !!a && a.reviews + a.early > 0;
    };
    const window = Array.from({ length: days }, (_, i) => {
      const date = dateAt(i + 1 - days);
      return { date, ...(byDate.get(date) ?? { reviews: 0, again: 0, early: 0 }) };
    });
    // Current run: consecutive study days ending today, or yesterday when today has none yet.
    let streak = 0;
    for (let i = studied(today) ? 0 : 1; i <= STREAK_LOOKBACK_DAYS && studied(dateAt(-i)); i++) streak++;
    const sum = (k: keyof DayActivity) => window.reduce((a, x) => a + x[k], 0);

    const binsBy = new Map<string, ReturnType<typeof emptyBins>>();
    for (const b of rows<{ direction: string; rev: number; bin: number; n: number }>(bins)) {
      let e = binsBy.get(b.direction);
      if (!e) binsBy.set(b.direction, (e = emptyBins()));
      e[b.rev ? "review" : "learning"][b.bin] = b.n;
    }
    const noReviews: RetentionCounts = { reviews: 0, passed: 0, reviews_verified: 0, passed_verified: 0, early: 0 };
    const ret = new Map(rows<RetentionCounts & { direction: string }>(retention).map((r) => [r.direction, r]));
    type CardCounts = Record<"cards" | "new" | "learning" | "review" | "suspended" | "stable" | "lapses", number>;
    const cardsBy = new Map(rows<CardCounts & { direction: string }>(cards).map((c) => [c.direction, c]));
    const noCards: CardCounts = { cards: 0, new: 0, learning: 0, review: 0, suspended: 0, stable: 0, lapses: 0 };
    const by_direction = [...new Set([...cardsBy.keys(), ...ret.keys()])].sort().map((direction) => ({
      ...noCards,
      ...cardsBy.get(direction),
      ...noReviews,
      ...ret.get(direction),
      direction,
      stability_bins: binsBy.get(direction) ?? emptyBins(),
    }));
    const total = (k: keyof RetentionCounts) => by_direction.reduce((a, x) => a + x[k], 0);
    return {
      deck: opts.deck ?? null,
      tz,
      today,
      window_days: days,
      since: new Date(since).toISOString(),
      /** The chance of recall the schedule aims for at each review (ts-fsrs default). */
      target_retention: TARGET_RETENTION,
      stable_days: STABLE_DAYS,
      /** Stability bin edges in days (log scale, 1 d … 1 y); see by_direction[].stability_bins. */
      stability_edges: edges,
      activity: {
        days: window,
        reviews: sum("reviews"),
        again: sum("again"),
        early: sum("early"),
        studied_days: window.filter((x) => x.reviews + x.early > 0).length,
        streak_days: streak,
        studied_today: studied(today),
        by_source: Object.fromEntries(
          rows<{ source: string; reviews: number }>(sources).map((s) => [s.source, s.reviews]),
        ),
      },
      retention: {
        reviews: total("reviews"),
        passed: total("passed"),
        reviews_verified: total("reviews_verified"),
        passed_verified: total("passed_verified"),
        early: total("early"),
      },
      by_direction,
      hardest: await this.presentNotes(rows<{ id: string }>(hardest).map((r) => r.id)),
    };
  }
}

interface DeckRow {
  id: string;
  name: string;
  default_directions: string | null;
  basic_directions: string | null;
}

function deckInfo<D extends string>(d: DeckRow): DeckInfo<D> {
  return {
    ...d,
    default_directions: parseJson<D[] | null>(d.default_directions, null),
    basic_directions: parseJson<BasicDirection[] | null>(d.basic_directions, null),
  };
}

// ---------- session_end result shapes ----------

/** A planned add_words / add_basic entry (status created|exists|updated|merged|ambiguous). */
interface PlannedEntry {
  status: string;
  note_id: string | null;
  cards?: unknown[];
  planned?: unknown;
  [k: string]: unknown;
}

const DRY_STATUS: Record<string, string> = {
  created: "would_create",
  exists: "duplicate",
  updated: "would_update",
  merged: "would_merge",
};

/** Faces of a created note for the compact result: no meaning, deck or cards. */
function noteHead(n: Record<string, unknown>) {
  const { meaning: _m, deck: _d, via: _v, cards: _c, ...rest } = n;
  return rest;
}

/** add_words / add_basic entries that didn't simply create a note (those are in notes_created). */
function notableEntries(list: readonly PlannedEntry[]) {
  return list.flatMap(({ planned: _, cards, ...o }, index) =>
    o.status === "created" ? [] : [{ index, ...o, ...(cards?.length ? { cards } : {}) }],
  );
}

/**
 * session_end's default result (verbose: false), made from the full one: summary, progress,
 * problems and what was created, without the per-review blocks. `fuzzy` lists the reviews
 * matched by sound only or with another article/pos, `deck_mismatch` those found in another
 * deck; `nudge_problems` the nudges that matched no card or were skipped.
 */
export function compactSessionEnd(full: {
  reviews: Record<string, unknown>[];
  notes_created: Record<string, unknown>[];
  add_words: readonly PlannedEntry[];
  add_basic: readonly PlannedEntry[];
  nudges?: Record<string, unknown>[];
  nudge_problems?: EntryProblem[];
  [k: string]: unknown;
}) {
  const { reviews, notes_created, add_words, add_basic, nudges, nudge_problems, ...rest } = full;
  const loose = (r: Record<string, unknown>) =>
    Object.keys(r).filter((k) => k === "fuzzy" || k.startsWith("matched_") || /^(?!deck_).+_mismatch$/.test(k));
  const fuzzy = reviews
    .filter((r) => loose(r).length)
    .map((r) => ({
      index: r.index,
      note_id: r.note_id,
      direction: r.direction,
      ...Object.fromEntries(loose(r).map((k) => [k, r[k]])),
    }));
  const deckMismatch = reviews
    .filter((r) => r.deck_mismatch)
    .map((r) => ({ index: r.index, note_id: r.note_id, ...(r.deck_mismatch as object) }));
  const nudgeProblems = [
    ...(nudge_problems ?? []),
    ...(nudges ?? [])
      .filter((x) => "skipped" in x)
      .map((x) => ({ index: x.index, status: "skipped", card_id: x.card_id, reason: x.skipped })),
  ];
  const words = notableEntries(add_words);
  const basics = notableEntries(add_basic);
  return {
    ...rest,
    ...(fuzzy.length ? { fuzzy } : {}),
    ...(deckMismatch.length ? { deck_mismatch: deckMismatch } : {}),
    notes_created: notes_created.map(noteHead),
    ...(words.length ? { add_words: words } : {}),
    ...(basics.length ? { add_basic: basics } : {}),
    ...(nudgeProblems.length ? { nudge_problems: nudgeProblems } : {}),
  };
}

/** One resolved review, as a language store describes it for a dry run. */
export interface DryReview {
  index: number;
  note_id: string;
  card_id: string;
  direction: string;
  faces: Record<string, unknown>;
  /** The note doesn't exist yet: created by this review or by add_words/add_basic. */
  newNote: false | "review" | "add_words" | "add_basic";
  cardCreated: boolean;
  flags?: Record<string, unknown>;
}

/**
 * session_end dry_run: what the call would do, nothing written. Per review: matched (with the
 * existing note and card), would_create (the note it would create) or the problem status (details
 * in problems); per add_words/add_basic entry: would_create | duplicate | would_update |
 * would_merge | ambiguous; nudges as planned. Ids of notes and cards that don't exist yet are left out.
 */
export function dryRunSessionEnd(o: {
  sessionId: string;
  summary: unknown;
  reviews: DryReview[];
  problems: EntryProblem[];
  furiganaProblems?: unknown[];
  notesCreated: (Record<string, unknown> & { note_id: string })[];
  addWords: readonly PlannedEntry[];
  addBasic: readonly PlannedEntry[];
  nudges: { nudges: Record<string, unknown>[]; problems: EntryProblem[] };
}) {
  const created = new Map(o.notesCreated.map((n) => [n.note_id, n]));
  const reviews: Record<string, unknown>[] = o.reviews.map((r) => {
    if (r.newNote === "review") {
      const { note_id: _, via: _v, ...note } = (created.get(r.note_id) ?? {}) as Record<string, unknown>;
      return { index: r.index, status: "would_create", direction: r.direction, note, ...r.flags };
    }
    return {
      index: r.index,
      status: "matched",
      ...(r.newNote ? { new_note: r.newNote } : { note_id: r.note_id }),
      ...(r.cardCreated || r.newNote ? { new_card: true } : { card_id: r.card_id }),
      direction: r.direction,
      ...r.faces,
      ...r.flags,
    };
  });
  for (const p of o.problems) reviews.push({ index: p.index, status: p.status });
  reviews.sort((a, b) => (a.index as number) - (b.index as number));
  const entries = (list: readonly PlannedEntry[]) =>
    list.map(({ planned: _, note_id, cards, ...e }, index) => ({
      index,
      ...e,
      status: DRY_STATUS[e.status] ?? e.status,
      ...(e.status === "created" ? {} : { note_id }),
      ...(cards?.length ? { cards } : {}),
    }));
  return {
    dry_run: true,
    note: "Nothing was written. Send the same call without dry_run to apply it.",
    session_id: o.sessionId,
    summary: o.summary,
    reviews,
    problems: o.problems,
    ...(o.furiganaProblems?.length ? { furigana_problems: o.furiganaProblems } : {}),
    add_words: entries(o.addWords),
    add_basic: entries(o.addBasic),
    ...(o.nudges.nudges.length ? { nudges: o.nudges.nudges.map(({ before: _, ...n }) => n) } : {}),
    ...(o.nudges.problems.length ? { nudge_problems: o.nudges.problems } : {}),
  };
}

/** The nudges' share of session_end's summary: applied, and entries skipped or unmatched. */
export function nudgeOutcome(n: { nudges: Record<string, unknown>[]; problems: EntryProblem[] }) {
  const skipped = n.nudges.filter((x) => "skipped" in x).length;
  return { applied: n.nudges.length - skipped, problems: n.problems.length + skipped };
}

/** Compared without case, width or furigana markup ({今日|きょう} → 今日). */
const refText = (v: unknown) =>
  typeof v === "string"
    ? v
        .normalize("NFKC")
        .replace(/\{([^|}]*)(\|[^}]*)?\}/g, "$1")
        .trim()
        .toLowerCase()
    : null;
const REF_CONTEXT = new Set(["deck", "direction", "action", "weight", "reason"]);

/**
 * A note_ref against the notes a session_end creates (face fields as in its notes_created): every
 * face the ref gives must equal the note's (front_contains / back_contains: contained); exactly
 * one note must match.
 */
function matchCreated(ref: Record<string, unknown>, created: readonly Record<string, unknown>[]) {
  const keys = Object.keys(ref).filter((k) => !REF_CONTEXT.has(k) && refText(ref[k]));
  if (!keys.length) return null;
  const hits = created.filter((n) =>
    keys.every((k) => {
      const want = refText(ref[k])!;
      const contains = /^(front|back)_contains$/.exec(k);
      const have = refText(n[contains ? k.replace("_contains", "") : k]);
      return have != null && (contains ? have.includes(want) : have === want);
    }),
  );
  return hits.length === 1 ? (hits[0]!.note_id as string) : null;
}
