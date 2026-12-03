// Teaching state (migrations/0020_teaching.sql, 0022_exercises.sql): the teacher's items, their results
// per exercise, the next lesson's plan and the exercises log. Written in session_end's batch (plan()), summarised in session_start
// (brief()), listed and edited between lessons by the teaching_items tool (list() / upsert()), shown
// on the app's debug page (view()). Shared by every language: rows carry the session language.
import {
  ITEM_KINDS,
  ITEM_RESULTS,
  ITEM_STATUSES,
  type ItemKind,
  type ItemResult,
  type ItemStatus,
  type ResultRow,
  proposeStatus,
} from "../model/teaching";
import { plainText } from "../model/furigana";
import { UserError, clean, iso } from "./core";

export interface TeachItemInput {
  id: string;
  kind?: ItemKind;
  title?: string;
  rule?: string | null;
  examples?: string[] | null;
  status?: ItemStatus;
  priority?: number;
  next_action?: string | null;
  note_ids?: string[] | null;
  /** Notes added to the item's links (note_ids replaces them). */
  add_note_ids?: string[] | null;
  /** Notes named by content (like reviews / nudges); the store resolves them into ref_note_ids. */
  note_refs?: Record<string, unknown>[] | null;
  /** Set by the store: note ids resolved from note_refs, added to the item's note_ids. */
  ref_note_ids?: string[];
  tags?: string[] | null;
}

interface TeachResultInput {
  item_id: string;
  result: ItemResult;
  hint_step?: number;
  by_ear?: boolean;
  first_try?: boolean;
  note?: string | null;
  /** When it happened (ISO, or local time in tz); default: the session_end call. */
  at?: string;
}

export interface TeachPlanInput {
  scene?: string | null;
  steps: { text: string; item_ids?: string[]; short_session?: boolean }[];
  notes?: string | null;
}

/** An exercise done in the lesson (session_end `exercises`). */
export interface ExerciseInput {
  prompt: string;
  prompt_en?: string | null;
  answer?: string | null;
  expected?: string | null;
  result: ItemResult;
  hint_step?: number;
  by_ear?: boolean;
  first_try?: boolean;
  /** Items it exercised: each gets an item result from it. */
  item_ids?: string[] | null;
  note?: string | null;
  at?: string;
}

/** A prompt's search key: no furigana markup, spaces or punctuation; NFKC, lower case. */
export function promptKey(s: string) {
  return plainText(s)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** session_end's teaching fields. */
export interface TeachingInput {
  items?: TeachItemInput[];
  item_results?: TeachResultInput[];
  exercises?: ExerciseInput[];
  plan?: TeachPlanInput | null;
  /** Apply the status changes the rules propose for the items with results in this batch. */
  accept_status_proposals?: boolean;
}

interface ItemRow {
  id: string;
  kind: ItemKind;
  title: string;
  rule: string | null;
  examples: string | null;
  status: ItemStatus;
  priority: number;
  next_action: string | null;
  note_ids: string | null;
  tags: string | null;
  created_at: number;
  updated_at: number;
  status_changed_at: number;
}

interface ResultDbRow {
  id: string;
  item_id: string;
  session_id: string;
  result: ItemResult;
  hint_step: number;
  by_ear: number;
  first_try: number;
  note: string | null;
  at: number;
}

const ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;
const RED_THREAD = "red-thread";
/** Queue order: what needs work first. */
const STATUS_RANK: Record<ItemStatus, number> = {
  first_slip: 0,
  demoted: 1,
  confirm_once: 2,
  queue: 3,
  new: 4,
  solid: 5,
};

const jsonArr = (v: string | null): string[] => {
  if (!v) return [];
  try {
    const a: unknown = JSON.parse(v);
    return Array.isArray(a) ? (a as string[]) : [];
  } catch {
    return [];
  }
};

function line(v: string | null | undefined, field: string, max: number) {
  const s = clean(v);
  if (s && s.length > max) throw new UserError(`${field} is too long (max ${max} characters)`);
  return s;
}

/** note_ids (JSON) plus the ids resolved from note_refs, without repeats (at most 50). */
function withRefs(ids: string | null, refs: readonly string[] | undefined) {
  if (!refs?.length) return ids;
  const all = [...new Set([...jsonArr(ids), ...refs])];
  if (all.length > 50) throw new UserError("An item links at most 50 notes (note_ids + add_note_ids + note_refs)");
  return JSON.stringify(all);
}

function list(v: string[] | null | undefined, field: string, maxItems: number, maxLen: number) {
  if (v == null) return null;
  if (v.length > maxItems) throw new UserError(`${field}: at most ${maxItems} entries`);
  const out = v.map((x) => line(x, field, maxLen)).filter((x): x is string => !!x);
  return out;
}

const present = (r: ItemRow) => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  ...(r.rule ? { rule: r.rule } : {}),
  ...(jsonArr(r.examples).length ? { examples: jsonArr(r.examples) } : {}),
  status: r.status,
  priority: r.priority,
  ...(r.next_action ? { next_action: r.next_action } : {}),
  ...(jsonArr(r.note_ids).length ? { note_ids: jsonArr(r.note_ids) } : {}),
  ...(jsonArr(r.tags).length ? { tags: jsonArr(r.tags) } : {}),
  updated_at: iso(r.updated_at),
});

