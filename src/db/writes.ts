import type { SchedState } from "../model/scheduler";
import { JA_SCHEMA, TOPIC_PREFIX, type LanguageSchema } from "./schema";

// Collects every write of one operation and turns it into a handful of
// set-based statements (`... FROM json_each(?)`), executed in one db.batch:
// atomic, and the statement count does not grow with the number of rows.
// D1 allows at most 100 bound parameters per statement and counts every
// statement of a batch as a query, so per-row statements don't scale.

const CHUNK = 500;
/** D1 limits a bound value to 2 MB; keep each JSON parameter well below. */
const MAX_PARAM_BYTES = 900_000;
const encoder = new TextEncoder();

/** Columns every language's notes table has (see LanguageTables). */
export interface BaseNoteInsert {
  id: string;
  deck_id: string;
  type: "word" | "basic";
  enabled_directions: string;
  notes: string | null;
  extra: string | null;
  external_id: string | null;
  trap: string | null;
}

/** A Japanese note insert (faces kanji/kana/meaning, front/back). */
export interface NoteInsert extends BaseNoteInsert {
  kanji: string | null;
  kana: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}

/**
 * Field update for one note. Only keys present are changed (a present key with
 * value null clears the column). `extra_merge` is a JSON object merged into the
 * stored extra (RFC 7396 json_patch); `extra` replaces it.
 */
export interface BaseNoteFieldUpdate {
  id: string;
  deck_id?: string;
  notes?: string | null;
  trap?: string | null;
  enabled_directions?: string;
  extra?: string | null;
  extra_merge?: string;
}

/** Japanese note update: the shared fields plus the ja face columns. */
export interface NoteFieldUpdate extends BaseNoteFieldUpdate {
  kanji?: string | null;
  kana?: string | null;
  meaning?: string | null;
  front?: string | null;
  back?: string | null;
}

export interface LogInsert {
  id: string;
  card_id: string;
  rating: number;
  reviewed_at: number;
  source: string;
  answer: string | null;
  session_id: string | null;
  /** 0 when the answer was judged correct but couldn't be checked (IME kanji). */
  verified: number;
  /** 0 for early (volunteered, not asked) answers: history only, no scheduling. */
  affects_schedule: number;
  /** Teacher feedback shown to the learner. */
  feedback?: string | null;
  /** JSON per-part result; only written when the schema logs parts (LanguageSchema.reviewParts). */
  parts?: string | null;
  /** Milliseconds from the prompt to the first key (review page only). */
  think_ms?: number | null;
  /** Milliseconds from the prompt to submitting the answer (review page only). */
  answer_ms?: number | null;
  /** The question was heard, read or both (review page only). */
  asked_via?: string | null;
}

