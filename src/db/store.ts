import {
  ALL_DIRECTIONS,
  type AskMode,
  DEFAULT_WORD_DIRECTIONS,
  type Direction,
  type NoteType,
  type Prompt,
  activeDirections,
  answerSpec,
  groupPrompts,
  splitDirection,
  isApplicable,
  isDirectionForType,
  planCards,
} from "../model/directions";
import { csvObjects, splitTags } from "../model/csv";
import {
  badReadings,
  bareBases,
  displayText,
  hasMarkup,
  isKana,
  kanaKey,
  mapSpans,
  spanMarkup,
  normalizeBars,
  parseMarkup,
  plainText,
  rubySpans,
  unmarkedKanji,
  type RubySpan,
  type Span,
} from "../model/furigana";
import { NoteIndex, lookupKeys, matchContains, normJa } from "../model/match";
import {
  RATINGS,
  RATING_NAMES,
  type RatingName,
  STATE_NAMES,
  type SchedState,
  type ScheduleInput,
  emptyState,
  retrievability,
} from "../model/scheduler";
import { FALLBACK_TZ } from "../model/time";
import {
  type BrowseOptions,
  type CoreCardRow,
  type DeckInfo as CoreDeckInfo,
  FIELD_MAX,
  type ReviewSource,
  type ScheduleArg,
  type SeenResolution,
  type SqlPart,
  StoreCore,
  UserError,
  clean,
  dedupe,
  groupBy,
  intervalDays,
  iso,
  parseJson,
  round2,
  uniqueMessage as coreUniqueMessage,
  type EntryProblem,
  activeCardDirections,
  type NudgeInput,
  type NudgeNoteMatch,
  type NewToday,
  type NewCardSettings,
  dryRunSessionEnd,
  nudgeOutcome,
  basicDirections,
  newBasicDirections,
  NEW_ORDERS,
  type NewOrder,
} from "./core";
import type { TeachingInput } from "./teaching";
import { JA_SCHEMA } from "./schema";
import { type NoteFieldUpdate, type NoteInsert, type Writes as CoreWrites } from "./writes";

// The Japanese store: the language-neutral StoreCore (src/db/core.ts) on the ja tables,
// plus the Japanese note model (kanji/kana/meaning faces, directions, furigana, content
// matching, prompts). See docs/store-core.md.

export { FIELD_MAX, UserError } from "./core";
export type OnConflict = "skip" | "update" | "merge";
type Writes = CoreWrites<NoteInsert, NoteFieldUpdate>;

/** Per-user settings (user_settings table). */
export interface Settings {
  /** A furigana span hides its reading once the word's kanji>kana card is in review with at least this stability. */
  furigana_known_days: number;
}
const DEFAULT_SETTINGS: Settings = { furigana_known_days: 7 };

/** A furigana span that couldn't be resolved at write time (kept as written). */
export interface FuriganaProblem {
  field: string;
  text: string;
  status: "no_word" | "ambiguous" | "reading_not_kana" | "ambiguous_link" | "unknown_link";
  reason: string;
  candidates?: { note_id: string; kanji: string | null; kana: string | null; meaning: string | null }[];
}

/** Text fields that may carry furigana markup. */
const MARKUP_FIELDS = ["front", "back", "notes", "trap"] as const;
const MARKUP_EXTRA = ["example", "alt_backs", "alt_fronts"] as const;

/** A furigana span of a note, with the field it was written in (extra.example, extra.alt_backs[0]…). */
type FieldSpan = Span & { field: string };

/**
 * A word linked from a note's markup: the span's target is `word ?? base` (a word note's kanji).
 * note_id is null when no word note has that kanji, or when several fit (then `candidates`).
 */
interface NoteLink {
  base: string;
  reading: string | null;
  word: string | null;
  note_id: string | null;
  kana: string | null;
  meaning: string | null;
  field: string;
  candidates?: string[];
}

interface LinkWord {
  id: string;
  kanji: string;
  kana: string | null;
  meaning: string | null;
}

/** Every span in a note's marked-up fields (front, back, notes, trap, extra.example / alt_backs / alt_fronts). */
function noteSpans(n: Record<string, unknown>): FieldSpan[] {
  const out: FieldSpan[] = [];
  const add = (field: string, v: unknown) => {
    if (typeof v !== "string" || !v.includes("{")) return;
    for (const x of parseMarkup(normalizeBars(v))) if ("base" in x && (x.word ?? x.base)) out.push({ ...x, field });
  };
  for (const k of MARKUP_FIELDS) add(k, n[k]);
  const ex = typeof n.extra === "string" ? parseJson<unknown>(n.extra, null) : n.extra;
  if (ex && typeof ex === "object") {
    for (const k of MARKUP_EXTRA) {
      const v = (ex as Record<string, unknown>)[k];
      if (Array.isArray(v)) v.forEach((s, i) => add(`extra.${k}[${i}]`, s));
      else add(`extra.${k}`, v);
    }
  }
  return out;
}

/**
 * The words a note's spans link to, one entry per distinct word note (or missing / ambiguous
 * target), in order of first appearance; links to the note itself are left out. With several
 * notes sharing the kanji, the reading picks one: the exact kana, else the kana it starts with
 * (conjugations: {行|い|行く}).
 */
function noteLinks(spans: readonly FieldSpan[], words: readonly LinkWord[], selfId?: string): NoteLink[] {
  const byKanji = groupBy(words, (w) => w.kanji);
  const out = new Map<string, NoteLink>();
  for (const x of spans) {
    const target = x.word ?? x.base;
    const list = byKanji.get(target) ?? [];
    let note: LinkWord | null = list.length === 1 ? list[0]! : null;
    let candidates: LinkWord[] | undefined;
    if (list.length > 1) {
      const r = x.reading ? kanaKey(x.reading) : null;
      const exact = r ? list.filter((w) => w.kana && kanaKey(w.kana) === r) : [];
      const fit = exact.length ? exact : r ? list.filter((w) => w.kana && kanaKey(w.kana).startsWith(r)) : [];
      if (fit.length === 1) note = fit[0]!;
      else candidates = fit.length ? fit : list;
    }
    if (note && note.id === selfId) continue;
    const key = note ? note.id : `?${target}`;
    if (out.has(key)) continue;
    out.set(key, {
      base: x.base,
      reading: x.reading,
      word: x.word ?? null,
      note_id: note?.id ?? null,
      kana: note?.kana ?? null,
      meaning: note?.meaning ?? null,
      field: x.field,
      ...(candidates ? { candidates: candidates.map((c) => c.id) } : {}),
    });
  }
  return [...out.values()];
}

/** A link whose target has no word note at all (ambiguous ones do have notes). */
const isMissing = (l: NoteLink) => l.note_id === null && !l.candidates;

interface NoteRow {
  id: string;
  deck_id: string;
  type: NoteType;
  kanji: string | null;
  kana: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
  enabled_directions: string;
  notes: string | null;
  extra: string | null;
  external_id: string | null;
  trap: string | null;
  created_at: number;
  updated_at: number;
}
type NoteWithDeck = NoteRow & { deck_name: string };

type CardRow = CoreCardRow<Direction>;
type DeckInfo = CoreDeckInfo<Direction>;

export interface WordInput {
  kanji?: string | null;
  kana: string;
  meaning: string;
  notes?: string | null;
  tags?: string[];
  directions?: Direction[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  /** Short pitfall shown after the answer, e.g. "午 noon, not 牛 cow". */
  trap?: string | null;
  /** Initial schedule for the created cards (imported history). */
  schedule?: ScheduleInput | null;
}

export interface BasicInput {
  front: string;
  back: string;
  /** Other correct answers for the back (stored as extra.alt_backs). */
  accept?: string[] | null;
  reversible?: boolean;
  /** Directions for a new note (front>back / back>front); overrides reversible and the deck default. */
  directions?: string[] | null;
  schedule?: ScheduleInput | null;
  notes?: string | null;
  tags?: string[];
  extra?: Record<string, unknown> | null;
  external_id?: string | null;
  trap?: string | null;
}

export interface NoteUpdate {
  deck?: string;
  kanji?: string | null;
  kana?: string | null;
  meaning?: string | null;
  front?: string | null;
  back?: string | null;
  notes?: string | null;
  extra?: Record<string, unknown> | null;
  trap?: string | null;
  /** Other correct answers for a basic note's back (merged into extra.alt_backs). */
  accept?: string[] | null;
  /** Merged into the note's tags, unless replace_tags is true. */
  tags?: string[];
  replace_tags?: boolean;
  remove_tags?: string[];
}

/** A session_end review: by card_id, or by content (word kanji?/kana, basic front). */
interface SessionReviewInput {
  card_id?: string;
  deck?: string;
  kanji?: string | null;
  kana?: string;
  meaning?: string;
  front?: string;
  back?: string;
  /** A basic note whose front / back contains this text (plain text, case and spaces ignored). */
  front_contains?: string;
  back_contains?: string;
  direction?: Direction;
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
}

/** session_end `seen`: a word that came up in the lesson (not rated); a plain string is kana or kanji. */
export interface SeenInput {
  kanji?: string | null;
  kana?: string | null;
  meaning?: string | null;
  deck?: string | null;
  at?: string | number;
}

/** session_end's body (Store.sessionEnd / sessionEndDryRun). */
export interface SessionEndInput extends TeachingInput {
  /** Nudges applied in the same batch (see nudge_cards). */
  nudges?: NudgeInput[];
  /** The teacher's notes for the next lessons (see LessonInput). */
  lesson_note?: string | null;
  next_steps?: string | null;
  reviews?: SessionReviewInput[];
  add_words?: (WordInput & { deck?: string })[];
  add_basic?: (BasicInput & { deck?: string })[];
  deck?: string;
  on_conflict?: OnConflict;
  source?: ReviewSource;
  tz?: string;
  /** Apply this batch to a session already closed by session_end (exact duplicate reviews are skipped). */
  append?: boolean;
  /** Words seen in the lesson without a rating (see planSeen). */
  seen?: (SeenInput | string)[];
}

export interface BulkRow {
  deck?: string;
  kanji?: string | null;
  kana?: string | null;
  meaning?: string | null;
  notes?: string | null;
  tags?: string[] | string;
  trap?: string | null;
  front?: string | null;
  back?: string | null;
  /** Word or basic directions for this row (else the deck's defaults / front>back). */
  directions?: string[] | string | null;
  /** Other correct backs (basic rows); in CSV separated by ; or |. */
  accept?: string[] | string | null;
  /** Initial schedule for the row's new cards (another tool's history); in CSV a JSON object. */
  schedule?: ScheduleArg | string | null;
}

/** kanji/kana are stored NFKC-normalised (half-width kana, compatibility kanji). */
const cleanJa = (v: string | null | undefined) => clean(v)?.normalize("NFKC") ?? null;
const wordKey = (kanji: string | null | undefined, kana: string | null | undefined) =>
  `${normJa(kanji)}\t${normJa(kana)}`;
/** Basic notes compare without furigana markup: {今日|きょう}は == 今日は. */
const basicKey = (front: string | null | undefined, back: string | null | undefined) =>
  `${normJa(front == null ? front : plainText(front))}\t${normJa(back == null ? back : plainText(back))}`;

/** A `seen` entry as an object (a plain string is kanji when it has any, else kana). */
function seenQuery(x: SeenInput | string): SeenInput {
  if (typeof x !== "string") return x;
  return /[㐀-鿿豈-﫿々]/.test(x) ? { kanji: x } : { kana: x };
}

function brief(n: {
  id: string;
  type: NoteType;
  kanji: string | null;
  kana: string | null;
  meaning: string | null;
  front: string | null;
  back?: string | null;
  deck_name?: string;
}) {
  return n.type === "word"
    ? { note_id: n.id, kanji: n.kanji, kana: n.kana, meaning: n.meaning, deck: n.deck_name }
    : { note_id: n.id, front: n.front, back: n.back ?? null, deck: n.deck_name };
}

/**
 * The Japanese store. Every query goes through here and is scoped to one user.
 * Language-neutral tools (rate, gradeLater, setSchedule, markFeedbackSeen, listDecks,
 * stats) are inherited from StoreCore.
 */
export class Store extends StoreCore<Direction, NoteInsert, NoteFieldUpdate> {
  constructor(db: D1Database, userId: string, clock: () => number = Date.now, defaultTz: string = FALLBACK_TZ) {
    super(db, userId, clock, defaultTz, JA_SCHEMA);
  }

  // ---------- settings ----------

  async getSettings(): Promise<Settings & NewCardSettings> {
    return this.settingsFrom(await this.userSettings());
  }

