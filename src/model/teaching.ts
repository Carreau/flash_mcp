// Teaching items: the status rules (pure; see src/db/teaching.ts for storage).
//
// The teacher's rules (request document of 2026-12-01):
// - production solid: right on the first try at hint step 0 or 1, by ear, without the screen, in two
//   different sessions, with no first-try slip in the latest;
// - listening solid: right in two sessions;
// - Em's phrase (phrase_em) solid: unprompted at the right moment in two sessions;
// - a solid item that slips becomes first_slip; a second slip in another session demotes it.
// - typed and with_screen results never promote (nor count as slips).
// The server only PROPOSES a status; the teacher confirms (session_end items[].status, or
// accept_status_proposals).

export const ITEM_KINDS = ["grammar", "phrase_em", "phrase_teacher", "listening", "word_check"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const ITEM_STATUSES = ["new", "queue", "confirm_once", "solid", "first_slip", "demoted"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const ITEM_RESULTS = ["right", "right_after_hint", "wrong", "unprompted", "typed", "with_screen"] as const;
export type ItemResult = (typeof ITEM_RESULTS)[number];

export interface ResultRow {
  session_id: string;
  result: ItemResult;
  hint_step: number;
  by_ear: boolean;
  first_try: boolean;
  at: number;
}

/** What one result says about the item: counts toward solid, is a slip, or neither. */
export function judge(kind: ItemKind, r: ResultRow): "clean" | "slip" | "neutral" {
  if (r.result === "typed" || r.result === "with_screen") return "neutral";
  if (kind === "phrase_em") {
    if (r.result === "unprompted") return "clean";
    // A phrase given only after a hint, or wrong, is a slip; right when prompted is neither.
    return r.result === "wrong" || r.result === "right_after_hint" ? "slip" : "neutral";
  }
  if (kind === "listening") {
    if ((r.result === "right" || r.result === "unprompted") && r.first_try && r.by_ear) return "clean";
    return r.result === "wrong" || r.result === "right_after_hint" || !r.first_try ? "slip" : "neutral";
  }
  // Production (grammar, phrase_teacher, word_check).
  const right = r.result === "right" || r.result === "unprompted" || r.result === "right_after_hint";
  if (right && r.first_try && r.by_ear && r.hint_step <= 1) return "clean";
  if (r.result === "wrong" || !r.first_try || r.hint_step >= 2) return "slip";
  return "neutral"; // right but not by ear: no evidence either way
}

/** Per session: did it slip, was it clean (a clean result and no slip). */
function sessionsOf(kind: ItemKind, results: readonly ResultRow[]) {
  const by = new Map<string, { slip: boolean; clean: boolean; last: number }>();
  for (const r of results) {
    const j = judge(kind, r);
    const s = by.get(r.session_id) ?? { slip: false, clean: false, last: 0 };
    if (j === "slip") s.slip = true;
    if (j === "clean") s.clean = true;
    s.last = Math.max(s.last, r.at);
    by.set(r.session_id, s);
  }
  return by;
}

export interface Proposal {
  to: ItemStatus;
  reason: string;
}

/**
 * The status the rules propose after `session` (the session just written), from all of the item's
 * results (this session's included). Only clean sessions after the latest slip count toward solid,
 * so a demoted item needs two fresh ones; status_changed_at (when it became first_slip) tells a
 * second slip from the first. null: keep the status.
 */
export function proposeStatus(
  item: { kind: ItemKind; status: ItemStatus; status_changed_at: number },
  results: readonly ResultRow[],
  session: string,
): Proposal | null {
  const all = sessionsOf(item.kind, results);
  const cur = all.get(session);
  if (!cur) return null;
  const st = item.status;
  const kindWord = item.kind === "phrase_em" ? "unprompted" : item.kind === "listening" ? "right by ear" : "clean";
  if (cur.slip) {
    if (st === "solid") return { to: "first_slip", reason: "slipped while solid" };
    if (st === "first_slip") {
      const earlier = [...all].some(([id, s]) => id !== session && s.slip && s.last >= item.status_changed_at);
      return earlier ? { to: "demoted", reason: "second slip in another session" } : null;
    }
    if (st === "confirm_once") return { to: "queue", reason: "slipped before it was confirmed" };
    return null;
  }
  if (!cur.clean) return null;
  if (st === "first_slip") return { to: "solid", reason: `${kindWord} again after the first slip` };
  if (st === "solid") return null;
  // Clean sessions since the latest session with a slip (so a demoted item needs two fresh ones).
  const lastSlip = Math.max(-1, ...[...all.values()].filter((s) => s.slip).map((s) => s.last));
  const cleanSessions = [...all.values()].filter((s) => s.clean && !s.slip && s.last > lastSlip).length;
  if (cleanSessions >= 2)
    return { to: "solid", reason: `${kindWord} in ${cleanSessions} sessions, no slip in the latest` };
  if (st === "new" || st === "queue" || st === "demoted")
    return { to: "confirm_once", reason: `${kindWord} in one session: confirm once more` };
  return null;
}
