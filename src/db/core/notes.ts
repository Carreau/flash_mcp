import { type BaseNoteInsert, type BaseNoteFieldUpdate, type Writes } from "../writes";
import {
  type BrowseOptions,
  type SqlPart,
  type BrowseSort,
  parseJson,
  type NewOrder,
  type DeckInfo,
  type DeckRow,
  deckInfo,
  UserError,
  type CoreCardRow,
  basicDirections,
  clean,
  NEW_ORDERS,
  groupBy,
  type SearchNotesOptions,
  iso,
} from "./common";
import { formatLocal, parseTime } from "../../model/time";
import { STAGE_DAYS } from "../schema";
import { type BasicDirection, BASIC_DIRECTIONS } from "../../model/directions";
import { STATE_NAMES, RATING_NAMES } from "../../model/scheduler";
import { StoreBase } from "./base";

/** Decks, tags, and finding and editing notes. */
export class StoreNotes<
  D extends string = string,
  NI extends BaseNoteInsert = BaseNoteInsert,
  NU extends BaseNoteFieldUpdate = BaseNoteFieldUpdate,
> extends StoreBase<D, NI, NU> {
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
}
