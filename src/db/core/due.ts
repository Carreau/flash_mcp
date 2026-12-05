import { type BaseNoteInsert, type BaseNoteFieldUpdate } from "../writes";
import {
  groupBy,
  type DueQuery,
  HOUR,
  DEFAULT_SIBLING_GAP,
  type DueRow,
  UNLOCKS_PER_DAY,
  type NewToday,
  iso,
  DAY,
  LOAD_WINDOW_DAYS,
  MIN_DAILY_LOAD,
  DEFAULT_DAILY_LOAD,
  BACKLOG_FACTOR,
  UserError,
} from "./common";
import { RATING_NAMES } from "../../model/scheduler";
import { localDayBounds } from "../../model/time";
import { StoreReviews } from "./reviews";

/** What to review next, and the daily budget of new words. */
export class StoreDue<
  D extends string = string,
  NI extends BaseNoteInsert = BaseNoteInsert,
  NU extends BaseNoteFieldUpdate = BaseNoteFieldUpdate,
> extends StoreReviews<D, NI, NU> {
  /** session_start `unlocked_today`: words whose next direction opened (staged directions), with what to ask. */
  protected async unlockedToday(now: number) {
    if (!this.schema.stages) return [];
    const q = this.dueRowsQuery({}, now, true);
    const [settings, ...rs] = await this.db.batch([this.settingsStatement(), ...q.stmts]);
    const all = this.parseSettings(settings);
    if (!this.isStaged(all)) return [];
    const open = q.finish(rs, all).results.filter((r) => r.gated);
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
    if (opts.min_stability != null && Number.isFinite(opts.min_stability)) {
      where.push("c.state = 2 AND c.stability >= ?");
      vals.push(opts.min_stability);
    }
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
    /** settings: the user's, for the daily cap on staged directions (default 5). */
    const finish = (rs: readonly (D1Result | undefined)[], settings?: Record<string, unknown>) => {
      const cap = settings ? this.newCardSettingsFrom(settings).unlocks_per_day : UNLOCKS_PER_DAY;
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
        return opened.size < cap && !!opened.add(x.note_id);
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
    const due = dq.finish(rs.slice(i, (i += dq.stmts.length)), settings);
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
  dueSummaryQuery(now = this.clock(), opts: { sibling_gap_hours?: number } = {}) {
    const nt = this.newTodayQuery(now, this.tz());
    const dq = this.dueRowsQuery(opts, now, true);
    return {
      stmts: [this.settingsStatement(), ...nt.stmts, ...dq.stmts],
      finish: (rs: readonly (D1Result | undefined)[]) => {
        const budget = nt.finish(rs.slice(1, 1 + nt.stmts.length), this.parseSettings(rs[0]));
        const due = dq.finish(rs.slice(1 + nt.stmts.length), this.parseSettings(rs[0]));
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

  protected mapFeedback(r: D1Result | undefined) {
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
  protected moreNew(settings: Record<string, unknown>) {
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
}
