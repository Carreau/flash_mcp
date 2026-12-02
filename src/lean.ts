// Lean tool results (teacher request 2 of 2026-12-02): what the teacher reads by default. The stores
// keep returning the full shapes (the web UI and tests use them); each tool's `verbose: true` returns
// those. Times here are local wall-clock strings, so addLocalTimes adds no *_local twins.
import { formatLocal } from "./model/time";

type Rec = Record<string, unknown>;

const local = (iso: unknown, tz: string) =>
  typeof iso === "string" && iso ? formatLocal(Date.parse(iso), tz).replace(/ \(.*\)$/, "") : null;

const dropEmpty = (o: Rec) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v != null && v !== "" && !(Array.isArray(v) && v.length === 0)),
  );

/** One card as a line: "review, due 2026-12-05 14:00, suspended (card_id)". */
function cardLine(c: Rec, tz: string) {
  const due = c.state === "new" ? null : local(c.due, tz);
  return `${String(c.state)}${due ? `, due ${due}` : ""}${c.suspended ? ", suspended" : ""} (${String(c.card_id)})`;
}

/** Note keys left out of the lean form (enabled_directions: the cards' keys say it). */
const NOTE_DETAIL = new Set(["notes", "trap", "extra", "enabled_directions", "cards"]);

/** search_notes: note_id, faces, deck, tags and one line per card keyed by direction. */
export function leanNotes(notes: readonly object[], tz: string) {
  return (notes as Rec[]).map((n) => ({
    ...dropEmpty(Object.fromEntries(Object.entries(n).filter(([k]) => !NOTE_DETAIL.has(k)))),
    cards: Object.fromEntries(((n.cards as Rec[] | undefined) ?? []).map((c) => [c.direction, cardLine(c, tz)])),
  }));
}

/** rate: card_id, rating, next_due (local), plus anything unusual the store reported. */
export function leanRate(list: readonly object[], tz: string) {
  const results = list as Rec[];
  const usual = new Set(["card_id", "direction", "rating", "reviewed_at", "replayed_history", "state", "next_due"]);
  return results.map((r) => ({
    card_id: r.card_id,
    rating: r.rating,
    next_due: local(r.next_due, tz),
    ...(r.replayed_history ? { replayed_history: true } : {}),
    ...Object.fromEntries(Object.entries(r).filter(([k]) => !usual.has(k) && k !== "interval_days")),
  }));
}

/** Keys of an update that name a stored field differently. */
const UPDATE_FIELD: Record<string, string> = { replace_tags: "tags", remove_tags: "tags" };

/** Warnings an update result may carry (kept in the lean form). */
const UPDATE_WARNINGS = new Set(["furigana_problems", "waiting_for_face"]);

/** update_notes: note_id, the fields the update named (as stored now) and the store's warnings. */
export function leanUpdates(results: readonly object[], updates: readonly object[]) {
  return (results as Rec[]).map((r, i) => {
    const asked = new Set(
      Object.keys((updates as Rec[])[i] ?? {})
        .filter((k) => k !== "note_id")
        .map((k) => UPDATE_FIELD[k] ?? k),
    );
    return Object.fromEntries(
      Object.entries(r).filter(([k]) => k === "note_id" || asked.has(k) || UPDATE_WARNINGS.has(k)),
    );
  });
}

/** Pending-grading keys dropped from the lean form (faces become `shown_text`; display/ruby renderings). */
const PENDING_DETAIL = new Set([
  "note_id",
  "deck",
  "type",
  "shown",
  "asked",
  "faces",
  "extra",
  "source",
  "is_new",
  "notes",
]);

/**
 * get_pending_grading: card_id, direction, the shown face's text, accept or expected (without its
 * display form), parts, trap, notes, the answer and when it was given.
 */
export function leanPending(res: { pending: number; items: readonly object[] }, tz: string) {
  return {
    pending: res.pending,
    items: (res.items as Rec[]).map((it) => {
      const faces = (it.faces ?? {}) as Rec;
      const shown = typeof it.shown === "string" ? it.shown : "";
      const expected = it.expected as Rec | undefined;
      const rest = Object.fromEntries(
        Object.entries(it).filter(
          ([k]) => !PENDING_DETAIL.has(k) && !/(display|ruby)/.test(k) && k !== "expected" && k !== "answered_at",
        ),
      );
      return dropEmpty({
        card_id: it.card_id,
        direction: it.direction,
        shown_text: faces[shown] ?? faces,
        ...rest,
        ...(expected
          ? { expected: dropEmpty(Object.fromEntries(Object.entries(expected).filter(([k]) => !/display/.test(k)))) }
          : {}),
        notes: it.notes,
        answered_at: local(it.answered_at, tz),
      });
    }),
  };
}

/**
 * session_end dry_run: each nudge as one line, "#2 later kanji>kana: due 2026-12-05 14:00 → 2026-12-09 09:00"
 * or "#2 later kanji>kana: would be skipped (new card: …)".
 */
export function leanDryRun<T extends object>(res: T, tz: string): T {
  const dry = res as Rec;
  const nudges = dry.nudges as Rec[] | undefined;
  if (!nudges?.length) return res;
  return {
    ...dry,
    nudges: nudges.map((n) => {
      const head = `#${String(n.index)} ${String(n.action)} ${String(n.direction)}`;
      if ("skipped" in n) return `${head}: would be skipped (${String(n.skipped)})`;
      const after = (n.after ?? {}) as Rec;
      const flags = Object.keys(n).filter(
        (k) => !["index", "action", "direction", "card_id", "note_id", "after", "weight"].includes(k),
      );
      const what = after.suspended
        ? "suspended"
        : `${String(after.state)}${after.state === "new" ? "" : `, due ${local(after.due, tz)}`}`;
      const flag = (k: string) => (n[k] === true ? k : `${k}=${JSON.stringify(n[k])}`);
      return `${head}: ${what}${flags.length ? ` [${flags.map(flag).join(", ")}]` : ""} (${String(n.card_id)})`;
    }),
  } as T;
}