/** Split rows into chunks of at most CHUNK rows and ~MAX_PARAM_BYTES of JSON. */
export function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 2;
  for (const x of xs) {
    const size = encoder.encode(JSON.stringify(x)).length + 1;
    if (size > MAX_PARAM_BYTES) throw new Error("A single row is too large to store");
    if (cur.length && (cur.length >= CHUNK || bytes + size > MAX_PARAM_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 2;
    }
    cur.push(x);
    bytes += size;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Writes for one language's tables (`schema`, default Japanese). Table names come from
 * `schema.tables`, the note face columns from `schema.notes.faceColumns`; NI / NU type the
 * note rows for that language.
 */
export class Writes<NI extends BaseNoteInsert = NoteInsert, NU extends BaseNoteFieldUpdate = NoteFieldUpdate> {
  /** Statements that must run before everything else (e.g. the session-close guard). */
  first: D1PreparedStatement[] = [];
  decks: { id: string; name: string; description: string | null; default_directions: string | null }[] = [];
  /** Arbitrary statements run first (e.g. deck updates). */
  pre: D1PreparedStatement[] = [];
  /** One merged update per note: UPDATE ... FROM with duplicate keys would apply an arbitrary one. */
  noteUpdates = new Map<string, NU>();
  clearTags: string[] = [];
  untag: [string, string][] = [];
  notes: NI[] = [];
  /** [card_id, note_id, direction]; cards start in the empty (new) state at `now`. */
  cards: [string, string, string][] = [];
  /** [card_id, suspended 0|1] */
  cardFlags: [string, number][] = [];
  tags: [string, string][] = [];
  logs: LogInsert[] = [];
  states: (SchedState & { id: string })[] = [];
  /** Cards created in this batch with an imported schedule: state set and kept as initial_state. */
  imported: (SchedState & { id: string })[] = [];
  /** [pending_answer id, review_log id]: answers graded by a review in this batch. */
  graded: [string, string][] = [];
  /** [note_id, session_id, seen_at]: "seen in a lesson" marks (note_seen); one per note and session, latest time wins. */
  seen: [string, string, number][] = [];
  /** Arbitrary statements run last (e.g. closing a study session). */
  post: D1PreparedStatement[] = [];

  constructor(
    private db: D1Database,
    private userId: string,
    private now: number,
    private emptyCard: SchedState,
    readonly schema: LanguageSchema = JA_SCHEMA,
  ) {}

  patchNote(u: NU) {
    const cur = this.noteUpdates.get(u.id);
    if (!cur) this.noteUpdates.set(u.id, { ...u });
    else {
      if (u.extra_merge && cur.extra_merge && !("extra" in u)) {
        u = { ...u, extra_merge: JSON.stringify({ ...JSON.parse(cur.extra_merge), ...JSON.parse(u.extra_merge) }) };
      }
      Object.assign(cur, u);
    }
  }

  addTags(noteId: string, tags: readonly string[] | undefined) {
    const all = [...new Set((tags ?? []).map((x) => x.trim()).filter(Boolean))];
    // One topic per note: of several topic tags given, the last wins.
    const topic = all.findLast((x) => x.startsWith(TOPIC_PREFIX));
    for (const t of all) if (!t.startsWith(TOPIC_PREFIX) || t === topic) this.tags.push([noteId, t]);
  }

  get empty() {
    return ![
      this.first,
      this.decks,
      this.pre,
      [...this.noteUpdates.values()],
      this.clearTags,
      this.untag,
      this.notes,
      this.cards,
      this.cardFlags,
      this.tags,
      this.logs,
      this.states,
      this.imported,
      this.graded,
      this.seen,
      this.post,
    ].some((a) => a.length);
  }

  /**
   * Retiring sentence cards (teacher request): a basic note with extra.retire_after_good = N has each
   * card suspended once its last N counted reviews are good or easy (none again / hard since).
   * Checked for the cards reviewed in this batch; each retirement is logged in card_nudges
   * (action suspend, reason "retired") so session_start can list them and unsuspending undoes it.
   */
  private retirements(): D1PreparedStatement[] {
    const ids = [...new Set(this.logs.filter((l) => l.affects_schedule).map((l) => l.card_id))];
    if (!ids.length) return [];
    const t = this.schema.tables;
    const due = `
      FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
      WHERE c.user_id = ?1 AND c.id IN (SELECT value FROM json_each(?2)) AND c.suspended = 0 AND n.type = 'basic'
        AND CAST(json_extract(n.extra, '$.retire_after_good') AS INTEGER) > 0
        AND (SELECT COUNT(*) FROM ${t.reviewLog} r
             WHERE r.card_id = c.id AND r.affects_schedule = 1 AND r.rating >= 3
               AND r.reviewed_at > COALESCE((SELECT MAX(b.reviewed_at) FROM ${t.reviewLog} b
                                             WHERE b.card_id = c.id AND b.affects_schedule = 1 AND b.rating < 3), -1)
            ) >= CAST(json_extract(n.extra, '$.retire_after_good') AS INTEGER)`;
    const list = JSON.stringify(ids);
    return [
      this.db
        .prepare(
          `INSERT INTO card_nudges (id, user_id, language, card_id, action, reason, created_at)
           SELECT lower(hex(randomblob(16))), ?1, ?3, c.id, 'suspend', 'retired', ?4 ${due}`,
        )
        .bind(this.userId, list, this.schema.language, this.now),
      this.db.prepare(`UPDATE ${t.cards} SET suspended = 1 WHERE id IN (SELECT c.id ${due})`).bind(this.userId, list),
    ];
  }

  statements(): D1PreparedStatement[] {
    const db = this.db;
    const u = this.userId;
    const t = this.schema.tables;
    const faces = this.schema.notes.faceColumns;
    const updatable = ["deck_id", ...faces, "notes", "trap", "enabled_directions"];
    const noteCols = ["id", "deck_id", "type", ...faces, "enabled_directions", "notes", "extra", "external_id", "trap"];
    const s: D1PreparedStatement[] = [...this.first];
    for (const c of chunks(this.decks)) {
      s.push(
        db
          .prepare(
            `INSERT INTO ${t.decks} (id, user_id, name, description, default_directions, created_at)
             SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.name'), json_extract(value, '$.description'),
                    json_extract(value, '$.default_directions'), ?3
             FROM json_each(?1)`,
          )
          .bind(JSON.stringify(c), u, this.now),
      );
    }
    s.push(...this.pre);
    for (const c of chunks([...this.noteUpdates.values()])) {
      // A column is set only when its key is present in the JSON object.
      const sets = updatable.map(
        (k) =>
          // Qualified: json_each has its own columns (key, value, type, root, ...) that would shadow a note column.
          `${k} = CASE WHEN json_type(j.value, '$.${k}') IS NULL THEN ${t.notes}.${k} ELSE json_extract(j.value, '$.${k}') END`,
      );
      sets.push(
        `extra = CASE WHEN json_type(j.value, '$.extra') IS NOT NULL THEN json_extract(j.value, '$.extra')
                      WHEN json_type(j.value, '$.extra_merge') IS NOT NULL
                        THEN json_patch(COALESCE(extra, '{}'), json_extract(j.value, '$.extra_merge'))
                      ELSE extra END`,
      );
      s.push(
        db
          .prepare(
            `UPDATE ${t.notes} SET ${sets.join(", ")}, updated_at = ?3
             FROM json_each(?1) AS j
             WHERE ${t.notes}.id = json_extract(j.value, '$.id') AND +${t.notes}.user_id = ?2`,
          )
          .bind(JSON.stringify(c), u, this.now),
      );
    }
    for (const c of chunks(this.clearTags)) {
      s.push(
        db
          .prepare(`DELETE FROM ${t.noteTags} WHERE note_id IN (SELECT value FROM json_each(?))`)
          .bind(JSON.stringify(c)),
      );
    }
    for (const c of chunks(this.untag)) {
      s.push(
        db
          .prepare(
            `DELETE FROM ${t.noteTags} WHERE EXISTS (SELECT 1 FROM json_each(?) j
               WHERE json_extract(j.value, '$[0]') = ${t.noteTags}.note_id AND json_extract(j.value, '$[1]') = ${t.noteTags}.tag)`,
          )
          .bind(JSON.stringify(c)),
      );
    }
    for (const c of chunks(this.notes)) {
      s.push(
        db
          .prepare(
            `INSERT INTO ${t.notes} (user_id, ${noteCols.join(", ")}, created_at, updated_at)
             SELECT ?2, ${noteCols.map((k) => `json_extract(value, '$.${k}')`).join(", ")}, ?3, ?3
             FROM json_each(?1) ORDER BY key`,
          )
          .bind(JSON.stringify(c), u, this.now),
      );
    }
    const e = this.emptyCard;
    for (const c of chunks(this.cards)) {
      s.push(
        db
          .prepare(
            `INSERT INTO ${t.cards} (id, user_id, note_id, direction, suspended, due, stability, difficulty,
               elapsed_days, scheduled_days, learning_steps, reps, lapses, state, last_review, created_at)
             SELECT json_extract(value, '$[0]'), ?2, json_extract(value, '$[1]'), json_extract(value, '$[2]'), 0,
               ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?3
             FROM json_each(?1) ORDER BY key`,
          )
          .bind(
            JSON.stringify(c),
            u,
            this.now,
            e.due,
            e.stability,
            e.difficulty,
            e.elapsed_days,
            e.scheduled_days,
            e.learning_steps,
            e.reps,
            e.lapses,
            e.state,
            e.last_review,
          ),
      );
    }
    const cols = [
      "due",
      "stability",
      "difficulty",
      "elapsed_days",
      "scheduled_days",
      "learning_steps",
      "reps",
      "lapses",
      "state",
      "last_review",
    ];
    for (const c of chunks(this.imported)) {
      s.push(
        db
          .prepare(
            `UPDATE ${t.cards} SET ${cols.map((k) => `${k} = json_extract(j.value, '$.${k}')`).join(", ")},
               initial_state = json_remove(j.value, '$.id')
             FROM json_each(?1) AS j
             WHERE ${t.cards}.id = json_extract(j.value, '$.id') AND +${t.cards}.user_id = ?2`,
          )
          .bind(JSON.stringify(c), u),
      );
    }
    for (const c of chunks(this.cardFlags)) {
      s.push(
        db
          .prepare(
            `UPDATE ${t.cards} SET suspended = json_extract(j.value, '$[1]') FROM json_each(?1) AS j
             WHERE ${t.cards}.id = json_extract(j.value, '$[0]') AND +${t.cards}.user_id = ?2`,
          )
          .bind(JSON.stringify(c), u),
      );
    }
    // One topic per note: a new topic:<x> tag replaces the note's other topic tags.
    for (const c of chunks(this.tags.filter(([, tag]) => tag.startsWith(TOPIC_PREFIX)))) {
      s.push(
        db
          .prepare(
            `DELETE FROM ${t.noteTags} WHERE substr(tag, 1, ${TOPIC_PREFIX.length}) = ?2 AND EXISTS (
               SELECT 1 FROM json_each(?1) j WHERE json_extract(j.value, '$[0]') = ${t.noteTags}.note_id
                 AND json_extract(j.value, '$[1]') <> ${t.noteTags}.tag)`,
          )
          .bind(JSON.stringify(c), TOPIC_PREFIX),
      );
    }
    for (const c of chunks(this.tags)) {
      s.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO ${t.noteTags} (note_id, tag)
             SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)`,
          )
          .bind(JSON.stringify(c)),
      );
    }
    const parts = this.schema.reviewParts ? [", parts", ", json_extract(value, '$.parts')"] : ["", ""];
    for (const c of chunks(this.logs)) {
      s.push(
        db
          .prepare(
            `INSERT INTO ${t.reviewLog} (id, user_id, card_id, rating, reviewed_at, source, answer, session_id, verified, affects_schedule, feedback, think_ms, answer_ms, asked_via${parts[0]}, created_at)
             SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.card_id'), json_extract(value, '$.rating'),
               json_extract(value, '$.reviewed_at'), json_extract(value, '$.source'), json_extract(value, '$.answer'),
               json_extract(value, '$.session_id'), json_extract(value, '$.verified'), json_extract(value, '$.affects_schedule'),
               json_extract(value, '$.feedback'), json_extract(value, '$.think_ms'), json_extract(value, '$.answer_ms'), json_extract(value, '$.asked_via')${parts[1]}, ?3
             FROM json_each(?1) ORDER BY key`,
          )
          .bind(JSON.stringify(c), u, this.now),
      );
    }
    for (const c of chunks(this.states)) {
      s.push(
        db
          .prepare(
            `UPDATE ${t.cards} SET ${cols.map((k) => `${k} = json_extract(j.value, '$.${k}')`).join(", ")}
             FROM json_each(?1) AS j
             WHERE ${t.cards}.id = json_extract(j.value, '$.id') AND +${t.cards}.user_id = ?2`,
          )
          .bind(JSON.stringify(c), u),
      );
    }
    for (const c of chunks(this.graded)) {
      s.push(
        db
          .prepare(
            `UPDATE ${t.pendingAnswers} SET graded_at = ?3, review_id = json_extract(j.value, '$[1]') FROM json_each(?1) AS j
             WHERE ${t.pendingAnswers}.id = json_extract(j.value, '$[0]') AND +${t.pendingAnswers}.user_id = ?2 AND +${t.pendingAnswers}.graded_at IS NULL`,
          )
          .bind(JSON.stringify(c), u, this.now),
        // The review that grades a waiting answer keeps how its question was asked.
        db
          .prepare(
            `UPDATE ${t.reviewLog} SET asked_via = p.asked_via FROM json_each(?1) AS j CROSS JOIN ${t.pendingAnswers} AS p
             WHERE ${t.reviewLog}.id = json_extract(j.value, '$[1]') AND +${t.reviewLog}.user_id = ?2
               AND p.id = json_extract(j.value, '$[0]') AND p.asked_via IS NOT NULL`,
          )
          .bind(JSON.stringify(c), u),
      );
    }
    for (const c of chunks(this.seen)) {
      s.push(
        db
          .prepare(
            `INSERT INTO note_seen (user_id, language, note_id, session_id, seen_at, created_at)
             SELECT ?2, ?3, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), ?4
             FROM json_each(?1) WHERE true
             ON CONFLICT (language, note_id, session_id) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)`,
          )
          .bind(JSON.stringify(c), u, this.schema.language, this.now),
      );
    }
    s.push(...this.retirements());
    s.push(...this.post);
    return s;
  }
}
