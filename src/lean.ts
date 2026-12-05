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

// ---------- session_start ----------

const recs = (v: unknown) => (Array.isArray(v) ? (v as Rec[]) : []);
const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
/** {行|い|行きます} → 行(い) */
const plainRuby = (s: string) => s.replace(/\{([^{}|]+)\|([^{}|]*)(?:\|[^{}]*)?\}/g, "$1($2)");
const joined = (...parts: unknown[]) =>
  parts
    .map((p) => (typeof p === "string" ? p : ""))
    .filter(Boolean)
    .join("; ");
const times = (n: unknown, what: string) => (n ? `${str(n)} ${what}` : "");

/** A note on one line: "混みます (こみます) be crowded", "der Tisch = table", or a sentence's front. */
function faceLine(n: Rec) {
  const word = str(n.kanji) || [n.article, n.lemma ?? n.word].map(str).filter(Boolean).join(" ");
  const kana = str(n.kana);
  const head = word && kana ? `${word} (${kana})` : word || kana || str(n.front);
  return plainRuby(head + (n.meaning ? ` = ${str(n.meaning)}` : ""));
}

/** A card answered again / hard since the last lesson, with the last failed answer. */
function struggleLine(c: Rec) {
  const last = (c.last_failed ?? {}) as Rec;
  return (
    `${faceLine(c)} [${str(c.direction)}: ` +
    joined(
      times(c.again, "again"),
      times(c.hard, "hard"),
      last.answer ? `answered "${str(last.answer)}"` : "",
      // Possibly graded too harshly: the id lets the teacher regrade it.
      last.answer_has_kanji_on_kana_face ? `kanji typed for a reading, review_id ${str(last.review_id)}` : "",
      c.latest_rating && c.latest_rating !== last.rating ? `${str(c.latest_rating)} since` : "",
    ) +
    `]${c.trap ? ` trap: ${plainRuby(str(c.trap))}` : ""} (card_id ${str(c.card_id)})`
  );
}

function leanDeck(d: Rec) {
  const due = (d.due ?? {}) as Rec;
  const struggled = recs(d.struggled_since);
  const listed = new Set(struggled.map((c) => c.note_id));
  return dropEmpty({
    ...d,
    due: {
      ...due,
      ...(due.by_direction
        ? {
            by_direction: Object.fromEntries(
              recs(due.by_direction).map((x) => [
                x.direction,
                joined(
                  times(x.due_reviews, "due"),
                  times(x.held_back, "held back"),
                  times(x.new_available, "new"),
                  times(x.learning, "learning"),
                ) || "nothing",
              ]),
            ),
          }
        : {}),
    },
    struggled_since: struggled.map(struggleLine),
    // Without the notes listed just above.
    hardest_notes: recs(d.hardest_notes)
      .filter((n) => !listed.has(n.note_id))
      .map(
        (n) =>
          `${faceLine(n)} [${str(n.directions)}]${n.trap ? ` trap: ${plainRuby(str(n.trap))}` : ""} (note_id ${str(n.note_id)})`,
      ),
  });
}

/** A due note: what to show, the cards to ask with their answers, and what to say afterwards. */
function leanDue(it: Rec) {
  const faces = (it.faces ?? {}) as Rec;
  const display = (it.display ?? {}) as Rec;
  const after = (it.after_answer ?? {}) as Rec;
  const face = (f: string) => str(display[f]) || plainRuby(str(faces[f]));
  const prompts = recs(it.prompts);
  const used = new Set(prompts.flatMap((p) => [str(p.show), ...recs(p.ask).map((a) => str(a.face))]));
  const reveal = dropEmpty({
    ...Object.fromEntries(
      Object.keys(faces)
        .filter((f) => !used.has(f))
        .map((f) => [f, face(f)]),
    ),
    ...after,
    trap: str(display.trap) || plainRuby(str(after.trap)),
    notes: str(display.notes) || plainRuby(str(after.notes)),
    feedback: recs(after.feedback).map(
      (f) => `${str(f.rating)}${f.answer ? `, answered "${str(f.answer)}"` : ""}: ${str(f.feedback)}`,
    ),
  });
  return dropEmpty({
    note_id: it.note_id,
    deck: it.deck,
    ...(it.is_new ? { new: true } : {}),
    ...(it.ahead_of_schedule ? { ahead_of_schedule: true } : {}),
    prompts: prompts.map((p) => ({
      show: face(str(p.show)),
      ...(p.hint ? { hint: p.hint } : {}),
      ask: recs(p.ask).map(({ face: _, answer_display, answer, variants, ...a }) =>
        dropEmpty({
          ...a,
          answer: str(answer_display) || plainRuby(str(answer)),
          variants: Array.isArray(variants) ? variants.map((v) => plainRuby(str(v))) : null,
        }),
      ),
    })),
    after_answer: Object.keys(reveal).length ? reveal : null,
  });
}

function teachItemLine(i: Rec, tz: string) {
  const l = i.latest as Rec | undefined;
  const last = l
    ? `last: ${str(l.result)}${l.hint_step ? ` (hint ${str(l.hint_step)})` : ""} ${str(local(l.at, tz))}`
    : "";
  return `${str(i.id)}: ${str(i.title)} [${joined(i.status, i.kind, last)}]${i.next_action ? ` next: ${str(i.next_action)}` : ""}`;
}