  private settingsFrom(all: Record<string, unknown>): Settings & NewCardSettings {
    const d = all.furigana_known_days;
    return {
      furigana_known_days: typeof d === "number" ? d : DEFAULT_SETTINGS.furigana_known_days,
      ...this.newCardSettingsFrom(all),
    };
  }

  /** Change furigana_known_days and/or the daily new-note budget (new_per_day, new_min; see updateNewCardSettings). */
  async updateSettings(patch: Partial<Settings & NewCardSettings>) {
    if (patch.furigana_known_days !== undefined) {
      const d = Number(patch.furigana_known_days);
      if (!Number.isFinite(d) || d < 0 || d > 3650)
        throw new UserError("furigana_known_days must be between 0 and 3650");
    }
    if (patch.new_per_day !== undefined || patch.new_min !== undefined)
      await this.updateNewCardSettings({ new_per_day: patch.new_per_day, new_min: patch.new_min });
    if (patch.furigana_known_days !== undefined)
      await this.patchUserSettings({ furigana_known_days: Number(patch.furigana_known_days) });
    return this.getSettings();
  }

  // ---------- furigana ----------

  /**
   * Resolve furigana spans in the text fields of `items` (front, back, notes, trap,
   * extra.example / alt_backs / alt_fronts); full-width bars become |. Words added in the same
   * call (`pending`) count as word notes too. Returns copies; problems are reported per item.
   * - bare {漢字}: exactly one word note with that kanji face → its reading is written in;
   *   none or several → kept bare and reported.
   * - {行|い} whose base isn't itself a word's kanji: linked to the word it conjugates,
   *   {行|い|行く}, when exactly one word's kanji is the base + kana (okurigana) and its kana
   *   starts with the reading; several → reported (ambiguous_link), none → left alone.
   * - explicit links {行|い|行く} to a kanji no word note has → reported (unknown_link).
   */
  private async resolveFurigana<T extends object>(
    items: readonly T[],
    pending: ReadonlyArray<{ kanji?: string | null; kana?: string | null }> = [],
  ): Promise<{ items: T[]; problems: FuriganaProblem[][] }> {
    type Loc = { obj: Record<string, unknown>; key: string; label: string };
    type Cand = { note_id: string; kanji: string; kana: string | null; meaning: string | null };
    const copies = items.map((it) => {
      const c = { ...(it as Record<string, unknown>) };
      if (c.extra && typeof c.extra === "object") c.extra = { ...(c.extra as Record<string, unknown>) };
      return c;
    });
    const locs: Loc[][] = copies.map((c) => {
      const out: Loc[] = [];
      for (const k of MARKUP_FIELDS) if (typeof c[k] === "string") out.push({ obj: c, key: k, label: k });
      const ex = c.extra as Record<string, unknown> | null | undefined;
      if (ex) {
        for (const k of MARKUP_EXTRA) {
          if (typeof ex[k] === "string") out.push({ obj: ex, key: k, label: `extra.${k}` });
          else if (Array.isArray(ex[k])) {
            ex[k] = [...(ex[k] as unknown[])];
            (ex[k] as unknown[]).forEach(
              (v, i) =>
                typeof v === "string" && out.push({ obj: ex[k] as never, key: String(i), label: `extra.${k}[${i}]` }),
            );
          }
        }
      }
      return out;
    });
    const problems: FuriganaProblem[][] = copies.map(() => []);
    // Every span base and link: word notes whose kanji starts with one of them.
    const keys = new Set<string>();
    for (const l of locs.flat()) {
      const text = normalizeBars(l.obj[l.key] as string);
      l.obj[l.key] = text;
      for (const x of parseMarkup(text)) if ("base" in x) keys.add(x.word ?? x.base);
    }
    const byKanji = new Map<string, Cand[]>();
    const words: Cand[] = [];
    const addWord = (w: Cand) => {
      words.push(w);
      byKanji.set(w.kanji, [...(byKanji.get(w.kanji) ?? []), w]);
    };
    if (keys.size) {
      const { results } = await this.db
        .prepare(
          `SELECT DISTINCT n.id, n.kanji, n.kana, n.meaning FROM ${this.t.notes} n JOIN json_each(?) j ON substr(n.kanji, 1, length(j.value)) = j.value
           WHERE n.user_id = ? AND n.type = 'word' AND n.kanji IS NOT NULL`,
        )
        .bind(JSON.stringify([...keys]), this.userId)
        .all<{ id: string; kanji: string; kana: string | null; meaning: string | null }>();
      for (const r of results) addWord({ note_id: r.id, kanji: r.kanji, kana: r.kana, meaning: r.meaning });
      for (const p of pending) {
        const k = cleanJa(p.kanji);
        if (!k || ![...keys].some((b) => k.startsWith(b))) continue;
        if ((byKanji.get(k) ?? []).some((x) => x.kana === cleanJa(p.kana))) continue;
        addWord({ note_id: "(added in this call)", kanji: k, kana: cleanJa(p.kana), meaning: null });
      }
    }
    const readings = new Map<string, string>();
    for (const [k, list] of byKanji) if (list.length === 1 && list[0]!.kana) readings.set(k, list[0]!.kana);
    /** Words a {base|reading} span conjugates: base + okurigana, kana starting with the reading. */
    const linkCandidates = (base: string, reading: string) =>
      words.filter((w) => {
        const rest = w.kanji.slice(base.length);
        return (
          w.kanji.startsWith(base) && !!rest && isKana(rest) && !!w.kana && kanaKey(w.kana).startsWith(kanaKey(reading))
        );
      });
    locs.forEach((list, i) => {
      for (const l of list) {
        const text = l.obj[l.key] as string;
        const segs = parseMarkup(text).filter((x) => "base" in x);
        for (const b of new Set(bareBases(text))) {
          if (readings.has(b)) continue;
          const cands = byKanji.get(b) ?? [];
          problems[i]!.push(
            cands.length
              ? {
                  field: l.label,
                  text: b,
                  status: "ambiguous",
                  reason: `several words are written ${b}; give the reading: {${b}|…}`,
                  candidates: cands,
                }
              : {
                  field: l.label,
                  text: b,
                  status: "no_word",
                  reason: `no word note with kanji ${b}; give the reading: {${b}|…} (kept without furigana)`,
                },
          );
        }
        for (const bad of badReadings(text)) {
          problems[i]!.push({
            field: l.label,
            text: `{${bad.base}|${bad.reading}}`,
            status: "reading_not_kana",
            reason: "the reading should be kana (stored as written)",
          });
        }
        // Word links: validate explicit ones, add the unambiguous ones.
        const links = new Map<string, string>();
        const reported = new Set<string>();
        for (const x of segs) {
          if (!("base" in x) || !x.reading) continue;
          const markup = `{${x.base}|${x.reading}${x.word ? `|${x.word}` : ""}}`;
          if (reported.has(markup)) continue;
          if (x.word) {
            if (byKanji.has(x.word)) continue;
            reported.add(markup);
            problems[i]!.push({
              field: l.label,
              text: markup,
              status: "unknown_link",
              reason: `no word note with kanji ${x.word} (kept as written)`,
            });
            continue;
          }
          if (byKanji.has(x.base)) continue;
          const cands = linkCandidates(x.base, x.reading);
          const kanji = [...new Set(cands.map((c) => c.kanji))];
          if (kanji.length === 1) links.set(`${x.base}\t${x.reading}`, kanji[0]!);
          else if (kanji.length > 1) {
            reported.add(markup);
            problems[i]!.push({
              field: l.label,
              text: markup,
              status: "ambiguous_link",
              reason: `several words fit; link it yourself, e.g. {${x.base}|${x.reading}|${kanji[0]}} (kept unlinked)`,
              candidates: cands,
            });
          }
        }
        const fill = (x: Span): Span => {
          const reading = x.reading ?? readings.get(x.base) ?? null;
          const word = x.word ?? (reading ? links.get(`${x.base}\t${reading}`) : undefined);
          return word ? { base: x.base, reading, word } : { base: x.base, reading };
        };
        if (segs.some((x) => "base" in x && spanMarkup(fill(x)) !== spanMarkup(x))) l.obj[l.key] = mapSpans(text, fill);
      }
    });
    return { items: copies as T[], problems };
  }

  /**
   * Furigana rendering for text fields: per field with markup, `display` (readings to show in
   * brackets) and `ruby` spans. A reading is hidden once its word note has a kanji>kana card in
   * review with stability >= furigana_known_days: the linked word ({行|い|行く} → 行く; with
   * several such notes, those whose kana starts with the reading), else a word whose kanji is
   * the span's base.
   */
  private async furiganaRenderer(texts: Iterable<string | null | undefined>, settings?: Record<string, unknown>) {
    const q = this.furiganaQuery(texts, settings ?? (await this.userSettings()));
    return q.finish(q.stmt ? await q.stmt.all() : undefined);
  }

  /**
   * furiganaRenderer as a statement for a caller's batch (null when no text has markup) and the
   * renderer built from its result. `settings`: the user_settings object (furigana_known_days).
   */
  private furiganaQuery(texts: Iterable<string | null | undefined>, settings: Record<string, unknown>) {
    const keys = new Set<string>();
    for (const t of texts)
      if (t && hasMarkup(t)) for (const x of parseMarkup(t)) if ("base" in x) keys.add(x.word ?? x.base);
    // COALESCE(n.kanji, '') matches the notes_word_unique expression, so the lookup is by index per key.
    const stmt = keys.size
      ? this.db
          .prepare(
            `SELECT n.kanji, n.kana, MAX(CASE WHEN c.state = 2 AND c.stability >= ?1 THEN 1 ELSE 0 END) AS known
             FROM (SELECT DISTINCT value FROM json_each(?3) WHERE value != '') j
             CROSS JOIN ${this.t.notes} n ON n.user_id = ?2 AND COALESCE(n.kanji, '') = j.value AND n.type = 'word'
             LEFT JOIN ${this.t.cards} c ON c.note_id = n.id AND c.direction = 'kanji>kana'
             GROUP BY n.id`,
          )
          .bind(this.settingsFrom(settings).furigana_known_days, this.userId, JSON.stringify([...keys]))
      : null;
    return { stmt, finish: (r: D1Result | undefined) => this.furiganaFrom(r) };
  }

  private furiganaFrom(r: D1Result | undefined) {
    const notes = new Map<string, { kana: string | null; known: number }[]>();
    for (const row of (r?.results ?? []) as { kanji: string; kana: string | null; known: number }[])
      notes.set(row.kanji, [...(notes.get(row.kanji) ?? []), row]);
    const known = (base: string, x: Span) => {
      const list = notes.get(x.word ?? base) ?? [];
      const reading = x.reading;
      const fit =
        x.word && reading && list.length > 1
          ? list.filter((n) => n.kana && kanaKey(n.kana).startsWith(kanaKey(reading)))
          : [];
      return (fit.length ? fit : list).some((n) => n.known);
    };
    return (fields: Record<string, string | null | undefined>) => {
      const display: Record<string, string> = {};
      const ruby: Record<string, RubySpan[]> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (!v || !hasMarkup(v)) continue;
        ruby[k] = rubySpans(v, known);
        display[k] = displayText(ruby[k]);
      }
      return Object.keys(display).length ? { display, ruby } : null;
    };
  }

  // ---------- word links ----------

  /** One statement looking up the word notes the spans link to (by kanji, index-friendly); null without spans. */
  private linkWordsQuery(spans: readonly FieldSpan[]) {
    const keys = [...new Set(spans.map((x) => x.word ?? x.base))];
    return keys.length
      ? this.db
          .prepare(
            `SELECT n.id, n.kanji, n.kana, n.meaning
             FROM (SELECT DISTINCT value FROM json_each(?2) WHERE value != '') j
             CROSS JOIN ${this.t.notes} n ON n.user_id = ?1 AND COALESCE(n.kanji, '') = j.value AND n.type = 'word'`,
          )
          .bind(this.userId, JSON.stringify(keys))
      : null;
  }

  /** The note detail page: noteHistory plus the words linked from the note's markup (`links`). */
  async noteDetail(noteId: string) {
    const note = await this.getNote(noteId);
    const spans = noteSpans(note);
    const q = this.linkWordsQuery(spans);
    const [history, words] = await Promise.all([this.reviewHistory(noteId), q ? q.all<LinkWord>() : null]);
    return { ...note, ...history, links: noteLinks(spans, words?.results ?? [], noteId) };
  }

