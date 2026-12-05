import { type EntryProblem } from "./common";

// ---------- session_end result shapes ----------

/** A planned add_words / add_basic entry (status created|exists|updated|merged|ambiguous). */
interface PlannedEntry {
  status: string;
  note_id: string | null;
  cards?: unknown[];
  planned?: unknown;
  [k: string]: unknown;
}

const DRY_STATUS: Record<string, string> = {
  created: "would_create",
  exists: "duplicate",
  updated: "would_update",
  merged: "would_merge",
};

/** Faces of a created note for the compact result: no meaning, deck or cards. */
function noteHead(n: Record<string, unknown>) {
  const { meaning: _m, deck: _d, via: _v, cards: _c, ...rest } = n;
  return rest;
}

/** add_words / add_basic entries that didn't simply create a note (those are in notes_created). */
function notableEntries(list: readonly PlannedEntry[]) {
  return list.flatMap(({ planned: _, cards, ...o }, index) =>
    o.status === "created" ? [] : [{ index, ...o, ...(cards?.length ? { cards } : {}) }],
  );
}

/**
 * session_end's default result (verbose: false), made from the full one: summary, progress,
 * problems and what was created, without the per-review blocks. `fuzzy` lists the reviews
 * matched by sound only or with another article/pos, `deck_mismatch` those found in another
 * deck; `nudge_problems` the nudges that matched no card or were skipped.
 */
export function compactSessionEnd(full: {
  reviews: Record<string, unknown>[];
  notes_created: Record<string, unknown>[];
  add_words: readonly PlannedEntry[];
  add_basic: readonly PlannedEntry[];
  nudges?: Record<string, unknown>[];
  nudge_problems?: EntryProblem[];
  [k: string]: unknown;
}) {
  const { reviews, notes_created, add_words, add_basic, nudges, nudge_problems, ...rest } = full;
  const loose = (r: Record<string, unknown>) =>
    Object.keys(r).filter((k) => k === "fuzzy" || k.startsWith("matched_") || /^(?!deck_).+_mismatch$/.test(k));
  const fuzzy = reviews
    .filter((r) => loose(r).length)
    .map((r) => ({
      index: r.index,
      note_id: r.note_id,
      direction: r.direction,
      ...Object.fromEntries(loose(r).map((k) => [k, r[k]])),
    }));
  const deckMismatch = reviews
    .filter((r) => r.deck_mismatch)
    .map((r) => ({ index: r.index, note_id: r.note_id, ...(r.deck_mismatch as object) }));
  const nudgeProblems = [
    ...(nudge_problems ?? []),
    ...(nudges ?? [])
      .filter((x) => "skipped" in x)
      .map((x) => ({ index: x.index, status: "skipped", card_id: x.card_id, reason: x.skipped })),
  ];
  const words = notableEntries(add_words);
  const basics = notableEntries(add_basic);
  return {
    ...rest,
    ...(fuzzy.length ? { fuzzy } : {}),
    ...(deckMismatch.length ? { deck_mismatch: deckMismatch } : {}),
    notes_created: notes_created.map(noteHead),
    ...(words.length ? { add_words: words } : {}),
    ...(basics.length ? { add_basic: basics } : {}),
    ...(nudgeProblems.length ? { nudge_problems: nudgeProblems } : {}),
  };
}

/** One resolved review, as a language store describes it for a dry run. */
export interface DryReview {
  index: number;
  note_id: string;
  card_id: string;
  direction: string;
  faces: Record<string, unknown>;
  /** The note doesn't exist yet: created by this review or by add_words/add_basic. */
  newNote: false | "review" | "add_words" | "add_basic";
  cardCreated: boolean;
  flags?: Record<string, unknown>;
}

/**
 * session_end dry_run: what the call would do, nothing written. Per review: matched (with the
 * existing note and card), would_create (the note it would create) or the problem status (details
 * in problems); per add_words/add_basic entry: would_create | duplicate | would_update |
 * would_merge | ambiguous; nudges as planned. Ids of notes and cards that don't exist yet are left out.
 */