const presentResult = (r: ResultDbRow) => ({
  result: r.result,
  hint_step: r.hint_step,
  by_ear: !!r.by_ear,
  first_try: !!r.first_try,
  ...(r.note ? { note: r.note } : {}),
  at: iso(r.at),
  session_id: r.session_id,
});

const toRule = (r: ResultDbRow): ResultRow => ({
  session_id: r.session_id,
  result: r.result,
  hint_step: r.hint_step,
  by_ear: !!r.by_ear,
  first_try: !!r.first_try,
  at: r.at,
});

export class Teaching {
  constructor(
    private db: D1Database,
    private userId: string,
    private language: string,
  ) {}

  private async items(ids: readonly string[]) {
    if (!ids.length) return new Map<string, ItemRow>();
    const { results } = await this.db
      .prepare(
        `SELECT * FROM teach_items WHERE user_id = ? AND language = ? AND id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, this.language, JSON.stringify([...new Set(ids)]))
      .all<ItemRow>();
    return new Map(results.map((r) => [r.id, r]));
  }

  private async resultsOf(ids: readonly string[], perItem?: number) {
    if (!ids.length) return new Map<string, ResultDbRow[]>();
    const { results } = await this.db
      .prepare(
        perItem
          ? `SELECT * FROM (SELECT r.*, ROW_NUMBER() OVER (PARTITION BY item_id ORDER BY at DESC) AS k FROM teach_item_results r
               WHERE user_id = ?1 AND language = ?2 AND item_id IN (SELECT value FROM json_each(?3))) WHERE k <= ?4 ORDER BY at`
          : `SELECT * FROM teach_item_results WHERE user_id = ?1 AND language = ?2 AND item_id IN (SELECT value FROM json_each(?3)) ORDER BY at`,
      )
      .bind(this.userId, this.language, JSON.stringify([...new Set(ids)]), ...(perItem ? [perItem] : []))
      .all<ResultDbRow>();
    const by = new Map<string, ResultDbRow[]>();
    for (const r of results) by.set(r.item_id, [...(by.get(r.item_id) ?? []), r]);
    return by;
  }

  /** Validate items and merge them with what is stored: the rows to write, created / updated ids. */
  private mergeItems(input: readonly TeachItemInput[], existing: Map<string, ItemRow>, now: number) {
    if (input.length > 200) throw new UserError("At most 200 items per call");
    const rows = new Map<string, ItemRow>();
    const created: string[] = [];
    const updated: string[] = [];
    input.forEach((it, i) => {
      const at = `items[${i}]`;
      const id = (it.id ?? "").trim();
      if (!ID_RE.test(id)) throw new UserError(`${at}: id must be a short slug (letters, digits, . _ -), max 64`);
      if (it.kind != null && !ITEM_KINDS.includes(it.kind))
        throw new UserError(`${at}: kind must be one of ${ITEM_KINDS.join(", ")}`);
      if (it.status != null && !ITEM_STATUSES.includes(it.status))
        throw new UserError(`${at}: status must be one of ${ITEM_STATUSES.join(", ")}`);
      if (it.priority != null && (!Number.isInteger(it.priority) || Math.abs(it.priority) > 1000))
        throw new UserError(`${at}: priority must be a whole number between -1000 and 1000`);
      const cur = rows.get(id) ?? existing.get(id);
      const title = it.title !== undefined ? line(it.title, `${at}.title`, 200) : cur?.title;
      const kind = it.kind ?? cur?.kind;
      if (!kind || !title) throw new UserError(`${at}: a new item needs kind and title (no item "${id}" yet)`);
      const json = (v: string[] | null | undefined, field: string, n: number, len: number, old: string | null) =>
        v === undefined ? old : v === null ? null : JSON.stringify(list(v, `${at}.${field}`, n, len));
      const status = it.status ?? cur?.status ?? "new";
      const row: ItemRow = {
        id,
        kind,
        title,
        rule: it.rule !== undefined ? line(it.rule, `${at}.rule`, 500) : (cur?.rule ?? null),
        examples: json(it.examples, "examples", 20, 500, cur?.examples ?? null),
        status,
        priority: it.priority ?? cur?.priority ?? 0,
        next_action:
          it.next_action !== undefined ? line(it.next_action, `${at}.next_action`, 500) : (cur?.next_action ?? null),
        note_ids: withRefs(json(it.note_ids, "note_ids", 50, 64, cur?.note_ids ?? null), [
          ...(list(it.add_note_ids, `${at}.add_note_ids`, 50, 64) ?? []),
          ...(it.ref_note_ids ?? []),
        ]),
        tags: json(it.tags, "tags", 20, 50, cur?.tags ?? null),
        created_at: cur?.created_at ?? now,
        updated_at: now,
        status_changed_at: cur && cur.status === status ? cur.status_changed_at : now,
      };
      if (!existing.has(id) && !rows.has(id)) created.push(id);
      else if (!updated.includes(id) && !created.includes(id)) updated.push(id);
      rows.set(id, row);
    });
    return { rows, created, updated };
  }

  private upsertStatement(r: ItemRow) {
    return this.db
      .prepare(
        `INSERT INTO teach_items (user_id, language, id, kind, title, rule, examples, status, priority, next_action, note_ids, tags,
           created_at, updated_at, status_changed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT (user_id, language, id) DO UPDATE SET kind = ?4, title = ?5, rule = ?6, examples = ?7, status = ?8,
           priority = ?9, next_action = ?10, note_ids = ?11, tags = ?12, updated_at = ?14, status_changed_at = ?15`,
      )
      .bind(
        this.userId,
        this.language,
        r.id,
        r.kind,
        r.title,
        r.rule,
        r.examples,
        r.status,
        r.priority,
        r.next_action,
        r.note_ids,
        r.tags,
        r.created_at,
        r.updated_at,
        r.status_changed_at,
      );
  }

  /**
   * session_end's teaching part: validate (throws, nothing written), then the statements to run
   * in the session's batch and the report. Results for unknown items are skipped and reported.
   * null when the input has no teaching fields.
   */
  async plan(input: TeachingInput, sessionId: string, now: number, parseAt: (v: string | undefined) => number) {
    const itemsIn = input.items ?? [];
    const exercisesIn = input.exercises ?? [];
    if (exercisesIn.length > 200) throw new UserError("At most 200 exercises per session_end");
    // An exercise with item_ids is also one item result per item.
    const resultsIn: (TeachResultInput & { from?: string })[] = [
      ...(input.item_results ?? []),
      ...exercisesIn.flatMap((x, i) =>
        (x.item_ids ?? []).map((item_id) => ({
          item_id,
          result: x.result,
          hint_step: x.hint_step,
          by_ear: x.by_ear,
          first_try: x.first_try,
          note: x.note,
          at: x.at,
          from: `exercises[${i}]`,
        })),
      ),
    ];
    if (!itemsIn.length && !resultsIn.length && !exercisesIn.length && !input.plan) return null;
    if (resultsIn.length > 300)
      throw new UserError("At most 300 item_results per session_end (exercises' item_ids included)");
    const steps = input.plan?.steps ?? [];
    if (input.plan && (!Array.isArray(steps) || steps.length > 30))
      throw new UserError("plan.steps: give a list of at most 30 steps");

    const referenced = [
      ...itemsIn.map((x) => (x.id ?? "").trim()),
      ...resultsIn.map((r) => r.item_id),
      ...steps.flatMap((s) => s.item_ids ?? []),
    ];
    const existing = await this.items(referenced);
    const { rows, created, updated } = this.mergeItems(itemsIn, existing, now);
    const known = (id: string) => rows.get(id) ?? existing.get(id);

    const problems: { index?: number; field: string; item_id: string; reason: string }[] = [];
    const newResults: ResultDbRow[] = [];
    resultsIn.forEach((r, i) => {
      const at = r.from ?? `item_results[${i}]`;
      if (!ITEM_RESULTS.includes(r.result))
        throw new UserError(`${at}: result must be one of ${ITEM_RESULTS.join(", ")}`);
      const hint = r.hint_step ?? 0;
      if (!Number.isInteger(hint) || hint < 0 || hint > 4) throw new UserError(`${at}: hint_step is 0 to 4`);
      let t: number;
      try {
        t = parseAt(r.at);
      } catch (e) {
        throw new UserError(`${at}: ${(e as Error).message}`);
      }
      const note = line(r.note, `${at}.note`, 500);
      if (!known(r.item_id)) {
        problems.push({
          index: i,
          field: r.from ? `${r.from}.item_ids` : "item_results",
          item_id: r.item_id,
          reason: "no such item: create it in items (kind, title) in the same call",
        });
        return;
      }
      newResults.push({
        id: crypto.randomUUID(),
        item_id: r.item_id,
        session_id: sessionId,
        result: r.result,
        hint_step: hint,
        by_ear: r.by_ear === false ? 0 : 1,
        // Default: a plain "right" / "unprompted" was the first try; a hint or a wrong answer wasn't.
        first_try: (r.first_try ?? (r.result !== "wrong" && r.result !== "right_after_hint")) ? 1 : 0,
        note,
        at: t,
      });
    });
    const planStmt = input.plan ? this.planStatement(input.plan, sessionId, now, (id) => !!known(id), problems) : null;

    // Status proposals for items with results now, unless the teacher set the status in this call.
    const withResults = [...new Set(newResults.map((r) => r.item_id))];
    const stored = await this.resultsOf(withResults);
    const proposals: { item_id: string; from: ItemStatus; to: ItemStatus; reason: string; applied: boolean }[] = [];
    const explicit = new Set(itemsIn.filter((x) => x.status != null).map((x) => x.id.trim()));
    for (const id of withResults) {
      if (explicit.has(id)) continue;
      const item = known(id)!;
      const all = [...(stored.get(id) ?? []), ...newResults.filter((r) => r.item_id === id)].map(toRule);
      const p = proposeStatus(item, all, sessionId);
      if (!p || p.to === item.status) continue;
      const applied = !!input.accept_status_proposals;
      proposals.push({ item_id: id, from: item.status, to: p.to, reason: p.reason, applied });
      if (applied) rows.set(id, { ...item, status: p.to, status_changed_at: now, updated_at: now });
    }

    const ex = await this.planExercises(exercisesIn, sessionId, now, parseAt);

    const stmts: D1PreparedStatement[] = [...rows.values()].map((r) => this.upsertStatement(r));
    if (ex.stmt) stmts.push(ex.stmt);
    if (newResults.length)
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO teach_item_results (id, user_id, language, item_id, session_id, result, hint_step, by_ear, first_try, note, at, created_at)
             SELECT json_extract(value, '$.id'), ?2, ?3, json_extract(value, '$.item_id'), json_extract(value, '$.session_id'),
               json_extract(value, '$.result'), json_extract(value, '$.hint_step'), json_extract(value, '$.by_ear'),
               json_extract(value, '$.first_try'), json_extract(value, '$.note'), json_extract(value, '$.at'), ?4
             FROM json_each(?1)`,
          )
          .bind(JSON.stringify(newResults), this.userId, this.language, now),
      );
    if (planStmt) stmts.push(planStmt);
    const report = {
      ...(created.length ? { items_created: created } : {}),
      ...(updated.length ? { items_updated: updated } : {}),
      ...(newResults.length ? { results_saved: newResults.length } : {}),
      ...(input.plan ? { plan_saved: true } : {}),
      ...(exercisesIn.length ? { exercises_saved: exercisesIn.length } : {}),
      ...(ex.reused.length ? { reused_prompts: ex.reused } : {}),
      ...(proposals.length ? { status_proposals: proposals } : {}),
      ...(problems.length ? { problems } : {}),
    };
    return { stmts, report };
  }

