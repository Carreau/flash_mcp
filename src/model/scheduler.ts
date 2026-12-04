import { createEmptyCard, fsrs, type Card, Rating, State } from "ts-fsrs";

// FSRS card state as stored in the `cards` table (times in epoch ms).
export interface SchedState {
  due: number;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  state: number;
  last_review: number | null;
}

export const RATINGS = { again: Rating.Again, hard: Rating.Hard, good: Rating.Good, easy: Rating.Easy } as const;
export type RatingName = keyof typeof RATINGS;
export const RATING_NAMES: Record<number, RatingName> = { 1: "again", 2: "hard", 3: "good", 4: "easy" };
export const STATE_NAMES: Record<number, string> = {
  [State.New]: "new",
  [State.Learning]: "learning",
  [State.Review]: "review",
  [State.Relearning]: "relearning",
};

const scheduler = fsrs({ enable_fuzz: true, enable_short_term: true });

function toCard(s: SchedState): Card {
  return {
    due: new Date(s.due),
    stability: s.stability,
    difficulty: s.difficulty,
    elapsed_days: s.elapsed_days,
    scheduled_days: s.scheduled_days,
    learning_steps: s.learning_steps,
    reps: s.reps,
    lapses: s.lapses,
    state: s.state,
    last_review: s.last_review == null ? undefined : new Date(s.last_review),
  };
}

function fromCard(c: Card): SchedState {
  return {
    due: c.due.getTime(),
    stability: c.stability,
    difficulty: c.difficulty,
    elapsed_days: c.elapsed_days,
    scheduled_days: c.scheduled_days,
    learning_steps: c.learning_steps,
    reps: c.reps,
    lapses: c.lapses,
    state: c.state,
    last_review: c.last_review ? c.last_review.getTime() : null,
  };
}

export function emptyState(createdAt: number): SchedState {
  return fromCard(createEmptyCard(new Date(createdAt)));
}

/** Apply one review on top of the current state. */
export function applyReview(s: SchedState, rating: number, at: number): SchedState {
  return fromCard(scheduler.next(toCard(s), new Date(at), rating).card);
}

const DAY = 86_400_000;

/**
 * A schedule change that is not a review (teacher nudge or sibling push), replayed in time order:
 * - later: `weight` (0..1) of what a good review would give; a new card becomes a review card;
 * - sooner: due at `at` at the latest; due: due at `due`; reset: back to new, earlier reviews don't count.
 */
export type NudgeEvent =
  | { type: "later"; at: number; weight: number }
  | { type: "sooner"; at: number }
  | { type: "due"; at: number; due: number }
  | { type: "reset"; at: number };

export function applyNudge(s: SchedState, e: NudgeEvent): SchedState {
  switch (e.type) {
    case "later": {
      // A good on a new card only starts the 10-minute learning steps, so easy is the reference there.
      const isNew = s.state === STATE_NEW;
      const next = applyReview(s, isNew ? Rating.Easy : Rating.Good, e.at);
      // Never earlier than the current due date; reps and lapses don't change.
      const due = Math.max(s.due, Math.round(e.at + e.weight * (next.due - e.at)));
      return {
        ...(isNew ? next : s),
        stability: isNew ? e.weight * next.stability : s.stability + e.weight * (next.stability - s.stability),
        due,
        last_review: e.at,
        elapsed_days: 0,
        scheduled_days: Math.round((due - e.at) / DAY),
        reps: s.reps,
        lapses: s.lapses,
      };
    }
    case "sooner":
      // No lapse: the next real review decides.
      return { ...s, due: Math.min(s.due, e.at) };
    case "due":
      return { ...s, due: e.due };
    case "reset":
      return { ...emptyState(e.at), last_review: e.at };
  }
}

/**
 * Rebuild a card's state from its reviews and nudges, in time order. Used when a review arrives
 * with a timestamp earlier than the card's last review (e.g. ratings from a lesson entered the
 * next day, after a self-review already happened) or is regraded. `initial`: an imported schedule,
 * which already accounts for everything up to its last_review.
 */
export function replay(
  createdAt: number,
  reviews: ReadonlyArray<{ rating: number; reviewed_at: number }>,
  initial?: SchedState | null,
  nudges: readonly NudgeEvent[] = [],
): SchedState {
  const from = initial?.last_review ?? -Infinity;
  const events = [
    ...reviews
      .filter((r) => r.reviewed_at > from)
      .map((r) => ({ at: r.reviewed_at, apply: (s: SchedState) => applyReview(s, r.rating, r.reviewed_at) })),
    ...nudges.filter((e) => e.at >= from).map((e) => ({ at: e.at, apply: (s: SchedState) => applyNudge(s, e) })),
  ].sort((a, b) => a.at - b.at);
  let s = initial ?? emptyState(Math.min(createdAt, events[0]?.at ?? createdAt));
  for (const e of events) s = e.apply(s);
  return s;
}

/** A schedule imported from another tool (all times epoch ms). */
export interface ScheduleInput {
  state?: string | number;
  due: number;
  stability?: number;
  difficulty?: number;
  last_review?: number;
  reps?: number;
  lapses?: number;
}

/** SchedState.state is a plain number; this avoids comparing it to the enum directly. */
const STATE_NEW: number = State.New;
const STATE_BY_NAME: Record<string, number> = {
  new: State.New,
  learning: State.Learning,
  review: State.Review,
  relearning: State.Relearning,
};

/**
 * Turn an imported schedule into a card state. Defaults: state review, last_review = due - stability
 * (else due, at most now), stability = the interval from last_review to due (at least 0.1 day), difficulty 5, reps 1, lapses 0.
 * Throws an Error with a readable message on bad values.
 */
export function importedState(s: ScheduleInput, now: number): SchedState {
  const state =
    s.state == null
      ? State.Review
      : typeof s.state === "number"
        ? s.state
        : STATE_BY_NAME[String(s.state).toLowerCase()];
  if (state == null || ![0, 1, 2, 3].includes(state))
    throw new Error(`unknown state "${s.state}" (new|learning|review|relearning)`);
  if (!Number.isFinite(s.due)) throw new Error("due is required (ISO time)");
  if (state === STATE_NEW) return { ...emptyState(now), due: s.due };
  const last = s.last_review ?? Math.min(now, s.stability != null ? s.due - s.stability * 86_400_000 : s.due);
  if (!Number.isFinite(last)) throw new Error("bad last_review");
  if (last > now + 5 * 60_000) throw new Error("last_review is in the future");
  const interval = Math.max(0, (s.due - last) / 86_400_000);
  const stability = s.stability ?? Math.max(0.1, interval);
  const difficulty = s.difficulty ?? 5;
  if (!(stability > 0)) throw new Error("stability must be > 0 (days)");
  if (!(difficulty >= 1 && difficulty <= 10)) throw new Error("difficulty must be between 1 and 10");
  return {
    due: s.due,
    stability,
    difficulty,
    elapsed_days: 0,
    scheduled_days: Math.round(interval),
    learning_steps: 0,
    reps: s.reps ?? 1,
    lapses: s.lapses ?? 0,
    state,
    last_review: last,
  };
}

/** Probability of recall right now (0..1), or null for a never-reviewed card. */
export function retrievability(s: SchedState, now: number): number | null {
  if (s.state === STATE_NEW || s.last_review == null) return null;
  return scheduler.get_retrievability(toCard(s), new Date(now), false);
}