  /**
   * Every note with furigana markup and its links (2 queries: the notes with a "{" in a marked
   * field, then their linked words). Parsing the markup needs JS, so filters by links start here.
   */
  private async linkScan() {
    const { results } = await this.db
      .prepare(
        `SELECT id, front, back, notes, trap, extra FROM ${this.t.notes} WHERE user_id = ? AND (instr(front, '{') > 0
           OR instr(back, '{') > 0 OR instr(notes, '{') > 0 OR instr(trap, '{') > 0 OR instr(substr(extra, 2), '{') > 0)`,
      )
      .bind(this.userId)
      .all<Pick<NoteRow, "id" | "front" | "back" | "notes" | "trap" | "extra">>();
    const spans = new Map(results.map((n) => [n.id, noteSpans(n)] as const));
    const q = this.linkWordsQuery([...spans.values()].flat());
    const words = q ? (await q.all<LinkWord>()).results : [];
    const out = new Map<string, NoteLink[]>();
    for (const [id, s] of spans) if (s.length) out.set(id, noteLinks(s, words, id));
    return out;
  }

  /** Notes with markup (`any`) or with a link to a word that has no note (`missing`), as a WHERE on n.id. */
  private async linkFilter(mode: "any" | "missing") {
    const scan = await this.linkScan();
    const ids = [...scan].filter(([, links]) => mode === "any" || links.some(isMissing)).map(([id]) => id);
    return { scan, part: { sql: "n.id IN (SELECT value FROM json_each(?))", vals: [JSON.stringify(ids)] } as SqlPart };
  }

  // ---------- decks ----------

  /** Decks with the default directions that actually apply (the built-in ones when the deck has none). */
  override async listDecks() {
    return (await super.listDecks()).map((d) => ({
      ...d,
      default_directions: d.default_directions ?? [...DEFAULT_WORD_DIRECTIONS],
      ...(d.default_directions == null ? { default_directions_source: "built-in default" } : {}),
    }));
  }

  async createDeck(
    name: string,
    description?: string | null,
    defaultDirections?: Direction[] | null,
    basicDirs?: string[] | null,
  ) {
    name = name.trim();
    if (!name) throw new UserError("Deck name is empty");
    if (defaultDirections) this.wordDirections(defaultDirections);
    const basic = basicDirs ? basicDirections(basicDirs) : null;
    const id = this.id();
    await this.db
      .prepare(
        `INSERT INTO ${this.t.decks} (id, user_id, name, description, default_directions, basic_directions, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO NOTHING`,
      )
      .bind(
        id,
        this.userId,
        name,
        description ?? null,
        defaultDirections ? JSON.stringify(defaultDirections) : null,
        basic ? JSON.stringify(basic) : null,
        this.clock(),
      )
      .run();
    return this.getDeck(name);
  }

  /**
   * Change a deck's description / default directions. Defaults apply to notes
   * added later; apply_to_existing also sets enabled_directions on every word
   * note in the deck and reconciles its cards (suspends, never deletes).
   */
  async updateDeck(
    name: string,
    opts: {
      default_directions?: Direction[] | null;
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
      const enabled = [...(opts.default_directions ?? deck.default_directions ?? DEFAULT_WORD_DIRECTIONS)];
      const [notes, cards] = await Promise.all([
        this.db
          .prepare(`SELECT * FROM ${this.t.notes} WHERE user_id = ? AND deck_id = ? AND type = 'word'`)
          .bind(this.userId, deck.id)
          .all<NoteRow>(),
        this.db
          .prepare(
            `SELECT c.* FROM ${this.t.cards} c JOIN ${this.t.notes} n ON n.id = c.note_id
             WHERE c.user_id = ? AND n.deck_id = ? AND n.type = 'word'`,
          )
          .bind(this.userId, deck.id)
          .all<CardRow>(),
      ]);
      const byNote = groupBy(cards.results, (c) => c.note_id);
      applied = { word_notes: notes.results.length, cards_created: 0, cards_suspended: 0, cards_reactivated: 0 };
      const enabledJson = JSON.stringify(enabled);
      for (const n of notes.results) {
        if (n.enabled_directions !== enabledJson) w.patchNote({ id: n.id, enabled_directions: enabledJson });
        const plan = this.planReconcile(w, n, enabled, byNote.get(n.id) ?? []);
        applied.cards_created += plan.create.length;
        applied.cards_suspended += plan.suspend.length;
        applied.cards_reactivated += plan.activate.length;
      }
    }
    await this.commit(w);
    const out = (await this.listDecks()).find((d) => d.id === deck.id);
    return { ...out, applied_to_existing: applied };
  }

  private checkDirection(d: string): asserts d is Direction {
    if (!(ALL_DIRECTIONS as readonly string[]).includes(d)) {
      throw new UserError(`Unknown direction "${d}". Valid: ${ALL_DIRECTIONS.join(", ")}`);
    }
  }

  private wordDirections(dirs: readonly string[]): Direction[] {
    dirs.forEach((d) => this.checkDirection(d));
    const bad = dirs.filter((d) => !isDirectionForType(d as Direction, "word"));
    if (bad.length) throw new UserError(`Not word directions: ${bad.join(", ")}`);
    return [...dirs] as Direction[];
  }

  // ---------- notes ----------

  async addWords(deckName: string, words: WordInput[], opts: { on_conflict?: OnConflict; tz?: string } = {}) {
    if (words.length > 100) throw new UserError("At most 100 words per call");
    const tz = this.tz(opts.tz);
    words.forEach((w) => {
      if (!this.parseWord(w)) throw new UserError(`Word needs kana and meaning: ${JSON.stringify(w)}`);
    });
    const furi = await this.resolveFurigana(words, words);
    const parsed = furi.items.map((x) => this.parseWord(x, tz)!);
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const onConflict = opts.on_conflict ?? "skip";
    const existing = await this.existingWords(words);
    const merge = onConflict === "merge" ? await this.mergeContext(parsed.map((p) => p.kana)) : undefined;
    const out = this.planWords(
      w,
      parsed.map((p) => ({ ...p, deck })),
      existing,
      onConflict,
      merge,
    );
    await this.commit(w);
    // note_id is null only for status "ambiguous" (on_conflict merge).
    return out.map(({ planned: _, ...r }, i) => ({
      ...r,
      note_id: r.note_id as string,
      ...(furi.problems[i]!.length ? { furigana_problems: furi.problems[i] } : {}),
    }));
  }

  private parseWord(w: WordInput, tz?: string) {
    const kana = cleanJa(w.kana);
    const meaning = clean(w.meaning);
    const kanji = cleanJa(w.kanji);
    if (!kana || !meaning) return null;
    if (w.directions) this.wordDirections(w.directions);
    const schedule = tz && w.schedule ? this.parseSchedule(w.schedule, tz) : null;
    return { input: w, kana, meaning, kanji, key: wordKey(kanji, kana), schedule };
  }

