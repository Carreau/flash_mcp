import { type BaseNoteInsert, type BaseNoteFieldUpdate, Writes } from "../writes";
import {
  type LanguageSchema,
  type LanguageTables,
  type StageWait,
  STAGE_DAYS,
  GROUP_PREFIX,
  TOPIC_PREFIX,
} from "../schema";
import { isValidTz, localDayBounds, parseTime } from "../../model/time";
import {
  UserError,
  uniqueMessage,
  type ScheduleArg,
  type CoreCardRow,
  groupBy,
  nudgeView,
  type NudgeInput,
  type NudgeNoteMatch,
  parseJson,
  TOPIC_DONE_PCT,
  clean,
  type NewCardSettings,
  DEFAULT_NEW_CARDS,
} from "./common";
import { emptyState, type SchedState, importedState, type NudgeEvent } from "../../model/scheduler";

/** What every other layer of the store uses: one user's connection, settings, cards and times. */
export class StoreBase<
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
  protected unlocksStartedQuery(now: number) {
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
  protected sessLang(alias = "") {
    return { sql: ` AND ${alias}language = ?`, vals: [this.schema.sessionLanguage] as unknown[] };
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
  protected cardsByIdsStatement(ids: readonly string[]) {
    return this.db
      .prepare(
        `SELECT c.* FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN ${this.t.cards} c ON c.id = j.value
         WHERE c.user_id = ?1 ORDER BY c.suspended, c.due, c.rowid`,
      )
      .bind(this.userId, JSON.stringify(ids));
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
   * Look-alike groups (see GROUP_PREFIX): for each note that joins a group in this batch (a group:<name>
   * tag it didn't have), the other notes' cards parked for that group (latest nudge: suspend with reason
   * "group:<name>", optionally followed by a space and more text) are unsuspended, logged as an
   * unsuspend nudge with reason "group:<name> joined" (session_start lists them as unparked_cards).
   */
  protected async unparkGroups(w: Writes<NI, NU>) {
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
  protected async replayData(cardIds: readonly string[]) {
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
  protected logNudge(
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

  /**
   * Content-addressed nudges (no card_id): find each one's note. Language stores override
   * this; invalid fields (unknown direction, nothing to match on) throw a UserError.
   */
  protected matchNudgeNotes(items: readonly NudgeInput[]): Promise<NudgeNoteMatch[]> {
    return Promise.resolve(items.map(() => ({ status: "unmatched", reason: "give card_id" })));
  }

  /** Count of reviews with teacher feedback the learner hasn't seen (`n`). */
  protected unseenFeedbackStatement() {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${this.t.reviewLog} WHERE user_id = ? AND feedback IS NOT NULL AND feedback_seen_at IS NULL`,
      )
      .bind(this.userId);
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
  protected topicSettings(all: Record<string, unknown>) {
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
      unlocks_per_day: num(mine.unlocks_per_day, DEFAULT_NEW_CARDS.unlocks_per_day),
    };
  }

  /** Change new_per_day / new_min / unlocks_per_day for this language; 0 <= new_min <= new_per_day <= 200, whole numbers. */
  async updateNewCardSettings(patch: Partial<NewCardSettings>) {
    const next = { ...(await this.getNewCardSettings()) };
    for (const k of ["new_per_day", "new_min", "unlocks_per_day"] as const) {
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

  /** Notes in the given order, presented like getNote; each language store implements it. */
  protected presentNotes(_ids: readonly string[]): Promise<unknown[]> {
    return Promise.reject(new Error("presentNotes is implemented by the language stores"));
  }
}