function leanTeaching(t: Rec, tz: string) {
  const plan = t.plan as Rec | undefined;
  const queue = recs(t.queue);
  const queued = new Set(queue.map((i) => i.id));
  return dropEmpty({
    ...t,
    plan: plan && {
      ...plan,
      written_at: local(plan.written_at, tz),
      ...(Array.isArray(plan.steps)
        ? {
            steps: (plan.steps as (Rec | string)[]).map((s) => {
              if (typeof s === "string") return s;
              const ids = Array.isArray(s.item_ids) ? s.item_ids.map(str).join(", ") : "";
              const flags = joined(s.short_session ? "short session" : "", ids);
              return `${str(s.text)}${flags ? ` [${flags}]` : ""}`;
            }),
          }
        : {}),
    },
    queue: queue.map((i) => teachItemLine(i, tz)),
    // In the queue too: the id is enough.
    red_thread: recs(t.red_thread).map((i) => (queued.has(i.id) ? str(i.id) : teachItemLine(i, tz))),
  });
}

/**
 * session_start: the lesson brief with each card, item and topic on one line and times said once.
 * What teachers wrote (lesson notes, next steps, the plan) is kept word for word.
 */
export function leanBrief(brief: object, tz: string): Rec {
  const b = brief as Rec;
  const due = b.due as Rec | undefined;
  const stale = b.stale_words as Rec | undefined;
  const patterns = b.patterns as Rec | undefined;
  const unlocked = b.unlocked_today as Rec | undefined;
  const readingFirst = b.reading_first as Rec | undefined;
  return {
    ...b,
    now: local(b.now, tz),
    since: local(b.since, tz),
    recent_lessons: recs(b.recent_lessons).map(({ ended_by, ended_reason, ...l }) =>
      dropEmpty({
        ...l,
        started_at: local(l.started_at, tz),
        ended_at: local(l.ended_at, tz),
        ...(ended_by === "session_end" ? {} : { ended_by, ended_reason }),
      }),
    ),
    ...(stale
      ? { stale_words: { ...stale, words: recs(stale.words).map((w) => `${faceLine(w)}, ${str(w.days_ago)} days`) } }
      : {}),
    ...(Array.isArray(b.topics)
      ? {
          topics: recs(b.topics).map(
            (t) =>
              `${str(t.topic)}${t.description ? ` (${str(t.description)})` : ""}: ${str(t.words)} words, ` +
              joined(
                t.done ? "done" : "",
                times(t.new, "new"),
                t.known_by_ear_pct == null ? "" : `by ear ${str(t.known_by_ear_pct)}%`,
                t.known_in_production_pct == null ? "" : `production ${str(t.known_in_production_pct)}%`,
                recs(t.weakest).length ? `weakest: ${recs(t.weakest).map(faceLine).join(" / ")}` : "",
              ),
          ),
        }
      : {}),
    ...(b.teaching ? { teaching: leanTeaching(b.teaching as Rec, tz) } : {}),
    ...(unlocked
      ? {
          unlocked_today: {
            ...unlocked,
            words: recs(unlocked.words).map(
              (w) => `${faceLine(w)} [${(w.directions as string[]).join(", ")}] (note_id ${str(w.note_id)})`,
            ),
          },
        }
      : {}),
    ...(readingFirst
      ? {
          reading_first: {
            ...readingFirst,
            words: recs(readingFirst.words).map(
              (w) =>
                `${faceLine(w)}: again ${str(w.again)}x, reading ${w.reading_stability_days == null ? "not started" : `${str(w.reading_stability_days)}d`} → ${str(w.suggest)} (card_id ${str(w.card_id)})`,
            ),
          },
        }
      : {}),
    ...(patterns?.by_direction
      ? {
          patterns: {
            ...patterns,
            by_direction: Object.fromEntries(
              recs(patterns.by_direction).map((p) => {
                const s = (p.since_last ?? {}) as Rec;
                return [
                  p.direction,
                  `${str(p.reviews)} reviews, ${str(p.again)} again, ${str(p.hard)} hard` +
                    (s.reviews ? ` (since last: ${str(s.reviews)}, ${str(s.again)} again)` : ""),
                ];
              }),
            ),
          },
        }
      : {}),
    decks: recs(b.decks).map(leanDeck),
    ...(due ? { due: { ...due, now: undefined, ask_mode: undefined, items: recs(due.items).map(leanDue) } } : {}),
  };
}

/** Parts of the brief session_start `include` can pick. */
export const BRIEF_SECTIONS = [
  "teaching",
  "recent_lessons",
  "struggled_since",
  "hardest_notes",
  "due",
  "patterns",
  "topics",
  "stale_words",
] as const;

/** session_start include / list_limit: the chosen parts, each list cut to the limit (teaching stays whole). */
export function pickBrief(brief: Rec, o: { include?: readonly string[]; list_limit?: number }): Rec {
  const drop = new Set<string>(o.include ? BRIEF_SECTIONS.filter((s) => !o.include!.includes(s)) : []);
  const cut = (v: unknown): unknown =>
    Array.isArray(v) && o.list_limit && v.length > o.list_limit ? v.slice(0, o.list_limit) : v;
  const keep = (r: Rec): Rec =>
    Object.fromEntries(
      Object.entries(r)
        .filter(([k]) => !drop.has(k))
        .map(([k, v]) => [k, cut(v)]),
    );
  const inner = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? keep(v as Rec) : v);
  const { teaching, ...rest } = brief;
  const out = keep(rest);
  if (teaching !== undefined && !drop.has("teaching")) out.teaching = teaching;
  for (const k of ["due", "stale_words", "unlocked_today", "reading_first"]) if (out[k]) out[k] = inner(out[k]);
  // Every deck stays (its counts).
  if (Array.isArray(brief.decks)) out.decks = recs(brief.decks).map(keep);
  return out;
}