  /** Existing word notes for these (kanji, kana) pairs, keyed by normalised wordKey. */
  private async existingWords(pairs: ReadonlyArray<{ kanji?: string | null; kana?: string | null }>) {
    const keys = new Set<string>();
    for (const p of pairs) {
      for (const k of new Set([clean(p.kanji) ?? "", normJa(p.kanji)])) {
        for (const a of new Set([clean(p.kana) ?? "", normJa(p.kana)])) keys.add(`${k}\t${a}`);
      }
    }
    const map = new Map<string, { id: string; planned?: boolean }>();
    if (!keys.size) return map;
    const { results } = await this.db
      .prepare(
        `SELECT id, kanji, kana FROM ${this.t.notes}
         WHERE user_id = ? AND type = 'word' AND COALESCE(kanji, '') || char(9) || kana IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify([...keys]))
      .all<{ id: string; kanji: string | null; kana: string }>();
    for (const r of results) map.set(wordKey(r.kanji, r.kana), { id: r.id });
    return map;
  }

  /** Word notes sharing these kana, with their cards: what on_conflict "merge" may merge into. */
  private async mergeContext(kanas: readonly (string | null | undefined)[]): Promise<MergeContext> {
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.type = 'word' AND n.kana IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(lookupKeys(kanas)))
      .all<NoteWithDeck>();
    const cards = await this.cardsOfNotes(results.map((n) => n.id));
    return { index: new NoteIndex(results), notes: new Map(results.map((n) => [n.id, n])), cards, enabled: new Map() };
  }

  /**
   * Plan word inserts. Existing words (same kanji+kana): skip, update (meaning/notes/trap set,
   * extra and tags merged), or merge: switch on the requested directions (given, else the
   * deck's defaults), merge tags, set notes/trap only when empty. With merge, a kana-only word
   * also merges into the single existing note with that kana (lookup's rule); several → ambiguous.
   * The schedule is never touched.
   */
  private planWords(
    w: Writes,
    items: {
      deck: DeckInfo;
      input: WordInput;
      kanji: string | null;
      kana: string;
      meaning: string;
      key: string;
      schedule?: SchedState | null;
    }[],
    existing: Map<string, { id: string; planned?: boolean }>,
    onConflict: OnConflict,
    merge?: MergeContext,
  ) {
    const out: {
      note_id: string | null;
      kanji: string | null;
      kana: string;
      status: "created" | "exists" | "updated" | "merged" | "ambiguous";
      cards: Direction[];
      merged_into?: ReturnType<typeof brief>;
      meaning_kept?: string | null;
      candidates?: ReturnType<typeof brief>[];
      planned?: { insert: NoteInsert; cardIds: Map<Direction, string>; deck: DeckInfo };
    }[] = [];
    for (const it of items) {
      const ex = existing.get(it.key);
      if (onConflict === "merge" && merge && !ex?.planned) {
        let target = ex ? merge.notes.get(ex.id) : undefined;
        if (!target && !it.kanji) {
          const m = merge.index.matchWord({ kana: it.kana });
          if (m.status === "ambiguous") {
            out.push({
              note_id: null,
              kanji: it.kanji,
              kana: it.kana,
              status: "ambiguous",
              cards: [],
              candidates: dedupe(m.candidates.map(brief)),
            });
            continue;
          }
          if (m.status === "found") target = m.note;
        }
        if (target) {
          const requested = this.wordDirections(
            it.input.directions ?? it.deck.default_directions ?? DEFAULT_WORD_DIRECTIONS,
          );
          const enabled =
            merge.enabled.get(target.id) ?? new Set(parseJson<Direction[]>(target.enabled_directions, []));
          requested.forEach((d) => enabled.add(d));
          merge.enabled.set(target.id, enabled);
          const list = [...enabled];
          const u: NoteFieldUpdate = { id: target.id, enabled_directions: JSON.stringify(list) };
          if (!target.notes && clean(it.input.notes)) u.notes = target.notes = clean(it.input.notes);
          if (!target.trap && clean(it.input.trap)) u.trap = target.trap = clean(it.input.trap);
          w.patchNote(u);
          w.addTags(target.id, it.input.tags);
          const cards = merge.cards.get(target.id) ?? [];
          const plan = this.planReconcile(w, target, list, cards);
          // Later items merging into the same note see these cards as existing.
          for (const d of plan.create)
            cards.push({
              ...emptyState(this.clock()),
              id: "",
              note_id: target.id,
              direction: d,
              suspended: 0,
              created_at: this.clock(),
            });
          for (const c of cards) if (plan.activate.includes(c.direction)) c.suspended = 0;
          merge.cards.set(target.id, cards);
          out.push({
            note_id: target.id,
            kanji: it.kanji,
            kana: it.kana,
            status: "merged",
            cards: [...plan.create, ...plan.activate],
            merged_into: brief(target),
            ...(normMeaningLoose(target.meaning) !== normMeaningLoose(it.meaning)
              ? { meaning_kept: target.meaning }
              : {}),
          });
          continue;
        }
      }
      if (ex) {
        if (onConflict === "update" && !ex.planned) {
          const u: NoteFieldUpdate = { id: ex.id, meaning: it.meaning };
          if (it.input.notes != null) u.notes = clean(it.input.notes);
          if (it.input.trap != null) u.trap = clean(it.input.trap);
          if (it.input.extra) u.extra_merge = JSON.stringify(it.input.extra);
          w.patchNote(u);
          w.addTags(ex.id, it.input.tags);
          out.push({ note_id: ex.id, kanji: it.kanji, kana: it.kana, status: "updated", cards: [] });
        } else {
          out.push({ note_id: ex.id, kanji: it.kanji, kana: it.kana, status: "exists", cards: [] });
        }
        continue;
      }
      const enabled = this.wordDirections(it.input.directions ?? it.deck.default_directions ?? DEFAULT_WORD_DIRECTIONS);
      const n = this.planNewNote(
        w,
        it.deck,
        { type: "word", kanji: it.kanji, kana: it.kana, meaning: it.meaning },
        enabled,
        { ...it.input, schedule: it.schedule },
      );
      existing.set(it.key, { id: n.insert.id, planned: true });
      out.push({
        note_id: n.insert.id,
        kanji: it.kanji,
        kana: it.kana,
        status: "created",
        cards: [...n.cardIds.keys()],
        planned: { ...n, deck: it.deck },
      });
    }
    return out;
  }

  /** Basic notes are deduplicated on front+back without furigana markup (or external_id). */
  async addBasic(deckName: string, items: BasicInput[], opts: { tz?: string } = {}) {
    if (items.length > 100) throw new UserError("At most 100 cards per call");
    const tz = this.tz(opts.tz);
    items.forEach((b) => {
      if (!this.parseBasic(b)) throw new UserError(`Card needs front and back: ${JSON.stringify(b)}`);
    });
    const furi = await this.resolveFurigana(items.map(withAccept));
    const parsed = furi.items.map((b) => this.parseBasic(b, tz)!);
    const w = this.writes();
    const deck = this.deckResolver(w, await this.loadDecks())(deckName);
    const existing = await this.existingBasics(parsed);
    const out = this.planBasics(
      w,
      parsed.map((p) => ({ ...p, deck })),
      existing,
    );
    await this.commit(w);
    return out.map(({ planned: _, ...r }, i) => {
      const p = parsed[i]!;
      // Kanji without markup can only be answered in kanji (no kana / mixed check).
      const unmarked = [...new Set([...unmarkedKanji(p.front), ...unmarkedKanji(p.back)])];
      return {
        ...r,
        ...(furi.problems[i]!.length ? { furigana_problems: furi.problems[i] } : {}),
        ...(unmarked.length ? { unmarked_kanji: unmarked } : {}),
      };
    });
  }

  private parseBasic(b: BasicInput, tz?: string) {
    const front = clean(b.front);
    const back = clean(b.back);
    if (!front || !back) return null;
    if (b.directions) basicDirections(b.directions);
    const schedule = tz && b.schedule ? this.parseSchedule(b.schedule, tz) : null;
    return { input: b, front, back, key: basicKey(front, back), schedule };
  }

  private async existingBasics(
    items: ReadonlyArray<{ front: string; back: string; input: { external_id?: string | null } }>,
  ) {
    const map = new Map<string, { id: string }>();
    if (!items.length) return map;
    // Marked-up notes ({今日|きょう}) are compared without markup, so they are all read.
    const { results } = await this.db
      .prepare(
        `SELECT id, front, back, external_id FROM ${this.t.notes}
         WHERE user_id = ?1 AND type = 'basic'
           AND (front || char(9) || back IN (SELECT value FROM json_each(?2))
                OR external_id IN (SELECT value FROM json_each(?3))
                OR instr(front, '{') > 0 OR instr(back, '{') > 0)`,
      )
      .bind(
        this.userId,
        JSON.stringify(items.flatMap((p) => [`${p.front}\t${p.back}`, basicKey(p.front, p.back)])),
        JSON.stringify(items.map((p) => p.input.external_id).filter(Boolean)),
      )
      .all<{ id: string; front: string; back: string; external_id: string | null }>();
    for (const f of results) {
      map.set(basicKey(f.front, f.back), { id: f.id });
      if (f.external_id) map.set(`ext:${f.external_id}`, { id: f.id });
    }
    return map;
  }

  private planBasics(
    w: Writes,
    items: {
      deck: DeckInfo;
      input: BasicInput;
      front: string;
      back: string;
      key: string;
      schedule?: SchedState | null;
      directions?: Direction[];
    }[],
    existing: Map<string, { id: string }>,
  ) {
    const out: {
      note_id: string;
      front: string;
      status: "created" | "exists";
      cards: Direction[];
      planned?: { insert: NoteInsert; cardIds: Map<Direction, string>; deck: DeckInfo };
    }[] = [];
    for (const it of items) {
      const ex =
        existing.get(it.key) ?? (it.input.external_id ? existing.get(`ext:${it.input.external_id}`) : undefined);
      if (ex) {
        out.push({ note_id: ex.id, front: it.front, status: "exists", cards: [] });
        continue;
      }
      const enabled: Direction[] = newBasicDirections(
        it.directions ?? it.input.directions,
        it.input.reversible,
        it.deck,
      );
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

  private planNewNote(
    w: Writes,
    deck: DeckInfo,
    faces: {
      type: NoteType;
      kanji?: string | null;
      kana?: string | null;
      meaning?: string | null;
      front?: string | null;
      back?: string | null;
    },
    enabled: Direction[],
    rest: {
      notes?: string | null;
      tags?: string[];
      extra?: Record<string, unknown> | null;
      external_id?: string | null;
      trap?: string | null;
      schedule?: SchedState | ScheduleInput | null;
    },
  ) {
    const insert: NoteInsert = {
      id: this.id(),
      deck_id: deck.id,
      type: faces.type,
      kanji: faces.kanji ?? null,
      kana: faces.kana ?? null,
      meaning: faces.meaning ?? null,
      front: faces.front ?? null,
      back: faces.back ?? null,
      enabled_directions: JSON.stringify(enabled),
      notes: clean(rest.notes),
      extra: rest.extra ? JSON.stringify(rest.extra) : null,
      external_id: rest.external_id ?? null,
      trap: clean(rest.trap),
    };
    w.notes.push(insert);
    w.addTags(insert.id, rest.tags);
    const cardIds = new Map<Direction, string>();
    // Only a validated state (parseSchedule) is used; raw input schedules are ignored here.
    const sched = rest.schedule && "elapsed_days" in rest.schedule ? rest.schedule : null;
    for (const d of planCards(faces, enabled, []).create) {
      const cid = this.id();
      cardIds.set(d, cid);
      w.cards.push([cid, insert.id, d]);
      if (sched) w.imported.push({ id: cid, ...sched });
    }
    return { insert, cardIds };
  }

  /** Create/suspend/reactivate cards (in `w`) so they match the note's faces and enabled directions. */
  private planReconcile(
    w: Writes,
    note: Parameters<typeof planCards>[0] & { id: string },
    enabled: Direction[],
    existing: CardRow[],
  ) {
    const plan = planCards(
      note,
      enabled,
      existing.map((c) => ({ direction: c.direction, suspended: !!c.suspended })),
    );
    const byDir = new Map(existing.map((c) => [c.direction, c.id]));
    for (const d of plan.create) w.cards.push([this.id(), note.id, d]);
    for (const d of plan.activate) w.cardFlags.push([byDir.get(d)!, 0]);
    for (const d of plan.suspend) w.cardFlags.push([byDir.get(d)!, 1]);
    return plan;
  }

  private async noteRow(noteId: string) {
    const n = await this.db
      .prepare(`SELECT * FROM ${this.t.notes} WHERE id = ? AND user_id = ?`)
      .bind(noteId, this.userId)
      .first<NoteRow>();
    if (!n) throw new UserError(`No note ${noteId}`);
    return n;
  }

  private async notesByIds(ids: readonly string[]) {
    if (!ids.length) return [];
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<NoteWithDeck>();
    return results;
  }

  /** Create/suspend/reactivate cards so they match the note's faces and enabled directions. */
  private async reconcile(note: NoteRow) {
    const w = this.writes();
    const plan = this.planReconcile(
      w,
      note,
      parseJson<Direction[]>(note.enabled_directions, []),
      await this.cardsOf(note.id),
    );
    await this.commit(w);
    return plan;
  }

  async getNote(noteId: string) {
    const n = await this.noteRow(noteId);
    const [cards, tags, deck] = await Promise.all([
      this.cardsOf(noteId),
      this.db
        .prepare(`SELECT tag FROM ${this.t.noteTags} WHERE note_id = ? ORDER BY tag`)
        .bind(noteId)
        .all<{ tag: string }>(),
      this.db.prepare(`SELECT name FROM ${this.t.decks} WHERE id = ?`).bind(n.deck_id).first<{ name: string }>(),
    ]);
    return this.presentNote(
      n,
      deck?.name ?? null,
      tags.results.map((t) => t.tag),
      cards,
    );
  }

  /** Several notes in the given order, presented like getNote (3 queries). */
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

  private presentNote(n: NoteRow, deck: string | null, tags: string[], cards: CardRow[]) {
    const now = this.clock();
    const faces =
      n.type === "word" ? { kanji: n.kanji, kana: n.kana, meaning: n.meaning } : { front: n.front, back: n.back };
    const enabled = parseJson<Direction[]>(n.enabled_directions, []);
    const waiting = enabled
      .filter((d) => !isApplicable(n, d))
      .map((d) => ({ direction: d, needs: d.split(">").filter((f) => !(n as unknown as Record<string, unknown>)[f]) }));
    return {
      note_id: n.id,
      type: n.type,
      deck,
      ...faces,
      notes: n.notes,
      trap: n.trap ?? null,
      extra: parseJson(n.extra, null),
      tags,
      // Directions that have (or would get) an active card. Switched-on directions that need a
      // face the note doesn't have (kanji>… on a kana-only word) are listed apart: they get a
      // card as soon as the face is added.
      enabled_directions: activeDirections(n, enabled),
      ...(waiting.length ? { waiting_for_face: waiting } : {}),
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

  /** Edit one note. tags are merged unless replace_tags is true (see updateNotes). */
  async updateNote(noteId: string, u: NoteUpdate) {
    return (await this.updateNotes([{ ...u, note_id: noteId }]))[0]!;
  }

  /**
   * Edit several notes in one atomic batch. Changing faces updates cards: adding
   * kanji creates the kanji cards, removing a face suspends the cards that need it.
   * tags merge into the existing tags (replace_tags: true replaces them), remove_tags removes.
   */
  async updateNotes(updates: (NoteUpdate & { note_id: string })[]) {
    if (updates.length > 100) throw new UserError("At most 100 updates per call");
    const ids = updates.map((u) => u.note_id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new UserError(`Note ${dup} is listed twice`);
    const [notes, cards, decks] = await Promise.all([
      this.notesByIds(ids),
      this.cardsOfNotes(ids),
      updates.some((u) => u.deck) ? this.loadDecks() : Promise.resolve(new Map<string, DeckInfo>()),
    ]);
    const byId = new Map(notes.map((n) => [n.id, n]));
    const w = this.writes();
    const deckFor = this.deckResolver(w, decks);
    const furi = await this.resolveFurigana(updates);
    updates = furi.items;
    for (const u of updates) {
      const orig = byId.get(u.note_id);
      if (!orig) throw new UserError(`No note ${u.note_id}`);
      const n = { ...orig } as NoteWithDeck & Record<string, unknown>;
      const upd: NoteFieldUpdate = { id: n.id };
      const faceKeys = n.type === "word" ? (["kanji", "kana", "meaning"] as const) : (["front", "back"] as const);
      for (const k of ["kanji", "kana", "meaning", "front", "back"] as const) {
        if (!(k in u) || u[k] === undefined) continue;
        if (!(faceKeys as readonly string[]).includes(k)) throw new UserError(`A ${n.type} note has no ${k}`);
        const v = k === "kanji" || k === "kana" ? cleanJa(u[k]) : clean(u[k]);
        if (k !== "kanji" && !v) throw new UserError(`${k} cannot be empty`);
        upd[k] = v;
        n[k] = v;
      }
      if ("notes" in u && u.notes !== undefined) upd.notes = clean(u.notes);
      if ("trap" in u && u.trap !== undefined) upd.trap = clean(u.trap);
      // `extra` replaces the stored extra; `accept` sets extra.alt_backs (merged, or inside the new extra).
      const alts = u.accept ? u.accept.map((a) => String(a).trim()).filter(Boolean) : null;
      if (alts && n.type !== "basic")
        throw new UserError("accept is for basic notes (words use extra.alt_meanings / alt_kana)");
      if ("extra" in u && u.extra !== undefined)
        upd.extra =
          u.extra || alts ? JSON.stringify({ ...(u.extra ?? {}), ...(alts ? { alt_backs: alts } : {}) }) : null;
      else if (alts) upd.extra_merge = JSON.stringify({ alt_backs: alts });
      if (u.deck) upd.deck_id = deckFor(u.deck).id;
      w.patchNote(upd);
      if (u.tags) {
        if (u.replace_tags) w.clearTags.push(n.id);
        w.addTags(n.id, u.tags);
      }
      for (const t of u.remove_tags ?? []) if (t.trim()) w.untag.push([n.id, t.trim()]);
      this.planReconcile(w, n, parseJson<Direction[]>(n.enabled_directions, []), cards.get(n.id) ?? []);
    }
    await this.commit(w);
    const out = await this.presentNotes(ids);
    return out.map((n) => {
      const i = ids.indexOf(n.note_id);
      return furi.problems[i]?.length ? { ...n, furigana_problems: furi.problems[i] } : n;
    });
  }

  async setDirections(noteId: string, enable: Direction[] = [], disable: Direction[] = []) {
    const n = await this.noteRow(noteId);
    [...enable, ...disable].forEach((d) => {
      this.checkDirection(d);
      if (!isDirectionForType(d, n.type)) throw new UserError(`${d} is not a ${n.type} direction`);
    });
    const cur = new Set(parseJson<Direction[]>(n.enabled_directions, []));
    enable.forEach((d) => cur.add(d));
    disable.forEach((d) => cur.delete(d));
    n.enabled_directions = JSON.stringify([...cur]);
    await this.db
      .prepare(`UPDATE ${this.t.notes} SET enabled_directions = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
      .bind(n.enabled_directions, this.clock(), noteId, this.userId)
      .run();
    await this.reconcile(n);
    return this.getNote(noteId);
  }

  async deleteNote(noteId: string) {
    await this.noteRow(noteId);
    // D1 enforces foreign keys, so this cascades to cards, tags and review_log.
    await this.db.prepare(`DELETE FROM ${this.t.notes} WHERE id = ? AND user_id = ?`).bind(noteId, this.userId).run();
    return { deleted: noteId };
  }

  /** Delete several notes (cascades to cards, tags, history); reports what was deleted. */
  async deleteNotes(noteIds: string[], opts: { confirm?: boolean } = {}) {
    if (opts.confirm !== true)
      throw new UserError("Not deleted: set confirm: true, and only when the learner explicitly asked to delete.");
    if (!noteIds.length) throw new UserError("Give note_ids");
    if (noteIds.length > 100) throw new UserError("At most 100 notes per call");
    const ids = [...new Set(noteIds)];
    const { results } = await this.db
      .prepare(
        `SELECT n.id, n.type, n.kanji, n.kana, n.meaning, n.front, n.back, d.name AS deck_name,
           (SELECT COUNT(*) FROM ${this.t.cards} c WHERE c.note_id = n.id) AS cards,
           (SELECT COUNT(*) FROM ${this.t.reviewLog} r JOIN ${this.t.cards} c ON c.id = r.card_id WHERE c.note_id = n.id) AS reviews
         FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<NoteWithDeck & { cards: number; reviews: number }>();
    if (results.length) {
      await this.db
        .prepare(`DELETE FROM ${this.t.notes} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .bind(this.userId, JSON.stringify(results.map((r) => r.id)))
        .run();
    }
    const found = new Set(results.map((r) => r.id));
    return {
      deleted: results.map((r) => ({ ...brief(r), cards: r.cards, reviews: r.reviews })),
      not_found: ids.filter((id) => !found.has(id)),
    };
  }

  /** Text search on kanji, kana, meaning, front, back and notes (a LIKE per column). */
  private searchWhere(query?: string): SqlPart | null {
    if (!query) return null;
    const pat = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cols = ["kanji", "kana", "meaning", "front", "back", "notes"];
    return { sql: `(${cols.map((c) => `n.${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`, vals: cols.map(() => pat) };
  }

  /** Cards browser page: filtered, sorted notes (alphabetical = by kana, sentences by front). */
  async browseNotes(opts: BrowseOptions) {
    const search = this.searchWhere(opts.query);
    const links = opts.links ? (await this.linkFilter(opts.links)).part : null;
    const where =
      search && links
        ? { sql: `${search.sql} AND ${links.sql}`, vals: [...search.vals, ...links.vals] }
        : (search ?? links);
    const { ids, ...page } = await this.browseIds(opts, where, "COALESCE(n.kana, n.front)");
    return { ...page, notes: await this.presentNotes(ids) };
  }

  async searchNotes(opts: {
    query?: string;
    deck?: string;
    tag?: string;
    type?: NoteType;
    limit?: number;
    offset?: number;
    /** Only notes linking (furigana markup) to a word that has no note; each lists them in missing_links. */
    missing_links?: boolean;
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
    const links = opts.missing_links ? await this.linkFilter("missing") : null;
    if (links) {
      where.push(links.part.sql);
      vals.push(...links.part.vals);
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
    const sql = `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
               WHERE ${where.join(" AND ")} ORDER BY n.created_at DESC LIMIT ? OFFSET ?`;
    vals.push(Math.min(opts.limit ?? 50, 100), opts.offset ?? 0);
    const { results } = await this.db
      .prepare(sql)
      .bind(...vals)
      .all<NoteWithDeck>();
    if (!results.length) return [];
    // One JSON parameter instead of an IN list: D1 allows at most 100 bound parameters.
    const ids = JSON.stringify(results.map((r) => r.id));
    const [cards, tags] = await Promise.all([
      this.db
        .prepare(`SELECT * FROM ${this.t.cards} WHERE user_id = ? AND note_id IN (SELECT value FROM json_each(?))`)
        .bind(this.userId, ids)
        .all<CardRow>(),
      this.db
        .prepare(`SELECT note_id, tag FROM ${this.t.noteTags} WHERE note_id IN (SELECT value FROM json_each(?))`)
        .bind(ids)
        .all<{ note_id: string; tag: string }>(),
    ]);
    return results.map((n) => {
      const note = this.presentNote(
        n,
        n.deck_name,
        tags.results.filter((t) => t.note_id === n.id).map((t) => t.tag),
        cards.results.filter((c) => c.note_id === n.id),
      );
      if (!links) return note;
      const missing = (links.scan.get(n.id) ?? []).filter(isMissing);
      return {
        ...note,
        missing_links: missing.map((l) => ({ base: l.base, reading: l.reading, word: l.word, field: l.field })),
      };
    });
  }

  /**
   * Batch existence check for word notes (2 queries whatever the list size).
   * Same matching rules as session_end reviews.
   */
  async lookup(opts: {
    deck?: string;
    deck_only?: boolean;
    words: { kanji?: string | null; kana: string }[];
    /** Each card's schedule (default: only the active directions). */
    verbose?: boolean;
  }) {
    if (opts.words.length > 500) throw new UserError("At most 500 words per lookup");
    const keys = lookupKeys(opts.words.map((w) => w.kana));
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ? AND n.type = 'word' AND n.kana IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(keys))
      .all<NoteWithDeck>();
    const cards = await this.cardSummaries(results.map((r) => r.id));
    // deck_only: only notes in that deck can match; otherwise matching is global and the deck
    // only flags deck_mismatch.
    const index = new NoteIndex(
      opts.deck_only && opts.deck ? results.filter((n) => n.deck_name === opts.deck) : results,
    );
    type Item = {
      query?: { kanji: string | null; kana: string };
      directions?: string[];
      found: boolean;
      status: string;
      note_id?: string;
      kanji?: string | null;
      kana?: string | null;
      meaning?: string | null;
      deck?: string;
      trap?: string | null;
      cards?: Record<string, unknown>[];
      candidates?: ReturnType<typeof brief>[];
      deck_mismatch?: boolean;
    };
    const items = opts.words.map((q): Item => {
      const query = { kanji: q.kanji ?? null, kana: q.kana };
      const m = index.matchWord({ ...q, deck: opts.deck });
      if (m.status === "found" && !opts.verbose) {
        const n = m.note;
        return {
          found: true,
          status: "found",
          note_id: n.id,
          kanji: n.kanji,
          kana: n.kana,
          deck: n.deck_name,
          directions: activeCardDirections(cards.get(n.id)),
          ...(n.trap ? { trap: n.trap } : {}),
          ...(m.deck_mismatch ? { deck_mismatch: true } : {}),
        };
      }
      if (m.status === "found") {
        const n = m.note;
        return {
          query,
          found: true,
          status: "found",
          ...brief(n),
          trap: n.trap,
          cards: cards.get(n.id) ?? [],
          // Exists, but in another deck than the one asked for.
          ...(m.deck_mismatch ? { deck_mismatch: true } : {}),
        };
      }
      return {
        query,
        found: false,
        status: m.status,
        ...(m.candidates.length ? { candidates: dedupe(m.candidates.map(brief)) } : {}),
      };
    });
    return {
      found: items.filter((i) => i.found).length,
      not_found: items.filter((i) => !i.found).length,
      words: items,
    };
  }

  // ---------- bulk import ----------

  /**
   * Import up to 1000 rows (JSON objects or CSV text with a header line) with a
   * fixed number of statements: decks, notes, cards and tags are each inserted
   * set-based from one JSON parameter. Bad rows are reported, the rest imported.
   */
  async bulkImport(opts: { deck?: string; rows?: BulkRow[]; csv?: string; on_conflict?: OnConflict; tz?: string }) {
    const raw: BulkRow[] = opts.csv ? csvObjects(opts.csv) : (opts.rows ?? []);
    if (opts.csv && opts.rows?.length) throw new UserError("Give rows or csv, not both");
    if (!raw.length) throw new UserError("No rows to import");
    if (raw.length > 1000) throw new UserError("At most 1000 rows per import");
    const tz = this.tz(opts.tz);
    const errors: { row: number; reason: string; data: BulkRow }[] = [];
    const words: { row: number; deck: string; input: WordInput }[] = [];
    const basics: { row: number; deck: string; input: BasicInput; directions?: Direction[] }[] = [];
    raw.forEach((r, i) => {
      const row = i + 1;
      const deck = clean(r.deck) ?? clean(opts.deck);
      const tags = splitTags(r.tags);
      if (!deck) return errors.push({ row, reason: "no deck (give deck per row or as the default)", data: r });
      const tooLong = (["kanji", "kana", "meaning", "notes", "trap", "front", "back", "deck"] as const).find(
        (k) => typeof r[k] === "string" && r[k].length > FIELD_MAX,
      );
      if (tooLong)
        return errors.push({
          row,
          reason: `${tooLong} longer than ${FIELD_MAX} characters`,
          data: { ...r, [tooLong]: `${r[tooLong]!.slice(0, 50)}…` },
        });
      const isBasic = !!(clean(r.front) || clean(r.back));
      const dirs = splitTags(r.directions ?? undefined) as Direction[];
      const badDir = dirs.find(
        (d) => !(ALL_DIRECTIONS as readonly string[]).includes(d) || !isDirectionForType(d, isBasic ? "basic" : "word"),
      );
      if (badDir)
        return errors.push({ row, reason: `"${badDir}" is not a ${isBasic ? "basic" : "word"} direction`, data: r });
      let schedule: SchedState | null = null;
      if (r.schedule) {
        try {
          // CSV: a JSON object in the schedule column.
          const sc = typeof r.schedule === "string" ? (JSON.parse(r.schedule) as ScheduleArg) : r.schedule;
          schedule = this.parseSchedule(sc, tz);
        } catch (e) {
          return errors.push({ row, reason: (e as Error).message, data: r });
        }
      }
      if (isBasic) {
        if (!clean(r.front) || !clean(r.back))
          return errors.push({ row, reason: "basic row needs front and back", data: r });
        basics.push({
          row,
          deck,
          directions: dirs.length ? dirs : undefined,
          input: withAccept({
            front: r.front!,
            back: r.back!,
            notes: r.notes,
            tags,
            trap: r.trap,
            accept: splitTags(r.accept ?? undefined),
            schedule: schedule as never,
          }),
        });
        return;
      }
      if (!clean(r.kana) || !clean(r.meaning)) return errors.push({ row, reason: "needs kana and meaning", data: r });
      words.push({
        row,
        deck,
        input: {
          kanji: r.kanji,
          kana: r.kana!,
          meaning: r.meaning!,
          notes: r.notes,
          tags,
          trap: r.trap,
          directions: dirs.length ? dirs : undefined,
          schedule: schedule as never,
        },
      });
    });

    const furiW = await this.resolveFurigana(
      words.map((x) => x.input),
      words.map((x) => x.input),
    );
    const furiB = await this.resolveFurigana(
      basics.map((x) => x.input),
      words.map((x) => x.input),
    );
    const w = this.writes();
    const deckFor = this.deckResolver(w, await this.loadDecks());
    const onConflict = opts.on_conflict ?? "skip";
    const parsedWords = words.map((x, i) => ({
      row: x.row,
      ...this.parseWord(furiW.items[i]!)!,
      schedule: x.input.schedule as SchedState | null,
      deck: deckFor(x.deck),
    }));
    const parsedBasics = basics.map((x, i) => ({
      row: x.row,
      ...this.parseBasic(furiB.items[i]!)!,
      schedule: x.input.schedule as SchedState | null,
      directions: x.directions,
      deck: deckFor(x.deck),
    }));
    const [existingW, existingB, merge] = await Promise.all([
      this.existingWords(words.map((x) => x.input)),
      this.existingBasics(parsedBasics),
      onConflict === "merge" ? this.mergeContext(parsedWords.map((p) => p.kana)) : Promise.resolve(undefined),
    ]);
    const wOut = this.planWords(w, parsedWords, existingW, onConflict, merge);
    const bOut = this.planBasics(w, parsedBasics, existingB);
    const statements = await this.commit(w);
    const all = [
      ...wOut.map((o, i) => ({
        row: parsedWords[i]!.row,
        note_id: o.note_id,
        kanji: o.kanji,
        kana: o.kana,
        status: o.status,
        ...(o.status === "merged" ? { cards: o.cards, merged_into: o.merged_into } : {}),
        ...(o.candidates ? { candidates: o.candidates } : {}),
      })),
      ...bOut.map((o, i) => ({ row: parsedBasics[i]!.row, note_id: o.note_id, front: o.front, status: o.status })),
    ].sort((a, b) => a.row - b.row);
    const count = (s: string) => all.filter((x) => x.status === s).length;
    const furigana = [
      ...furiW.problems.flatMap((p, i) => p.map((x) => ({ row: words[i]!.row, ...x }))),
      ...furiB.problems.flatMap((p, i) => p.map((x) => ({ row: basics[i]!.row, ...x }))),
    ].sort((a, b) => a.row - b.row);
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
      // Only the interesting rows; created ones are summarised by the count.
      not_created: all.filter((x) => x.status !== "created").slice(0, 200),
      ...(furigana.length ? { furigana_problems: furigana.slice(0, 200) } : {}),
    };
  }

  // ---------- review ----------

  /**
   * Due cards grouped per note into prompts (see groupPrompts). A card is held
   * back when a sibling direction of the same note was reviewed within
   * `sibling_gap_hours`, so e.g. meaning>kana doesn't come right after
   * kana>meaning gave the answer away.
   */
  async getDue(opts: {
    deck?: string;
    decks?: string[];
    tag?: string;
    directions?: Direction[];
    limit?: number;
    include_new?: boolean;
    new_limit?: number;
    sibling_gap_hours?: number;
    all_prompts?: boolean;
    ask_mode?: AskMode;
    /** Practice ahead: also return cards not due yet (after the due ones), ignoring the sibling gap. */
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
    const { settings, budget, due, unknownDecks, inbox } = await this.loadDue<{
      kanji: string | null;
      kana: string | null;
      meaning: string | null;
      front: string | null;
      back: string | null;
    }>(opts, now);
    const { ahead, results } = due;
    const picked = this.pickDueNotes(
      results,
      { limit: opts.limit ?? 20, new_limit: opts.new_limit, include_new: opts.include_new },
      budget,
      now,
    );
    const items: {
      note_id: string;
      type: NoteType;
      deck: string;
      faces: Record<string, string | null>;
      notes: string | null;
      after_answer: {
        trap: string | null;
        notes: string | null;
        example?: string | null;
        feedback?: {
          direction: Direction;
          feedback: string;
          rating: string;
          answer: string | null;
          reviewed_at: string | null;
        }[];
      };
      display?: Record<string, string>;
      ruby?: Record<string, RubySpan[]>;
      is_new: boolean;
      ahead_of_schedule?: boolean;
      prompts: Prompt[];
    }[] = [];
    for (const { noteId, rows, isNew } of picked.notes) {
      const first = rows[0]!;
      const extra = parseJson<Record<string, unknown> | null>(first.extra, null);
      const prompts = groupPrompts(
        { ...first, extra },
        rows.map((r) => ({ card_id: r.card_id, direction: r.direction })),
        mode,
      );
      items.push({
        note_id: noteId,
        type: first.type,
        deck: first.deck_name,
        faces:
          first.type === "word"
            ? { kanji: first.kanji, kana: first.kana, meaning: first.meaning }
            : { front: first.front, back: first.back },
        notes: first.notes,
        after_answer: {
          trap: first.trap,
          notes: first.notes,
          ...(typeof extra?.example === "string" ? { example: extra.example } : {}),
        },
        is_new: isNew,
        ...(ahead && rows.every((r) => r.due > now) ? { ahead_of_schedule: true } : {}),
        // Without all_prompts: every prompt that shows the best face (one in grouped mode,
        // possibly several back-to-back in same_script/single mode).
        prompts: opts.all_prompts ? prompts : prompts.filter((p) => p.show === prompts[0]!.show),
      });
    }
    // Furigana: display text + ruby spans for every marked-up field; and teacher feedback from the
    // latest review of each asked card (show after the answer). One batch for both.
    const fq = this.furiganaQuery(
      items.flatMap((i) => [
        ...Object.values(i.faces),
        i.after_answer.trap,
        i.after_answer.notes,
        i.after_answer.example,
      ]),
      settings,
    );
    const askedIds = items.flatMap((i) => i.prompts.flatMap((p) => p.ask.map((a) => a.card_id)));
    const lq = this.latestFeedbackQuery(askedIds);
    const stmts = [fq.stmt, lq.stmt].filter((s) => s != null);
    const rs = stmts.length ? await this.db.batch(stmts) : [];
    const render = fq.finish(fq.stmt ? rs[0] : undefined);
    const fb = lq.finish(lq.stmt ? rs[fq.stmt ? 1 : 0] : undefined);
    for (const it of items) {
      const r = render({
        ...it.faces,
        trap: it.after_answer.trap,
        notes: it.after_answer.notes,
        example: it.after_answer.example,
      });
      if (r) Object.assign(it, r);
      const ids = new Set(it.prompts.flatMap((p) => p.ask.map((a) => a.card_id)));
      const mine = fb.filter((f) => ids.has(f.card_id));
      if (mine.length) {
        it.after_answer.feedback = mine.map(({ card_id: _, ...f }) => f);
      }
    }
    // Counts use the same filters; new cards are "available", not "due".
    // due_review_cards (askable now) + held_back.due_review_cards = all due reviews (session_start's due_reviews).
    const returnedCards = items.reduce((a, i) => a + i.prompts.reduce((b, p) => b + p.ask.length, 0), 0);
    const { due_review_cards, ...counts } = this.dueCounts(due, now, picked.newCardsAvailable);
    return {
      now: iso(now),
      ask_mode: mode,
      ...(unknownDecks.length ? { unknown_decks: unknownDecks } : {}),
      due_review_cards,
      returned_cards: returnedCards,
      ...counts,
      new_today: this.newTodayView(budget),
      ...(inbox ?? {}),
      notes_returned: items.length,
      items,
    };
  }

  async noteHistory(noteId: string) {
    const note = await this.getNote(noteId);
    return { ...note, ...(await this.reviewHistory(noteId)) };
  }

  // ---------- grade later ----------

  /** Answers waiting for grading, oldest first, with everything needed to grade them. */
  async pendingGrading(opts: { deck?: string; limit?: number } = {}) {
    const { sql, vals } = this.pendingScope(opts.deck);
    const [list, total, settings] = await this.db.batch([
      this.db
        .prepare(
          `SELECT p.id AS pending_id, p.card_id, p.answer, p.answered_at, p.source, c.direction, c.state, n.id AS note_id, n.type,
                  n.kanji, n.kana, n.meaning, n.front, n.back, n.notes, n.trap, n.extra, d.name AS deck_name
           ${sql} ORDER BY p.answered_at LIMIT ?`,
        )
        .bind(...vals, Math.min(opts.limit ?? 50, 200)),
      this.db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...vals),
      this.settingsStatement(),
    ]);
    const results = (list?.results ?? []) as (NoteRow & {
      pending_id: string;
      card_id: string;
      answer: string | null;
      answered_at: number;
      source: string;
      direction: Direction;
      state: number;
      note_id: string;
      deck_name: string;
    })[];
    const render = await this.furiganaRenderer(
      results.flatMap((r) => [r.front, r.back, r.notes, r.trap]),
      this.parseSettings(settings),
    );
    return {
      pending: (total?.results[0] as { n?: number } | undefined)?.n ?? 0,
      items: results.map((r) => {
        const extra = parseJson<Record<string, unknown> | null>(r.extra, null);
        const [show, ask] = splitDirection(r.direction);
        const faces =
          r.type === "word" ? { kanji: r.kanji, kana: r.kana, meaning: r.meaning } : { front: r.front, back: r.back };
        // Word faces: accept; front/back: expected {answer, answer_display, variants} (`answer` is the learner's).
        const spec = answerSpec({ ...r, extra }, ask, show);
        return {
          card_id: r.card_id,
          note_id: r.note_id,
          deck: r.deck_name,
          type: r.type,
          direction: r.direction,
          shown: show,
          asked: ask,
          faces,
          ...("accept" in spec ? spec : { expected: spec }),
          trap: r.trap,
          notes: r.notes,
          ...(extra ? { extra } : {}),
          answer: r.answer,
          answered_at: iso(r.answered_at),
          source: r.source,
          is_new: r.state === 0,
          ...(render({ ...faces, trap: r.trap, notes: r.notes }) ?? {}),
        };
      }),
    };
  }

  /** Teacher feedback on recent reviews (for the learner's inbox in the UI). */
  async feedbackInbox(opts: { unseen_only?: boolean; limit?: number } = {}) {
    const [list, unseenRow] = await this.db.batch([
      this.db
        .prepare(
          `SELECT r.id AS review_id, r.card_id, c.direction, r.rating, r.answer, r.feedback, r.reviewed_at, r.feedback_seen_at,
                n.id AS note_id, n.type, n.kanji, n.kana, n.meaning, n.front, n.back
         FROM ${this.t.reviewLog} r JOIN ${this.t.cards} c ON c.id = r.card_id JOIN ${this.t.notes} n ON n.id = c.note_id
         WHERE r.user_id = ? AND r.feedback IS NOT NULL ${opts.unseen_only ? "AND r.feedback_seen_at IS NULL" : ""}
         ORDER BY r.created_at DESC, r.reviewed_at DESC LIMIT ?`,
        )
        .bind(this.userId, Math.min(opts.limit ?? 30, 100)),
      this.unseenFeedbackStatement(),
    ]);
    const results = (list?.results ?? []) as {
      review_id: string;
      card_id: string;
      direction: Direction;
      rating: number;
      answer: string | null;
      feedback: string;
      reviewed_at: number;
      feedback_seen_at: number | null;
      note_id: string;
      type: NoteType;
      kanji: string | null;
      kana: string | null;
      meaning: string | null;
      front: string | null;
      back: string | null;
    }[];
    return {
      unseen: (unseenRow?.results[0] as { n?: number } | undefined)?.n ?? 0,
      items: results.map((r) => ({
        review_id: r.review_id,
        card_id: r.card_id,
        note_id: r.note_id,
        direction: r.direction,
        faces:
          r.type === "word" ? { kanji: r.kanji, kana: r.kana, meaning: r.meaning } : { front: r.front, back: r.back },
        rating: RATING_NAMES[r.rating],
        answer: r.answer,
        feedback: r.feedback,
        reviewed_at: iso(r.reviewed_at),
        seen: r.feedback_seen_at != null,
      })),
    };
  }

  // ---------- study sessions ----------

  /**
   * Open a study session: per-deck overview since the last session (or `since`),
   * and optionally the first due prompts. The returned session_id goes to session_end.
   */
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
    const perDeck = await this.deckOverview(decks, since, now, DEFAULT_WORD_DIRECTIONS);
    const includeDue = !opts.compact && (opts.include_due ?? true);
    const newToday = await this.newToday(now, tz);
    const due = includeDue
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
   * Notes a content reference may name: words with these kana, basic notes with these fronts
   * (or with furigana markup, compared without it), every basic note when `allBasics`
   * (front_contains / back_contains).
   */
  private async contentNotes(
    kanaKeys: string[],
    frontKeys: string[],
    allBasics: boolean | number,
    kanjiKeys: string[] = [],
  ) {
    const { results } = await this.db
      .prepare(
        `SELECT n.*, d.name AS deck_name FROM ${this.t.notes} n JOIN ${this.t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ?1 AND ((n.type = 'word' AND n.kana IN (SELECT value FROM json_each(?2)))
                                OR (n.type = 'basic' AND (?4 = 1 OR n.front IN (SELECT value FROM json_each(?3)) OR instr(n.front, '{') > 0))
                                OR (n.type = 'word' AND n.kanji IN (SELECT value FROM json_each(?5))))`,
      )
      .bind(
        this.userId,
        JSON.stringify(kanaKeys),
        JSON.stringify(frontKeys),
        allBasics ? 1 : 0,
        JSON.stringify(kanjiKeys),
      )
      .all<NoteWithDeck>();
    return results;
  }

  /** Nudges by content: {kanji?, kana} for a word, {front} / {front_contains, back_contains} for a basic note. */
  protected override async matchNudgeNotes(items: readonly NudgeInput[]): Promise<NudgeNoteMatch[]> {
    const str = (v: unknown) => (typeof v === "string" ? clean(v) : null);
    const parsed = items.map((it) => {
      const kind = str(it.front)
        ? "basic"
        : str(it.kana)
          ? "word"
          : str(it.front_contains) || str(it.back_contains)
            ? "contains"
            : null;
      if (!kind)
        throw new UserError(
          "A nudge without card_id needs kana (+kanji) for a word, or front / front_contains / back_contains for a basic note",
        );
      if (it.direction) {
        this.checkDirection(it.direction);
        if (!isDirectionForType(it.direction, kind === "word" ? "word" : "basic"))
          throw new UserError(
            `Nudge direction ${it.direction} is not a ${kind === "word" ? "word" : "basic"} direction`,
          );
      }
      return { kind, kanji: str(it.kanji), kana: str(it.kana), front: str(it.front), deck: str(it.deck) };
    });
    const notes = await this.contentNotes(
      lookupKeys(parsed.map((p) => p.kana)),
      lookupKeys(parsed.map((p) => p.front)),
      parsed.some((p) => p.kind === "contains"),
    );
    const index = new NoteIndex(notes);
    return parsed.map((p, k): NudgeNoteMatch => {
      const it = items[k]!;
      const m =
        p.kind === "word"
          ? index.matchWord({ kanji: p.kanji, kana: p.kana!, deck: p.deck })
          : p.kind === "basic"
            ? index.matchBasic({ front: p.front!, deck: p.deck })
            : matchContains(notes, {
                front_contains: str(it.front_contains),
                back_contains: str(it.back_contains),
                deck: p.deck,
              });
      if (m.status === "found") return { note_id: m.note.id, ...(m.deck_mismatch ? { deck_mismatch: true } : {}) };
      return m.status === "ambiguous"
        ? {
            status: "ambiguous",
            reason: "several notes match; retry with kanji, deck or card_id",
            candidates: dedupe(m.candidates.map(brief)),
          }
        : { status: "unmatched", reason: "no such note", candidates: dedupe(m.candidates.map(brief)) };
    });
  }

  /**
   * Close a study session in ONE atomic batch (see endSession). The result has one block per
   * review; session_end's default compact form is compactSessionEnd of it.
   */
  async sessionEnd(sessionId: string, input: SessionEndInput) {
    const r = await this.endSession(sessionId, input, false);
    if ("dry_run" in r) throw new Error("unreachable: dry run result");
    return r;
  }

  /** session_end dry_run: plan the same batch, write nothing, report what would happen. */
  async sessionEndDryRun(sessionId: string, input: SessionEndInput) {
    const r = await this.endSession(sessionId, input, true);
    if (!("dry_run" in r)) throw new Error("unreachable: real result");
    return r;
  }

  /**
   * Close a study session in ONE atomic batch: add_words / add_basic, then all
   * reviews (by card_id or by content), then mark the session ended. `dryRun`: plan only.
   *
   * Validation errors (bad rating/time/direction, missing fields, unknown or
   * already-ended session) abort everything. Entries that cannot be matched
   * (ambiguous, unknown without meaning, direction not applicable) are reported
   * in `problems` and skipped; the rest is written.
   */
  private async endSession(sessionId: string, input: SessionEndInput, dryRun: boolean) {
    const now = this.clock();
    const tz = this.tz(input.tz);
    const reviews = input.reviews ?? [];
    let addWords = input.add_words ?? [];
    let addBasic = input.add_basic ?? [];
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

    // ---- validation (throws, nothing written) ----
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
          : clean(r.kana)
            ? "word"
            : clean(r.front_contains) || clean(r.back_contains)
              ? "contains"
              : null;
      if (!kind)
        throw new UserError(
          `reviews[${i}]: give card_id, kana (+kanji) for a word, or front (or front_contains / back_contains) for a basic note`,
        );
      let direction = r.direction;
      if (direction) this.checkDirection(direction);
      if (kind === "word") {
        if (!direction) throw new UserError(`reviews[${i}]: direction is required for a word (e.g. "kanji>kana")`);
        if (!isDirectionForType(direction, "word"))
          throw new UserError(`reviews[${i}]: ${direction} is not a word direction`);
      }
      if (kind === "basic" || kind === "contains") {
        direction ??= "front>back";
        if (!isDirectionForType(direction, "basic"))
          throw new UserError(`reviews[${i}]: ${direction} is not a basic direction`);
      }
      return { i, r, rating, at, timeGiven: r.reviewed_at != null && r.reviewed_at !== "", kind, direction };
    });
    this.spreadVoiceTimes(session, parsedReviews, now);
    addWords.forEach((w, i) => {
      if (!this.parseWord(w)) throw new UserError(`add_words[${i}]: needs kana and meaning`);
    });
    addBasic.forEach((b, i) => {
      if (!this.parseBasic(b)) throw new UserError(`add_basic[${i}]: needs front and back`);
    });
    // Furigana: bare {漢字} spans get the reading of the single word note written that way.
    const newWords = [...addWords, ...reviews.filter((r) => r.meaning && r.kana)];
    const [furiW, furiB, furiR] = await Promise.all([
      this.resolveFurigana(addWords, newWords),
      this.resolveFurigana(addBasic.map(withAccept), newWords),
      this.resolveFurigana(
        reviews.map((r) => ({ back: r.back, notes: r.notes, trap: r.trap })),
        newWords,
      ),
    ]);
    addWords = furiW.items;
    addBasic = furiB.items;
    parsedReviews.forEach((p, i) => {
      const f = furiR.items[i]!;
      p.r = { ...p.r, back: f.back ?? p.r.back, notes: f.notes ?? p.r.notes, trap: f.trap ?? p.r.trap };
    });
    const words = addWords.map((w) => ({ ...this.parseWord(w)!, deckName: clean(w.deck) }));
    const basics = addBasic.map((b) => ({ ...this.parseBasic(b)!, deckName: clean(b.deck) }));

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

    const seenQ = (input.seen ?? []).map(seenQuery);
    const kanaKeys = lookupKeys([
      ...parsedReviews.map((p) => p.r.kana),
      ...addWords.map((x) => x.kana),
      ...seenQ.map((q) => q.kana),
    ]);
    const frontKeys = lookupKeys([...parsedReviews.map((p) => p.r.front), ...addBasic.map((x) => x.front)]);
    const kanjiKeys = lookupKeys(seenQ.filter((q) => !q.kana).map((q) => q.kanji));
    const cardIds = parsedReviews.filter((p) => p.kind === "card").map((p) => p.r.card_id!);
    // front_contains / back_contains compare in the app: load every basic note then.
    const allBasics = parsedReviews.some((p) => p.kind === "contains") ? 1 : 0;
    const [candidates, idCards] = await Promise.all([
      this.contentNotes(kanaKeys, frontKeys, allBasics, kanjiKeys),
      cardIds.length
        ? this.db
            .prepare(`SELECT * FROM ${this.t.cards} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
            .bind(this.userId, JSON.stringify(cardIds))
            .all<CardRow>()
            .then((r) => r.results)
        : Promise.resolve([] as CardRow[]),
    ]);
    const notes = new Map<string, NoteWithDeck>(candidates.map((n) => [n.id, n]));
    const extraIds = [...new Set(idCards.map((c) => c.note_id))].filter((id) => !notes.has(id));
    for (const n of await this.notesByIds(extraIds)) notes.set(n.id, n);
    const cardsByNote = new Map<string, Map<Direction, CardRow>>();
    const addCard = (c: CardRow) => {
      const m = cardsByNote.get(c.note_id) ?? new Map<Direction, CardRow>();
      m.set(c.direction, c);
      cardsByNote.set(c.note_id, m);
    };
    for (const list of (await this.cardsOfNotes([...notes.keys()])).values()) list.forEach(addCard);
    const cardById = new Map<string, CardRow>();
    for (const m of cardsByNote.values()) for (const c of m.values()) cardById.set(c.id, c);

    // ---- plan: new notes first, so reviews can refer to them ----
    const index = new NoteIndex<NoteWithDeck>(notes.values());
    // Backstop for creation: existence is checked per user (like the unique index), never per deck.
    const globalKeys = new Map<string, NoteWithDeck>();
    const keyOf = (n: NoteRow) =>
      n.type === "word" ? `w:${wordKey(n.kanji, n.kana)}` : `b:${basicKey(n.front, n.back)}`;
    for (const n of notes.values()) globalKeys.set(keyOf(n), n);
    const createdNotes: {
      note_id: string;
      deck: string;
      via: string;
      kanji?: string | null;
      kana?: string | null;
      meaning?: string | null;
      front?: string | null;
      cards: Direction[];
    }[] = [];
    const plannedInserts = new Map<string, NoteInsert>();
    const registerPlanned = (
      p: { insert: NoteInsert; cardIds: Map<Direction, string>; deck: DeckInfo },
      via: string,
    ) => {
      const row: NoteWithDeck = { ...p.insert, deck_name: p.deck.name, created_at: now, updated_at: now };
      notes.set(row.id, row);
      index.add(row);
      globalKeys.set(keyOf(row), row);
      plannedInserts.set(row.id, p.insert);
      for (const [d, cid] of p.cardIds) {
        const c: CardRow = {
          ...emptyState(now),
          id: cid,
          note_id: row.id,
          direction: d,
          suspended: 0,
          created_at: now,
        };
        addCard(c);
        cardById.set(cid, c);
      }
      createdNotes.push({ note_id: row.id, deck: p.deck.name, via, ...faceFields(row), cards: [...p.cardIds.keys()] });
    };
    const onConflict = input.on_conflict ?? "skip";
    // A word that already exists keeps its note's deck; a deck is only required to create one.
    const existingDeck = (key: string) =>
      [...notes.values()].find((n) => n.type === "word" && wordKey(n.kanji, n.kana) === key)?.deck_name ?? null;
    const wordItems = words.map((x, i) => ({
      ...x,
      deck: needDeck(x.deckName ?? (defaultDeckName ? null : existingDeck(x.key)), `add_words[${i}]`),
    }));
    const merge = onConflict === "merge" ? await this.mergeContext(wordItems.map((x) => x.kana)) : undefined;
    const wordsOut = this.planWords(w, wordItems, this.existingWordsFrom(notes.values()), onConflict, merge);
    wordsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_words"));
    const basicsOut = this.planBasics(w, basicItems, this.existingBasicsFrom(notes.values()));
    basicsOut.forEach((o) => o.planned && registerPlanned(o.planned, "add_basic"));

    // ---- resolve reviews ----
    const problems: EntryProblem[] = [];
    const resolved: {
      p: (typeof parsedReviews)[number];
      card: CardRow;
      note: NoteWithDeck;
      noteCreated: boolean;
      cardCreated: boolean;
      deckMismatch?: boolean;
    }[] = [];
    const enabledPatch = new Map<string, Set<Direction>>();
    const echo = (r: SessionReviewInput) =>
      Object.fromEntries(
        Object.entries({
          card_id: r.card_id,
          deck: r.deck,
          kanji: r.kanji,
          kana: r.kana,
          front: r.front,
          front_contains: r.front_contains,
          back_contains: r.back_contains,
          direction: r.direction,
          rating: r.rating,
        }).filter(([, v]) => v != null),
      );

    for (const p of parsedReviews) {
      const { r } = p;
      let note: NoteWithDeck | undefined;
      let noteCreated = false;
      if (p.kind === "card") {
        const c = cardById.get(r.card_id!);
        if (!c) {
          problems.push({ index: p.i, status: "unmatched", reason: `no card ${r.card_id}`, input: echo(r) });
          continue;
        }
        resolved.push({ p, card: c, note: notes.get(c.note_id)!, noteCreated: false, cardCreated: false });
        continue;
      }
      const m =
        p.kind === "word"
          ? index.matchWord({ kanji: r.kanji, kana: r.kana!, deck: r.deck, meaning: r.meaning })
          : p.kind === "contains"
            ? matchContains(
                [...notes.values()].filter((n) => n.type === "basic"),
                r,
              )
            : index.matchBasic({ front: r.front!, deck: r.deck });
      if (p.kind === "contains" && m.status === "not_found") {
        // A fragment can't create a note.
        const words = await this.wordsContaining(r.front_contains ?? r.back_contains ?? "");
        problems.push({
          index: p.i,
          status: "unmatched",
          reason: words.length
            ? "no basic note contains this text; word notes do (word_candidates): rate them by kana (+kanji) or card_id"
            : "no basic note contains this text",
          input: echo(r),
          ...(words.length ? { word_candidates: words } : {}),
        });
        continue;
      }
      if (m.status === "ambiguous") {
        problems.push({
          index: p.i,
          status: "ambiguous",
          reason: "several notes match; retry with kanji, deck or card_id",
          input: echo(r),
          candidates: m.candidates.map(brief),
        });
        continue;
      }
      let deckMismatch = false;
      const existingByKey =
        m.status === "not_found"
          ? globalKeys.get(p.kind === "word" ? `w:${wordKey(r.kanji, r.kana)}` : `b:${basicKey(r.front, r.back)}`)
          : undefined;
      if (m.status === "found") {
        note = m.note;
        deckMismatch = !!m.deck_mismatch;
      } else if (existingByKey) {
        note = existingByKey;
        deckMismatch = !!r.deck && existingByKey.deck_name !== r.deck;
      } else {
        // Unknown: create it when we have what a note needs.
        const deckName = clean(r.deck) ?? defaultDeckName;
        const missing = p.kind === "word" ? (!clean(r.meaning) ? "meaning" : null) : !clean(r.back) ? "back" : null;
        if (missing || !deckName) {
          problems.push({
            index: p.i,
            status: "unmatched",
            reason: missing ? `no such note; give ${missing} to create it` : "no such note and no deck to create it in",
            input: echo(r),
            ...(m.candidates.length ? { candidates: m.candidates.map(brief) } : {}),
          });
          continue;
        }
        const deck = deckFor(deckName);
        const dir = p.direction!;
        if (p.kind === "word") {
          const faces = {
            type: "word" as const,
            kanji: cleanJa(r.kanji),
            kana: cleanJa(r.kana)!,
            meaning: clean(r.meaning)!,
          };
          if (!isApplicable(faces, dir)) {
            problems.push({
              index: p.i,
              status: "not_applicable",
              reason: `${dir} needs a face this word doesn't have`,
              input: echo(r),
            });
            continue;
          }
          const defaults = deck.default_directions ?? DEFAULT_WORD_DIRECTIONS;
          const enabled = [...new Set([...defaults, dir])];
          registerPlanned({ ...this.planNewNote(w, deck, faces, enabled, r), deck }, "review");
        } else {
          const enabled: Direction[] = [...new Set<Direction>(["front>back", dir])];
          const faces = { type: "basic" as const, front: clean(r.front)!, back: clean(r.back)! };
          registerPlanned({ ...this.planNewNote(w, deck, faces, enabled, r), deck }, "review");
        }
        note = notes.get(createdNotes.at(-1)!.note_id)!;
        noteCreated = true;
      }
      // Find or create the card for the requested direction.
      const dir = p.direction!;
      let card = cardsByNote.get(note.id)?.get(dir);
      let cardCreated = false;
      if (!card) {
        if (!isApplicable(note, dir)) {
          problems.push({
            index: p.i,
            status: "not_applicable",
            reason: `${dir} needs a face this note doesn't have`,
            input: echo(r),
            candidates: [brief(note)],
          });
          continue;
        }
        card = { ...emptyState(now), id: this.id(), note_id: note.id, direction: dir, suspended: 0, created_at: now };
        w.cards.push([card.id, note.id, dir]);
        addCard(card);
        cardById.set(card.id, card);
        cardCreated = true;
        const planned = plannedInserts.get(note.id);
        if (planned) {
          planned.enabled_directions = JSON.stringify([...new Set([...JSON.parse(planned.enabled_directions), dir])]);
        } else {
          const set = enabledPatch.get(note.id) ?? new Set(parseJson<Direction[]>(note.enabled_directions, []));
          set.add(dir);
          enabledPatch.set(note.id, set);
        }
      }
      resolved.push({ p, card, note, noteCreated, cardCreated, deckMismatch });
    }
    for (const [id, set] of enabledPatch) w.patchNote({ id, enabled_directions: JSON.stringify([...set]) });
    const seenOut = this.planSeen(w, sessionId, input.seen, now, tz, (_, i) =>
      this.resolveSeen(seenQ[i]!, i, {
        index,
        notes,
        globalKeys,
        defaultDeckName,
        deckFor,
        w,
        register: (p) => (registerPlanned(p, "seen"), notes.get(p.insert.id)!),
      }),
    );
    problems.push(...seenOut.problems);

    // append: skip reviews already saved in this session (same card, rating and time).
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
      })),
      { tz },
    );
    const furiganaProblems = [
      ...furiW.problems.flatMap((ps, i) => ps.map((x) => ({ where: `add_words[${i}]`, ...x }))),
      ...furiB.problems.flatMap((ps, i) => ps.map((x) => ({ where: `add_basic[${i}]`, ...x }))),
      ...furiR.problems.flatMap((ps, i) => ps.map((x) => ({ where: `reviews[${i}]`, ...x }))),
    ];

    const ratingCounts = { again: 0, hard: 0, good: 0, easy: 0 };
    resolved.forEach(({ p }) => ratingCounts[p.r.rating]++);
    const summary = {
      reviews_applied: resolved.length,
      ratings: ratingCounts,
      notes_created: createdNotes.length,
      problems: problems.length,
      deck_mismatch: resolved.filter((x) => x.deckMismatch).length,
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
    if (dryRun) {
      const via = new Map(createdNotes.map((n) => [n.note_id, n.via]));
      const dry = dryRunSessionEnd({
        sessionId,
        summary,
        reviews: resolved.map(({ p, card, note, noteCreated, cardCreated, deckMismatch }) => ({
          index: p.i,
          note_id: note.id,
          card_id: card.id,
          direction: card.direction,
          faces: faceFields(note),
          newNote: noteCreated ? "review" : ((via.get(note.id) as "add_words" | "add_basic" | undefined) ?? false),
          cardCreated,
          ...(deckMismatch ? { flags: { deck_mismatch: { requested: p.r.deck, actual: note.deck_name } } } : {}),
        })),
        problems,
        furiganaProblems,
        notesCreated: createdNotes,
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
      reviews: resolved.map(({ p, card, note, noteCreated, cardCreated, deckMismatch }, k) => {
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
          interval_days: p.r.early ? null : intervalDays(state, e.at),
          ...(e.graded
            ? { graded_pending_answer: { answer: e.graded.answer, answered_at: iso(e.graded.answered_at) } }
            : {}),
          ...(p.r.feedback ? { feedback: p.r.feedback } : {}),
          ...(noteCreated ? { note_created: true } : {}),
          ...(cardCreated && !noteCreated ? { card_created: true } : {}),
          ...(card.suspended ? { suspended: true } : {}),
          ...(p.r.verified === false ? { verified: false } : {}),
          ...(p.r.early ? { early: true, schedule_changed: false } : {}),
          // The entry named another deck than the note's: rated anyway (deck only narrows).
          ...(deckMismatch ? { deck_mismatch: { requested: p.r.deck, actual: note.deck_name } } : {}),
        };
      }),
      ...(seenOut.seen.length ? { seen: seenOut.seen } : {}),
      problems,
      ...(furiganaProblems.length ? { furigana_problems: furiganaProblems } : {}),
      notes_created: createdNotes,
      add_words: wordsOut.map(({ planned: _, ...o }) => o),
      add_basic: basicsOut.map(({ planned: _, ...o }) => o),
    };
  }

  /**
   * One session_end `seen` entry: matched like a content review (kanji+kana exact, kana alone,
   * or kanji alone when only kanji is given), else created with the deck's default directions
   * when kana and meaning are given.
   */
  private resolveSeen(
    q: SeenInput,
    i: number,
    ctx: {
      index: NoteIndex<NoteWithDeck>;
      notes: Map<string, NoteWithDeck>;
      globalKeys: Map<string, NoteWithDeck>;
      defaultDeckName: string | null;
      deckFor: (name: string) => DeckInfo;
      w: Writes;
      register: (p: { insert: NoteInsert; cardIds: Map<Direction, string>; deck: DeckInfo }) => NoteWithDeck;
    },
  ): SeenResolution {
    const kana = cleanJa(q.kana);
    const kanji = cleanJa(q.kanji);
    if (!kana && !kanji) throw new UserError(`seen[${i}]: give kana (and kanji), or a plain kana/kanji string`);
    const found = (n: NoteWithDeck, created = false) => ({ note_id: n.id, faces: faceFields(n), created });
    let candidates: NoteWithDeck[] = [];
    if (kana) {
      const m = ctx.index.matchWord({ kanji, kana, deck: q.deck, meaning: q.meaning });
      if (m.status === "found") return found(m.note);
      candidates = m.candidates;
      if (m.status === "ambiguous")
        return {
          status: "ambiguous",
          reason: "several notes match; give kanji, deck or meaning",
          candidates: candidates.map(brief),
        };
      const same = ctx.globalKeys.get(`w:${wordKey(kanji, kana)}`);
      if (same) return found(same);
    } else {
      let hits = [...ctx.notes.values()].filter((n) => n.type === "word" && normJa(n.kanji) === kanji);
      if (hits.length > 1 && q.deck && hits.some((n) => n.deck_name === q.deck))
        hits = hits.filter((n) => n.deck_name === q.deck);
      if (hits.length === 1) return found(hits[0]!);
      if (hits.length > 1)
        return {
          status: "ambiguous",
          reason: "several notes have this kanji; give kana or deck",
          candidates: hits.map(brief),
        };
    }
    const meaning = clean(q.meaning);
    const deckName = clean(q.deck) ?? ctx.defaultDeckName;
    if (!kana || !meaning || !deckName)
      return {
        status: "unmatched",
        reason: !kana
          ? "no note with this kanji; give kana and meaning to create it"
          : !meaning
            ? "no such note; give meaning to create it"
            : "no such note and no deck to create it in",
        candidates: candidates.map(brief),
      };
    const deck = ctx.deckFor(deckName);
    const enabled = deck.default_directions ?? DEFAULT_WORD_DIRECTIONS;
    const p = this.planNewNote(ctx.w, deck, { type: "word", kanji, kana, meaning }, [...enabled], {});
    return found(ctx.register({ ...p, deck }), true);
  }

  private existingWordsFrom(notes: Iterable<NoteRow>) {
    const map = new Map<string, { id: string; planned?: boolean }>();
    for (const n of notes) if (n.type === "word") map.set(wordKey(n.kanji, n.kana), { id: n.id });
    return map;
  }

  private existingBasicsFrom(notes: Iterable<NoteRow>) {
    const map = new Map<string, { id: string }>();
    for (const n of notes) {
      if (n.type !== "basic") continue;
      map.set(basicKey(n.front, n.back), { id: n.id });
      if (n.external_id) map.set(`ext:${n.external_id}`, { id: n.id });
    }
    return map;
  }
}

/** Name the constraint behind a UNIQUE failure (nothing was written). */
export function uniqueMessage(msg: string) {
  return coreUniqueMessage(msg, JA_SCHEMA);
}

function faceFields(n: {
  type: NoteType;
  kanji: string | null;
  kana: string | null;
  meaning: string | null;
  front: string | null;
}) {
  return n.type === "word" ? { kanji: n.kanji, kana: n.kana, meaning: n.meaning } : { front: n.front };
}

/** What on_conflict "merge" may merge into (see Store.mergeContext). */
interface MergeContext {
  index: NoteIndex<NoteWithDeck>;
  notes: Map<string, NoteWithDeck>;
  cards: Map<string, CardRow[]>;
  /** Directions switched on so far in this batch, per note. */
  enabled: Map<string, Set<Direction>>;
}

const normMeaningLoose = (m: string | null | undefined) =>
  (m ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** BasicInput.accept → extra.alt_backs. */
function withAccept<T extends { accept?: string[] | null; extra?: Record<string, unknown> | null }>(b: T): T {
  if (!b.accept?.length) return b;
  const alts = b.accept.map((a) => String(a).trim()).filter(Boolean);
  return { ...b, extra: { ...(b.extra ?? {}), alt_backs: alts } };
}