  /**
   * session_end `exercises`: validated rows and their insert statement; `reused` lists the prompts
   * already used in an earlier exercise (same key), with when they were first used (saved anyway).
   */
  private async planExercises(
    input: readonly ExerciseInput[],
    sessionId: string,
    now: number,
    parseAt: (v: string | undefined) => number,
  ) {
    if (!input.length) return { stmt: null, reused: [] };
    const rows = input.map((x, i) => {
      const at = `exercises[${i}]`;
      const prompt = line(x.prompt, `${at}.prompt`, 1000);
      if (!prompt) throw new UserError(`${at}: prompt is required`);
      if (!ITEM_RESULTS.includes(x.result))
        throw new UserError(`${at}: result must be one of ${ITEM_RESULTS.join(", ")}`);
      const hint = x.hint_step ?? 0;
      if (!Number.isInteger(hint) || hint < 0 || hint > 4) throw new UserError(`${at}: hint_step is 0 to 4`);
      let t: number;
      try {
        t = parseAt(x.at);
      } catch (e) {
        throw new UserError(`${at}: ${(e as Error).message}`);
      }
      const ids = [...new Set((x.item_ids ?? []).map((s) => s.trim()).filter(Boolean))];
      return {
        id: crypto.randomUUID(),
        session_id: sessionId,
        prompt,
        prompt_key: promptKey(prompt),
        prompt_en: line(x.prompt_en, `${at}.prompt_en`, 1000),
        answer: line(x.answer, `${at}.answer`, 1000),
        expected: line(x.expected, `${at}.expected`, 1000),
        result: x.result,
        hint_step: hint,
        by_ear: x.by_ear === false ? 0 : 1,
        item_ids: ids.length ? JSON.stringify(ids) : null,
        note: line(x.note, `${at}.note`, 500),
        at: t,
      };
    });
    const { results: earlier } = await this.db
      .prepare(
        `SELECT prompt_key, MIN(at) AS first_at, COUNT(*) AS n FROM exercises
         WHERE user_id = ? AND language = ? AND prompt_key IN (SELECT value FROM json_each(?)) GROUP BY prompt_key`,
      )
      .bind(this.userId, this.language, JSON.stringify(rows.map((r) => r.prompt_key)))
      .all<{ prompt_key: string; first_at: number; n: number }>();
    const used = new Map(earlier.map((e) => [e.prompt_key, e]));
    const reused = rows.flatMap((r, index) => {
      const e = used.get(r.prompt_key);
      return e && r.prompt_key ? [{ index, prompt: r.prompt, times_before: e.n, first_used_at: iso(e.first_at) }] : [];
    });
    const cols = Object.keys(rows[0]!);
    const stmt = this.db
      .prepare(
        `INSERT INTO exercises (user_id, language, ${cols.join(", ")}, created_at)
         SELECT ?2, ?3, ${cols.map((c) => `json_extract(value, '$.${c}')`).join(", ")}, ?4 FROM json_each(?1)`,
      )
      .bind(JSON.stringify(rows), this.userId, this.language, now);
    return { stmt, reused };
  }

