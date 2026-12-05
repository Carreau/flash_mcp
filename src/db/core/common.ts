import { type SchedState, type RatingName, STATE_NAMES } from "../../model/scheduler";
import { type BasicDirection, BASIC_DIRECTIONS, DEFAULT_BASIC_DIRECTIONS } from "../../model/directions";
import { type LanguageSchema } from "../schema";

// Types, constants and small helpers shared by the store's layers.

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

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const DEFAULT_SIBLING_GAP = 6 * HOUR;
/** A card whose stability reaches this many days counts as stable in progress reports. */
export const STABLE_DAYS = 21;
/** Stats page: log-scale stability bins between 1 day and 1 year (plus one below, one above). */
export const STAB_BINS = 10;
/** Stats page: how far back the run of study days is counted. */
export const STREAK_LOOKBACK_DAYS = 366;
/** Stats page: review times are grouped in 15-minute slots before being mapped to local days. */
export const SLOT_MS = 900_000;
export const HARDEST_MAX = 10;
/** ts-fsrs default request_retention (the scheduler doesn't override it). */
export const TARGET_RETENTION = 0.9;
/** Sessions without session_end older than this are auto-closed by session_start. */
export const OPEN_SESSION_MAX = 12 * HOUR;

/** Daily new-note budget (per user and language, in user_settings.new_cards.<language>). */
export interface NewCardSettings {
  /** New notes to introduce per local day. */
  new_per_day: number;
  /** Floor: the budget under a review backlog, and the slots kept for new notes in every get_due batch. */
  new_min: number;
  /** Staged directions: words whose next direction may open per local day. */
  unlocks_per_day: number;
}
export const DEFAULT_NEW_CARDS: NewCardSettings = { new_per_day: 8, new_min: 3, unlocks_per_day: 5 };
/** Typical daily load (scheduling reviews per studied day) with no history in the window. */
export const DEFAULT_DAILY_LOAD = 20;
/** The typical daily load is never taken below this (a few light days don't make a backlog). */
export const MIN_DAILY_LOAD = 10;
/** Days of history behind the typical daily load. */
export const LOAD_WINDOW_DAYS = 14;
/** Due reviews above this multiple of the typical daily load shrink the budget to new_min. */
export const BACKLOG_FACTOR = 2;
/** Easy pushes the note's other cards by this share of what an Easy (new card) / Good (started card) would give. */
export const SIBLING_PUSH_WEIGHT = 0.5;
export const SIBLING_PUSH_REASON = "sibling rated easy";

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
export const NEW_ORDERS = ["oldest", "newest", "random"] as const;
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
export interface PendingRow {
  id: string;
  card_id: string;
  answer: string | null;
  answered_at: number;
  source: string;
}

/** A measured time from the client, or null. */
/** How the question was asked (review_log.asked_via); anything else is not recorded. */
export const validVia = (v: unknown) => (v === "heard" || v === "read" || v === "both" ? v : null);
export const validMs = (ms: unknown) => (typeof ms === "number" && Number.isInteger(ms) && ms >= 0 ? ms : null);

/** What a rating batch reads up front (ratingReadQuery), shared by rate, planRatings and planSiblingPushes. */
export interface RatingContext<D extends string> {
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
export interface RateResult<D extends string = string> {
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
export function clientId(v: unknown, field = "review_id"): string | undefined {
  if (v == null || v === "") return undefined;
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s.length !== 36 || !CLIENT_ID.test(s)) throw new UserError(`${field} must be a UUID (got ${JSON.stringify(v)})`);
  return s;
}

/** Sort orders of the cards browser (browseNotes). */
export const BROWSE_SORTS = ["due", "last_reviewed", "weakest", "strongest", "lapses", "added", "alpha"] as const;
export type BrowseSort = (typeof BROWSE_SORTS)[number];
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
export type NudgeFlags = { note_id?: string; fuzzy?: boolean; deck_mismatch?: boolean };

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
export const PENDING_OLD_DAYS = 3;
export function lessonText(v: string | null | undefined, field: string) {
  const s = clean(v);
  if (s && s.length > LESSON_MAX) throw new UserError(`${field} is too long (max ${LESSON_MAX} characters)`);
  return s;
}

/**
 * Lesson text with what an append adds: nothing already written is lost. A text that repeats the
 * stored one (a corrected full note) replaces it.
 */
export function joinLessonText(old: string | null, added: string | null) {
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
export const STALE_DAYS = 7;
/** A topic is done when this share of its words is known by ear and in production. */
export const TOPIC_DONE_PCT = 80;
/** Staged directions: notes whose next direction is opened per day (outside the new-note budget). */
export const UNLOCKS_PER_DAY = DEFAULT_NEW_CARDS.unlocks_per_day;
/** Topic summary: a direction counts as known once its card's stability reaches this many days. */
export const TOPIC_KNOWN_DAYS = 7;
/** A word stays "new" until it was reviewed or seen in this many different lessons (teacher, 3 Dec). */
export const NEW_UNTIL_LESSONS = 2;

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
  /** Only cards in review whose stability is at least this many days (the app's fast mode). */
  min_stability?: number;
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
export function stableJson(v: unknown): string {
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

export async function sha256Hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How a study session was closed, for the agent. */
export function endedBy(closedBy: string | null) {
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

export const zeros = (n: number) => Array.from({ length: n }, () => 0);

/** Reviews of one local day on the Stats page (scheduled, of which "again", and early). */
export interface DayActivity {
  reviews: number;
  again: number;
  early: number;
}

/** Scheduled reviews and how many passed (not "again"), all and verified only; early answers apart. */
export interface RetentionCounts {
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

export function pickState(s: SchedState): SchedState {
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
export function nudgeView(s: SchedState, suspended: number) {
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

export interface DeckRow {
  id: string;
  name: string;
  default_directions: string | null;
  basic_directions: string | null;
}

export function deckInfo<D extends string>(d: DeckRow): DeckInfo<D> {
  return {
    ...d,
    default_directions: parseJson<D[] | null>(d.default_directions, null),
    basic_directions: parseJson<BasicDirection[] | null>(d.basic_directions, null),
  };
}