export function dryRunSessionEnd(o: {
  sessionId: string;
  summary: unknown;
  reviews: DryReview[];
  problems: EntryProblem[];
  furiganaProblems?: unknown[];
  notesCreated: (Record<string, unknown> & { note_id: string })[];
  addWords: readonly PlannedEntry[];
  addBasic: readonly PlannedEntry[];
  nudges: { nudges: Record<string, unknown>[]; problems: EntryProblem[] };
}) {
  const created = new Map(o.notesCreated.map((n) => [n.note_id, n]));
  const reviews: Record<string, unknown>[] = o.reviews.map((r) => {
    if (r.newNote === "review") {
      const { note_id: _, via: _v, ...note } = (created.get(r.note_id) ?? {}) as Record<string, unknown>;
      return { index: r.index, status: "would_create", direction: r.direction, note, ...r.flags };
    }
    return {
      index: r.index,
      status: "matched",
      ...(r.newNote ? { new_note: r.newNote } : { note_id: r.note_id }),
      ...(r.cardCreated || r.newNote ? { new_card: true } : { card_id: r.card_id }),
      direction: r.direction,
      ...r.faces,
      ...r.flags,
    };
  });
  for (const p of o.problems) reviews.push({ index: p.index, status: p.status });
  reviews.sort((a, b) => (a.index as number) - (b.index as number));
  const entries = (list: readonly PlannedEntry[]) =>
    list.map(({ planned: _, note_id, cards, ...e }, index) => ({
      index,
      ...e,
      status: DRY_STATUS[e.status] ?? e.status,
      ...(e.status === "created" ? {} : { note_id }),
      ...(cards?.length ? { cards } : {}),
    }));
  return {
    dry_run: true,
    note: "Nothing was written. Send the same call without dry_run to apply it.",
    session_id: o.sessionId,
    summary: o.summary,
    reviews,
    problems: o.problems,
    ...(o.furiganaProblems?.length ? { furigana_problems: o.furiganaProblems } : {}),
    add_words: entries(o.addWords),
    add_basic: entries(o.addBasic),
    ...(o.nudges.nudges.length ? { nudges: o.nudges.nudges.map(({ before: _, ...n }) => n) } : {}),
    ...(o.nudges.problems.length ? { nudge_problems: o.nudges.problems } : {}),
  };
}

/** The nudges' share of session_end's summary: applied, and entries skipped or unmatched. */
export function nudgeOutcome(n: { nudges: Record<string, unknown>[]; problems: EntryProblem[] }) {
  const skipped = n.nudges.filter((x) => "skipped" in x).length;
  return { applied: n.nudges.length - skipped, problems: n.problems.length + skipped };
}

/** Compared without case, width or furigana markup ({今日|きょう} → 今日). */
const refText = (v: unknown) =>
  typeof v === "string"
    ? v
        .normalize("NFKC")
        .replace(/\{([^|}]*)(\|[^}]*)?\}/g, "$1")
        .trim()
        .toLowerCase()
    : null;
const REF_CONTEXT = new Set(["deck", "direction", "action", "weight", "reason"]);

/**
 * A note_ref against the notes a session_end creates (face fields as in its notes_created): every
 * face the ref gives must equal the note's (front_contains / back_contains: contained); exactly
 * one note must match.
 */
export function matchCreated(ref: Record<string, unknown>, created: readonly Record<string, unknown>[]) {
  const keys = Object.keys(ref).filter((k) => !REF_CONTEXT.has(k) && refText(ref[k]));
  if (!keys.length) return null;
  const hits = created.filter((n) =>
    keys.every((k) => {
      const want = refText(ref[k])!;
      const contains = /^(front|back)_contains$/.exec(k);
      const have = refText(n[contains ? k.replace("_contains", "") : k]);
      return have != null && (contains ? have.includes(want) : have === want);
    }),
  );
  return hits.length === 1 ? (hits[0]!.note_id as string) : null;
}
