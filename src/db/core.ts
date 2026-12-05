import { type BaseNoteInsert, type BaseNoteFieldUpdate } from "./writes";
import {
  DAY,
  round2,
  STREAK_LOOKBACK_DAYS,
  STAB_BINS,
  zeros,
  STABLE_DAYS,
  SLOT_MS,
  HARDEST_MAX,
  type DayActivity,
  type RetentionCounts,
  TARGET_RETENTION,
} from "./core/common";
import { formatLocal, parseTime } from "../model/time";
import { StoreLessons } from "./core/lessons";

// Language-neutral store core: everything that only needs cards, review history,
// pending answers, decks and study sessions, parameterised by one language's table
// names (LanguageSchema). A language store (Japanese: src/db/store.ts) extends
// StoreCore and adds its note model: faces, directions, parsing, identity keys,
// content matching, prompts. See docs/store-core.md.
// Its layers, each using only the ones before it: core/base, notes, reviews, due, lessons, and this file (stats).

export {
  type ReviewSource,
  UserError,
  mapEntries,
  FIELD_MAX,
  type NewCardSettings,
  type NewToday,
  type CoreCardRow,
  BROWSE_SORTS,
  BROWSE_STATES,
  BROWSE_DUE,
  BROWSE_LINKS,
  type BrowseOptions,
  type SearchNotesOptions,
  type SessionStartOptions,
  type SqlPart,
  type DeckInfo,
  basicDirections,
  newBasicDirections,
  type NudgeInput,
  type EntryProblem,
  type NudgeNoteMatch,
  type ScheduleArg,
  type SeenResolution,
  clean,
  parseJson,
  iso,
  intervalDays,
  activeCardDirections,
  round2,
  groupBy,
  dedupe,
  uniqueMessage,
} from "./core/common";
export { compactSessionEnd, dryRunSessionEnd, nudgeOutcome } from "./core/session-result";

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
> extends StoreLessons<D, NI, NU> {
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