  /**
   * teaching_items `exercises`: past exercises, newest first. query matches the prompt (ignoring
   * furigana, spaces and punctuation), prompt_en or the answer; session_id rebuilds one lesson's log.
   */
  async searchExercises(opts: { query?: string; session_id?: string; item_id?: string; limit?: number }) {
    const where = ["user_id = ?", "language = ?"];
    const vals: unknown[] = [this.userId, this.language];
    const q = opts.query?.trim();
    if (q) {
      const like = (v: string) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        `(prompt_key LIKE ? ESCAPE '\\' OR lower(prompt_en) LIKE ? ESCAPE '\\' OR lower(answer) LIKE ? ESCAPE '\\')`,
      );
      vals.push(like(promptKey(q) || q.toLowerCase()), like(q.toLowerCase()), like(q.toLowerCase()));
    }
    if (opts.session_id) {
      where.push("session_id = ?");
      vals.push(opts.session_id);
    }
    if (opts.item_id) {
      where.push("EXISTS (SELECT 1 FROM json_each(item_ids) WHERE value = ?)");
      vals.push(opts.item_id);
    }
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)));
    const { results } = await this.db
      .prepare(
        `SELECT *, COUNT(*) OVER () AS total FROM exercises WHERE ${where.join(" AND ")} ORDER BY at DESC, created_at DESC LIMIT ?`,
      )
      .bind(...vals, limit)
      .all<Record<string, unknown> & { total: number; at: number; by_ear: number; item_ids: string | null }>();
    return {
      total: results[0]?.total ?? 0,
      exercises: results.map((r) => ({
        prompt: r.prompt,
        ...(r.prompt_en ? { prompt_en: r.prompt_en } : {}),
        ...(r.answer ? { answer: r.answer } : {}),
        ...(r.expected ? { expected: r.expected } : {}),
        result: r.result,
        ...(r.hint_step ? { hint_step: r.hint_step } : {}),
        by_ear: !!r.by_ear,
        ...(r.item_ids ? { item_ids: jsonArr(r.item_ids) } : {}),
        ...(r.note ? { note: r.note } : {}),
        at: iso(r.at),
        session_id: r.session_id,
      })),
    };
  }

  /**
   * A plan as the statement that stores it (the latest plan is the one session_start returns).
   * Steps naming unknown items are kept and reported. `sessionId` is "" for a plan written
   * between lessons (teaching_items).
   */
  private planStatement(
    plan: TeachPlanInput,
    sessionId: string,
    now: number,
    known: (id: string) => boolean,
    problems: { index?: number; field: string; item_id: string; reason: string }[],
  ) {
    const steps = plan.steps ?? [];
    if (!Array.isArray(steps) || steps.length > 30) throw new UserError("plan.steps: give a list of at most 30 steps");
    const planSteps = steps.map((s, i) => {
      const text = line(s.text, `plan.steps[${i}].text`, 500);
      if (!text) throw new UserError(`plan.steps[${i}]: text is required`);
      const ids = s.item_ids ?? [];
      for (const id of ids)
        if (!known(id))
          problems.push({ index: i, field: "plan.steps", item_id: id, reason: "no such item (kept in the plan)" });
      return { text, ...(ids.length ? { item_ids: ids } : {}), ...(s.short_session ? { short_session: true } : {}) };
    });
    return this.db
      .prepare(
        `INSERT INTO teach_plans (id, user_id, language, session_id, scene, steps, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        this.userId,
        this.language,
        sessionId,
        line(plan.scene, "plan.scene", 200),
        JSON.stringify(planSteps),
        line(plan.notes, "plan.notes", 2000),
        now,
      );
  }

  /** The latest plan, if any. */
  private async latestPlan() {
    const p = await this.db
      .prepare(
        `SELECT session_id, scene, steps, notes, created_at FROM teach_plans WHERE user_id = ? AND language = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(this.userId, this.language)
      .first<{ session_id: string; scene: string | null; steps: string; notes: string | null; created_at: number }>();
    if (!p) return null;
    return {
      ...(p.scene ? { scene: p.scene } : {}),
      steps: JSON.parse(p.steps) as unknown[],
      ...(p.notes ? { notes: p.notes } : {}),
      written_at: iso(p.created_at),
      ...(p.session_id ? { session_id: p.session_id } : {}),
    };
  }

  /**
   * session_start's teaching block: the plan, the queue (items not solid, highest priority first;
   * among equal priorities first_slip, demoted, confirm_once, queue, new) with each item's latest result,
   * the red-thread items (tag "red-thread") and counts per status. null when nothing is stored.
   */
  async brief(queueLimit = 12) {
    const [plan, all] = await Promise.all([
      this.latestPlan(),
      this.db
        .prepare(`SELECT * FROM teach_items WHERE user_id = ? AND language = ?`)
        .bind(this.userId, this.language)
        .all<ItemRow>()
        .then((r) => r.results),
    ]);
    if (!plan && !all.length) return null;
    const queue = all
      .filter((r) => r.status !== "solid")
      .sort(
        (a, b) =>
          b.priority - a.priority || STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.updated_at - b.updated_at,
      )
      .slice(0, queueLimit);
    const red = all.filter((r) => jsonArr(r.tags).includes(RED_THREAD));
    const latest = await this.resultsOf(
      [...queue, ...red].map((r) => r.id),
      1,
    );
    const short = (r: ItemRow) => {
      const l = latest.get(r.id)?.[0];
      return {
        id: r.id,
        kind: r.kind,
        title: r.title,
        status: r.status,
        ...(r.priority ? { priority: r.priority } : {}),
        ...(r.next_action ? { next_action: r.next_action } : {}),
        ...(l ? { latest: { result: l.result, hint_step: l.hint_step, at: iso(l.at) } } : {}),
      };
    };
    const counts: Partial<Record<ItemStatus, number>> = {};
    for (const r of all) counts[r.status] = (counts[r.status] ?? 0) + 1;
    return {
      ...(plan ? { plan } : {}),
      queue: queue.map(short),
      ...(red.length ? { red_thread: red.map(short) } : {}),
      items_by_status: counts,
    };
  }

  /** teaching_items: create or edit items between lessons (no results), then list. */
  async upsert(items: readonly TeachItemInput[], now: number, plan?: TeachPlanInput | null) {
    const steps = plan?.steps ?? [];
    const existing = await this.items([
      ...items.map((x) => (x.id ?? "").trim()),
      ...(Array.isArray(steps) ? steps.flatMap((s) => s.item_ids ?? []) : []),
    ]);
    const { rows, created, updated } = this.mergeItems(items, existing, now);
    const problems: { index?: number; field: string; item_id: string; reason: string }[] = [];
    const stmts = [...rows.values()].map((r) => this.upsertStatement(r));
    if (plan) stmts.push(this.planStatement(plan, "", now, (id) => rows.has(id) || existing.has(id), problems));
    if (stmts.length) await this.db.batch(stmts);
    return { created, updated, plan_saved: !!plan, problems };
  }

  /** teaching_items: items filtered by ids / status / kind / tag, each with its latest results. */
  async list(opts: { ids?: string[]; status?: ItemStatus[]; kind?: ItemKind; tag?: string; results?: number }) {
    const where = ["user_id = ?", "language = ?"];
    const vals: unknown[] = [this.userId, this.language];
    if (opts.ids?.length) {
      where.push("id IN (SELECT value FROM json_each(?))");
      vals.push(JSON.stringify(opts.ids));
    }
    if (opts.status?.length) {
      where.push("status IN (SELECT value FROM json_each(?))");
      vals.push(JSON.stringify(opts.status));
    }
    if (opts.kind) {
      where.push("kind = ?");
      vals.push(opts.kind);
    }
    if (opts.tag) {
      where.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)");
      vals.push(opts.tag);
    }
    const { results } = await this.db
      .prepare(`SELECT * FROM teach_items WHERE ${where.join(" AND ")} ORDER BY priority DESC, id`)
      .bind(...vals)
      .all<ItemRow>();
    const n = Math.min(opts.results ?? 3, 20);
    const res = n
      ? await this.resultsOf(
          results.map((r) => r.id),
          n,
        )
      : new Map<string, ResultDbRow[]>();
    return results.map((r) => ({ ...present(r), results: (res.get(r.id) ?? []).map(presentResult) }));
  }

  /**
   * teaching_items export (markdown, to replace the teacher's project documents): "handoff" = the plan
   * and the whole queue (items not solid, in brief order) plus the red thread; "settled" = the solid
   * items. `day` formats a time as a local date.
   */
  async exportMd(view: "handoff" | "settled", day: (ms: number) => string) {
    const [plan, all] = await Promise.all([
      this.latestPlan(),
      this.db
        .prepare(`SELECT * FROM teach_items WHERE user_id = ? AND language = ?`)
        .bind(this.userId, this.language)
        .all<ItemRow>()
        .then((r) => r.results),
    ]);
    const lines: string[] = [];
    const flat = (v: string) => v.replace(/\s*\n\s*/g, " ");
    if (view === "settled") {
      const solid = all
        .filter((r) => r.status === "solid")
        .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
      lines.push(`## Solid items (${solid.length})`);
      for (const r of solid)
        lines.push(
          `- **${flat(r.title)}** (${r.kind}, since ${day(r.status_changed_at)}; ${r.id})${r.rule ? ` — ${flat(r.rule)}` : ""}`,
        );
      return lines;
    }
    if (plan) {
      lines.push(`## Plan${plan.written_at ? ` (written ${plan.written_at.slice(0, 10)})` : ""}`);
      if (plan.scene) lines.push(`scene: ${flat(plan.scene)}`);
      (plan.steps as TeachPlanInput["steps"]).forEach((st, i) =>
        lines.push(
          `${i + 1}. ${flat(st.text)}${st.item_ids?.length ? ` [${st.item_ids.join(", ")}]` : ""}${st.short_session ? " (short session)" : ""}`,
        ),
      );
      if (plan.notes) lines.push(`notes: ${flat(plan.notes)}`);
      lines.push("");
    }
    const queue = all
      .filter((r) => r.status !== "solid")
      .sort(
        (a, b) =>
          b.priority - a.priority || STATUS_RANK[a.status] - STATUS_RANK[b.status] || a.updated_at - b.updated_at,
      );
    const red = all.filter((r) => jsonArr(r.tags).includes(RED_THREAD));
    const latest = await this.resultsOf(
      [...queue, ...red].map((r) => r.id),
      1,
    );
    const line = (r: ItemRow) => {
      const l = latest.get(r.id)?.[0];
      const meta = [r.kind, r.status, r.priority ? `p${r.priority}` : "", r.id].filter(Boolean).join(" · ");
      const rest = [
        r.next_action ? `next: ${flat(r.next_action)}` : "",
        l ? `latest: ${l.result}${l.hint_step ? ` (hint ${l.hint_step})` : ""} ${day(l.at)}` : "",
      ].filter(Boolean);
      return `- **${flat(r.title)}** (${meta})${rest.length ? ` — ${rest.join("; ")}` : ""}`;
    };
    lines.push(`## Queue (${queue.length})`, ...queue.map(line));
    if (red.length) lines.push("", `## Red thread (${red.length})`, ...red.map(line));
    return lines;
  }

  /** The app's debug page: every item with all its results, and the last plans. */
  async view() {
    const [items, plans] = await Promise.all([
      this.list({ results: 20 }),
      this.db
        .prepare(
          `SELECT session_id, scene, steps, notes, created_at FROM teach_plans WHERE user_id = ? AND language = ? ORDER BY created_at DESC LIMIT 5`,
        )
        .bind(this.userId, this.language)
        .all<{ session_id: string; scene: string | null; steps: string; notes: string | null; created_at: number }>()
        .then((r) => r.results),
    ]);
    return {
      items,
      plans: plans.map((p) => ({
        session_id: p.session_id,
        scene: p.scene,
        steps: JSON.parse(p.steps) as unknown[],
        notes: p.notes,
        written_at: iso(p.created_at),
      })),
    };
  }
}
