import { type BaseNoteInsert, type BaseNoteFieldUpdate, type Writes } from "../writes";
import {
  RATING_NAMES,
  RATINGS,
  STATE_NAMES,
  type SchedState,
  replay,
  applyReview,
  emptyState,
  type NudgeEvent,
  applyNudge,
  type RatingName,
} from "../../model/scheduler";
import {
  iso,
  DAY,
  type RatingContext,
  type CoreCardRow,
  type PendingRow,
  groupBy,
  type ReviewInput,
  UserError,
  clientId,
  type RateResult,
  intervalDays,
  type RatingEntry,
  type ReviewSource,
  parseJson,
  clean,
  validMs,
  validVia,
  pickState,
  SIBLING_PUSH_WEIGHT,
  SIBLING_PUSH_REASON,
  nudgeView,
  FIELD_MAX,
  type ScheduleArg,
  type NudgeInput,
  type EntryProblem,
  type NudgeFlags,
} from "./common";
import { STAGE_DAYS } from "../schema";
import { localDayBounds, parseTime } from "../../model/time";
import { StoreNotes } from "./notes";

/** Ratings, nudges, regrading and answers left for the teacher. */
export class StoreReviews<
  D extends string = string,
  NI extends BaseNoteInsert = BaseNoteInsert,
  NU extends BaseNoteFieldUpdate = BaseNoteFieldUpdate,
> extends StoreNotes<D, NI, NU> {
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

  /**
   * The reads of a rating batch as statements for ONE db.batch: the cards (`cardIds`, or with
   * `siblings` every card of their notes, or of `noteIds`), the teacher's later/sooner nudges of
   * the last 24 h on those siblings (planSiblingPushes), the answers waiting for grading of
   * `cardIds` (with `pending`), and which `reviewIds` already exist (idempotent retries).
   */
  protected ratingReadQuery(o: {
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

  protected async ratingRead(o: Parameters<StoreReviews<D, NI, NU>["ratingReadQuery"]>[0]) {
    const q = this.ratingReadQuery(o);
    return q.finish(q.stmts.length ? await this.db.batch(q.stmts) : []);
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
  protected mayPush(rating: number, r: { early?: boolean; verified?: boolean }) {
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
  protected async planSiblingPushes(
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

  /** Echo of a nudge's identifying fields for its problem entry. */
  protected nudgeEcho(it: NudgeInput) {
    const { weight: _w, due: _d, reason: _r, ...rest } = it;
    return Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null && v !== ""));
  }

  /**
   * Resolve nudges to cards: card_id as given, content forms through matchNudgeNotes (one card
   * for a direction, else all of the note's active cards). Unknown, ambiguous or repeated
   * entries become problems.
   */
  protected async nudgeTargets(items: readonly NudgeInput[]) {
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
          if (card.state === 0)
            return skipped("new card: nothing to push back; send the word as seen instead (or rate it)");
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
}
