import { plainText } from "../../model/furigana";
import { type BaseNoteInsert, type BaseNoteFieldUpdate, type Writes } from "../writes";
import {
  type SessionStartOptions,
  type NewToday,
  OPEN_SESSION_MAX,
  iso,
  HOUR,
  DAY,
  UserError,
  STALE_DAYS,
  PENDING_OLD_DAYS,
  STABLE_DAYS,
  TOPIC_KNOWN_DAYS,
  NEW_UNTIL_LESSONS,
  groupBy,
  type CoreCardRow,
  round2,
  endedBy,
  type SeenResolution,
  clean,
  DEFAULT_SIBLING_GAP,
  parseJson,
  sha256Hex,
  stableJson,
  type SessionRow,
  type LessonInput,
  joinLessonText,
  lessonText,
} from "./common";
import { changesSince } from "../../changelog";
import { parseTime, formatLocal, isValidTz } from "../../model/time";
import { GROUP_PREFIX, TOPIC_PREFIX } from "../schema";
import { Teaching, type TeachingInput, type TeachItemInput, type TeachPlanInput } from "../teaching";
import { matchCreated } from "./session-result";
import { type ItemStatus, type ItemKind } from "../../model/teaching";
import { type SchedState, RATING_NAMES } from "../../model/scheduler";
import { StoreDue } from "./due";

/** session_start reading_first: "again" on a production card this many times in this many days. */
const READING_FIRST_AGAIN = 4;
const READING_FIRST_DAYS = 21;
/** Reading this stable (days) holds: a reset production card would open again at once. */
const STABLE_READING_DAYS = 7;

/** Lessons: session_start, session_end, teaching items, topics and words not seen for long. */
export class StoreLessons<
  D extends string = string,
  NI extends BaseNoteInsert = BaseNoteInsert,
  NU extends BaseNoteFieldUpdate = BaseNoteFieldUpdate,
> extends StoreDue<D, NI, NU> {
  /**
   * session_start: opens a study session; per-deck overview since the last session (or `since`)
   * and, unless compact, the first due prompts (`getDue`: the language's get_due, with its ask_mode). The returned
   * session_id goes to session_end.
   */
  protected async startSession<Due extends object>(
    opts: SessionStartOptions,
    getDue: (q: { decks: string[]; limit: number; new_today: NewToday }) => Promise<Due>,
  ) {
    const now = this.clock();
    const tz = this.tz(opts.tz);
    const allDecks = await this.listDecks();
    const wanted = opts.decks?.length ? opts.decks.map((d) => d.trim()) : null;
    const unknown = wanted ? wanted.filter((d) => !allDecks.some((x) => x.name === d)) : [];
    const decks = wanted ? allDecks.filter((d) => wanted.includes(d.name)) : allDecks;
    const { sessionId, since, sinceSource, openSessions, recentLessons, patterns, extras } = await this.openSession(
      { since: opts.since, tz, kind: opts.kind, decks: wanted, changes_days: opts.changes_days },
      now,
    );
    const perDeck = await this.deckOverview(decks, since, now, this.defaultWordDirections);
    const newToday = await this.newToday(now, tz);
    const due =
      !opts.compact && (opts.include_due ?? true)
        ? await getDue({
            decks: decks.map((d) => d.name),
            limit: opts.due_limit ?? 20,
            new_today: newToday,
          })
        : null;
    return this.sessionBrief({
      sessionId,
      now,
      tz,
      since,
      sinceSource,
      unknown,
      openSessions,
      recentLessons,
      patterns,
      perDeck,
      due,
      compact: opts.compact,
      includeHeldCards: opts.include_held_cards,
      extras,
      newToday,
    });
  }

  // ---------- study sessions ----------

  /**
   * session_start bookkeeping: auto-close sessions open for more than 12 h (at their last
   * logged review, else their start), list open and recently closed sessions, resolve
   * `since` (given, else the last session end, else 7 days) and insert the new session.
   */
  protected async openSession(
    opts: { since?: string | number; tz: string; kind?: string | null; decks: string[] | null; changes_days?: number },
    now: number,
  ) {
    const t = this.t;
    const lang = this.sessLang();
    const langS = this.sessLang(`${t.studySessions}.`);
    await this.db
      .prepare(
        `UPDATE ${t.studySessions} SET closed_by = 'auto',
           ended_at = MAX(started_at, COALESCE((SELECT MAX(r.reviewed_at) FROM ${t.reviewLog} r WHERE r.session_id = ${t.studySessions}.id AND r.user_id = ${t.studySessions}.user_id), started_at))
         WHERE user_id = ? AND ended_at IS NULL AND started_at < ?${langS.sql}`,
      )
      .bind(this.userId, now - OPEN_SESSION_MAX, ...langS.vals)
      .run();
    const { results: openRows } = await this.db
      .prepare(
        `SELECT id, kind, started_at FROM ${t.studySessions} WHERE user_id = ? AND ended_at IS NULL${lang.sql} ORDER BY started_at`,
      )
      .bind(this.userId, ...lang.vals)
      .all<{ id: string; kind: string | null; started_at: number }>();
    const openSessions = openRows.map((o) => ({
      session_id: o.id,
      started_at: iso(o.started_at),
      age_hours: Math.round(((now - o.started_at) / HOUR) * 10) / 10,
      kind: o.kind,
    }));
    // The START of the last closed session that saved something, so that lesson's own reviews are
    // included in `since` (voice reviews are timed inside the session, before its end). An empty
    // session (opened and closed to look around) doesn't move it.
    const langL = this.sessLang("s.");
    const last = await this.db
      .prepare(
        `SELECT s.started_at AS t FROM ${t.studySessions} s WHERE s.user_id = ? AND s.ended_at IS NOT NULL${langL.sql}
           AND NOT ${this.emptySessionSql("s")}
         ORDER BY s.ended_at DESC, s.started_at ASC LIMIT 1`,
      )
      .bind(this.userId, ...langL.vals)
      .first<{ t: number | null }>();
    // What changed for the teacher since then (nothing for a first lesson: it is all new).
    const changesFrom = opts.changes_days ? now - opts.changes_days * DAY : last?.t;
    const changes = changesFrom != null ? changesSince(this.schema.language, changesFrom, now) : [];
    let since: number;
    let sinceSource: string;
    if (opts.since != null && opts.since !== "") {
      since = parseTime(opts.since, opts.tz);
      if (Number.isNaN(since)) throw new UserError(`Bad since: ${opts.since}`);
      sinceSource = "given";
    } else {
      since = last?.t ?? now - 7 * DAY;
      sinceSource = last?.t != null ? "last_session_start" : "default_7_days";
    }

    const sessionId = this.id();
    await this.db
      .prepare(
        `INSERT INTO ${t.studySessions} (id, user_id, kind, decks, since, started_at, language) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sessionId,
        this.userId,
        opts.kind ?? null,
        opts.decks ? JSON.stringify(opts.decks) : null,
        since,
        now,
        this.schema.sessionLanguage,
      )
      .run();
    // The last 3 lessons, plus any other closed in the last 24 h (up to 10); empty sessions are only counted.
    const recent = await this.recentLessons(10, (l, i) => i < 3 || Date.parse(l.ended_at!) >= now - 24 * HOUR);
    const stale = await this.staleRows({ days: STALE_DAYS, decks: opts.decks ?? undefined, limit: 5 }, now);
    const topics = await this.topicSummary(opts.decks ?? undefined);
    const teaching = await this.teaching.brief();
    const unlocked = await this.unlockedToday(now);
    const readingFirst = await this.readingFirst(now);
    // Sentence cards retired since (extra.retire_after_good): the teacher writes replacements.
    const { results: retired } = await this.db
      .prepare(
        `SELECT n.id AS note_id, n.front, n.back, c.id AS card_id, c.direction, MAX(g.created_at) AS retired_at
         FROM card_nudges g JOIN ${t.cards} c ON c.id = g.card_id JOIN ${t.notes} n ON n.id = c.note_id
         WHERE g.user_id = ? AND g.language = ? AND g.reason = 'retired' AND g.created_at >= ? AND c.suspended = 1
         GROUP BY c.id ORDER BY retired_at`,
      )
      .bind(this.userId, this.schema.language, since)
      .all<{ note_id: string; front: string; back: string; card_id: string; direction: string; retired_at: number }>();
    // Cards parked for a look-alike group and unsuspended since (see unparkGroups).
    const { results: unparked } = await this.db
      .prepare(
        `SELECT n.id AS note_id, n.type, ${this.summarySql}, c.id AS card_id, c.direction,
           substr(g.reason, 1, length(g.reason) - 7) AS "group", MAX(g.created_at) AS at
         FROM card_nudges g JOIN ${t.cards} c ON c.id = g.card_id JOIN ${t.notes} n ON n.id = c.note_id
         WHERE g.user_id = ? AND g.language = ? AND g.action = 'unsuspend' AND g.reason LIKE '${GROUP_PREFIX}% joined'
           AND g.created_at >= ? AND c.suspended = 0
         GROUP BY c.id ORDER BY at`,
      )
      .bind(this.userId, this.schema.language, since)
      .all<Record<string, unknown> & { type: string; at: number }>();
    // "Grade later" answers waiting for longer than PENDING_OLD_DAYS.
    const old = await this.db
      .prepare(
        `SELECT COUNT(*) AS n, MIN(answered_at) AS oldest FROM ${t.pendingAnswers}
         WHERE user_id = ? AND graded_at IS NULL AND answered_at < ?`,
      )
      .bind(this.userId, now - PENDING_OLD_DAYS * DAY)
      .first<{ n: number; oldest: number | null }>();
    return {
      sessionId,
      since,
      sinceSource,
      openSessions,
      recentLessons: recent.lessons,
      patterns: await this.errorPatterns(since, now),
      extras: {
        ...(changes.length
          ? {
              changes: {
                note:
                  "New in this connector since the last lesson (shown until a lesson is saved): update any notes you keep about how to use it. " +
                  "If a tool or field named here is missing, ask the user to reconnect the connector.",
                list: changes,
              },
            }
          : {}),
        ...(recent.empty_sessions_skipped ? { empty_sessions_skipped: recent.empty_sessions_skipped } : {}),
        // The words not seen in a lesson for the longest (see staleWords), first 5.
        ...(stale.total ? { stale_words: { days: STALE_DAYS, total: stale.total, words: stale.words } } : {}),
        // Per topic tag: words known by ear / in production, the weakest ones.
        ...(topics.length ? { topics } : {}),
        // The teacher's own state: the plan for this lesson, the queue of items, the red thread.
        ...(teaching ? { teaching } : {}),
        ...(old?.n
          ? {
              pending_grading_old: {
                note: `"Grade later" answers waiting more than ${PENDING_OLD_DAYS} days: grade them first (get_pending_grading).`,
                answers: old.n,
                oldest_answered_at: iso(old.oldest),
              },
            }
          : {}),
        ...(unlocked.length
          ? {
              unlocked_today: {
                note:
                  "Staged directions: these words are known well enough for their next direction; bring them into the lesson. " +
                  "To open another word's direction early, review it or nudge its card (sooner).",
                words: unlocked,
              },
            }
          : {}),
        ...(readingFirst.length
          ? {
              reading_first: {
                note:
                  `Production cards still being learnt that failed ${READING_FIRST_AGAIN}+ times in ${READING_FIRST_DAYS} days: suggest to the learner switching them to reading for now, and apply what they agree to with nudge_cards (card_id, the suggested action, a reason). ` +
                  "reset: reading isn't solid yet; staged directions bring production back once it holds. " +
                  "suspend: reading already holds; production stays off until switched back on (unsuspend), or work on it in this lesson instead.",
                words: readingFirst,
              },
            }
          : {}),
        ...(unparked.length
          ? {
              unparked_cards: {
                note: "Suspended until a look-alike joined their group (nudge suspend, reason group:<name>); back in review now: contrast them with the new note.",
                cards: unparked.map((r) => {
                  const [faces, rest] = this.splitSummary(r);
                  return {
                    ...faces,
                    direction: rest.direction,
                    group: rest.group,
                    card_id: rest.card_id,
                    note_id: rest.note_id,
                  };
                }),
              },
            }
          : {}),
        ...(retired.length
          ? {
              retired_cards: {
                note: "Suspended after their retire_after_good streak: write a replacement sentence for each.",
                cards: retired.map((r) => ({ ...r, retired_at: iso(r.retired_at) })),
              },
            }
          : {}),
      },
    };
  }

  // ---------- teaching state (src/db/teaching.ts) ----------

  /** The teacher's items, results and plans for this language. */
  protected get teaching() {
    return new Teaching(this.db, this.userId, this.schema.sessionLanguage);
  }

  /**
   * session_end's teaching fields: validated (throws), then the statements to add to the session's
   * batch and the report for the result; null when there are none.
   */
  protected async planTeaching(
    input: TeachingInput,
    sessionId: string,
    now: number,
    tz: string,
    created: readonly Record<string, unknown>[] = [],
  ) {
    const refs = await this.resolveNoteRefs(input.items ?? [], created);
    const res = await this.teaching.plan({ ...input, items: refs.items }, sessionId, now, (v) =>
      this.parseReviewTime(v, now, tz),
    );
    if (!res || !refs.problems.length) return res;
    const problems = [...((res.report as { problems?: unknown[] }).problems ?? []), ...refs.problems];
    return { ...res, report: { ...res.report, problems } };
  }

  /**
   * Items' note_refs (content references, as in reviews and nudges) → ref_note_ids, through the
   * language's matchNudgeNotes; a reference nothing matches may name a note created in the same
   * session_end (`created`, its face fields). Unmatched or ambiguous references are reported, not linked.
   */
  protected async resolveNoteRefs(items: readonly TeachItemInput[], created: readonly Record<string, unknown>[] = []) {
    const refs = items.flatMap((it, i) => (it.note_refs ?? []).map((ref, k) => ({ i, k, ref })));
    if (refs.length > 500) throw new UserError("At most 500 note_refs per call");
    const problems: {
      index: number;
      field: string;
      item_id: string;
      reason: string;
      ref: unknown;
      candidates?: unknown[];
    }[] = [];
    if (!refs.length) return { items: [...items], problems };
    const matches = await this.matchNudgeNotes(refs.map((r) => ({ ...r.ref, action: "later" as const })));
    const ids = new Map<number, string[]>();
    refs.forEach((r, j) => {
      const m = matches[j]!;
      const fresh = "note_id" in m || m.status !== "unmatched" ? null : matchCreated(r.ref, created);
      if ("note_id" in m || fresh) ids.set(r.i, [...(ids.get(r.i) ?? []), "note_id" in m ? m.note_id : fresh!]);
      else
        problems.push({
          index: r.i,
          field: `items[${r.i}].note_refs[${r.k}]`,
          item_id: items[r.i]!.id,
          reason: m.reason,
          ref: r.ref,
          ...(m.candidates?.length ? { candidates: m.candidates } : {}),
        });
    });
    return { items: items.map((it, i) => (ids.has(i) ? { ...it, ref_note_ids: ids.get(i) } : it)), problems };
  }

  /**
   * teaching_items export: compact markdown views that can replace the teacher's project documents.
   * handoff: the plan, the queue and the red thread. settled: solid items and well-known words (every
   * active card stable for STABLE_DAYS). vocabulary: word notes by topic tag, each with what is known
   * (ear / say: that direction stable for TOPIC_KNOWN_DAYS) or "new" (met in fewer than 2 lessons).
   */
  async teachingExport(view: "handoff" | "settled" | "vocabulary", tzIn?: string) {
    const tz = this.tz(tzIn);
    const day = (ms: number) => formatLocal(ms, tz).slice(0, 10);
    const title = { handoff: "Handoff", settled: "Settled", vocabulary: "Vocabulary" }[view];
    const head = [`# ${title} (${this.schema.language}, ${formatLocal(this.clock(), tz)})`, ""];
    if (view !== "vocabulary") {
      const lines = await this.teaching.exportMd(view, day);
      if (view === "handoff") return [...head, ...lines].join("\n");
      const words = await this.exportWords();
      const known = words.filter((w) => w.min_days != null && w.min_days >= STABLE_DAYS);
      return [
        ...head,
        ...lines,
        "",
        `## Well-known words (${known.length}; every card stable ${STABLE_DAYS}+ days)`,
        ...known.map((w) => `- ${w.label}`),
      ].join("\n");
    }
    const words = await this.exportWords();
    const topics = new Map((await this.topicSummary()).map((t) => [t.topic, t]));
    const byTopic = new Map<string, typeof words>();
    for (const w of words) byTopic.set(w.topic ?? "", [...(byTopic.get(w.topic ?? "") ?? []), w]);
    const order = [...byTopic.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    const lines = [
      ...head,
      `${words.length} words; ear / say: understood / produced (stable ${TOPIC_KNOWN_DAYS}+ days).`,
    ];
    for (const k of order) {
      const ws = byTopic.get(k)!;
      const t = topics.get(k);
      lines.push("", `## ${k || "No topic"} (${ws.length})`);
      if (t?.description) lines.push(t.description);
      // A topic that is done: its description says what it holds.
      if (t?.done && t.description) {
        lines.push(`Known: ${t.known_by_ear_pct}% by ear, ${t.known_in_production_pct}% in production.`);
        continue;
      }
      for (const w of ws) {
        const known = [w.ear ? "ear" : "", w.say ? "say" : ""].filter(Boolean).join(" + ");
        lines.push(`- ${w.label} · ${w.lessons < NEW_UNTIL_LESSONS ? "new" : known || "learning"}`);
      }
    }
    return lines.join("\n");
  }

  /** Every word note with an active card: label, topic, known directions, lesson count, lowest stability. */
  protected async exportWords() {
    const t = this.t;
    const { ear, production } = this.schema.topicDirections;
    const { results } = await this.db
      .prepare(
        `SELECT n.id, n.type, ${this.summarySql},
           (SELECT substr(MIN(g.tag), ${TOPIC_PREFIX.length + 1}) FROM ${t.noteTags} g
            WHERE g.note_id = n.id AND substr(g.tag, 1, ${TOPIC_PREFIX.length}) = ?2) AS topic,
           MAX(CASE WHEN c.direction = ?3 AND c.state > 0 THEN c.stability END) AS ear_days,
           MAX(CASE WHEN c.direction = ?4 AND c.state > 0 THEN c.stability END) AS say_days,
           MIN(CASE WHEN c.state > 0 THEN c.stability ELSE 0 END) AS min_days,
           (SELECT COUNT(*) FROM (
              SELECT session_id FROM note_seen WHERE user_id = ?1 AND language = ?5 AND note_id = n.id
              UNION
              SELECT r.session_id FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
              WHERE rc.note_id = n.id AND r.session_id IS NOT NULL AND r.source IN ('lesson', 'chat'))) AS lessons
         FROM ${t.notes} n JOIN ${t.cards} c ON c.note_id = n.id AND c.suspended = 0
         WHERE n.user_id = ?1 AND n.type = 'word'
         GROUP BY n.id ORDER BY n.created_at, n.id`,
      )
      .bind(this.userId, TOPIC_PREFIX, ear, production, this.schema.language)
      .all<
        Record<string, unknown> & {
          type: string;
          topic: string | null;
          ear_days: number | null;
          say_days: number | null;
          min_days: number | null;
          lessons: number;
        }
      >();
    return results.map((r) => {
      const [f] = this.splitSummary(r);
      const name = ["article", "kanji", "lemma", "word", "kana"]
        .map((k) => f[k])
        .filter((v) => typeof v === "string" && v)
        .join(" ");
      const pos = typeof f.pos === "string" && f.pos ? ` (${f.pos})` : "";
      return {
        label: `${name}${pos} — ${typeof f.meaning === "string" ? f.meaning : ""}`,
        topic: r.topic,
        ear: (r.ear_days ?? 0) >= TOPIC_KNOWN_DAYS,
        say: (r.say_days ?? 0) >= TOPIC_KNOWN_DAYS,
        min_days: r.min_days,
        lessons: r.lessons,
      };
    });
  }

  /** teaching_items `exercises`: past exercises (the lesson log), see Teaching.searchExercises. */
  async searchExercises(opts: { query?: string; session_id?: string; item_id?: string; limit?: number }) {
    return this.teaching.searchExercises(opts);
  }

  /** teaching_items: create or edit items (upsert), then list them with their latest results. */
  async teachingItems(opts: {
    upsert?: TeachItemInput[];
    plan?: TeachPlanInput | null;
    ids?: string[];
    status?: ItemStatus[];
    kind?: ItemKind;
    tag?: string;
    results?: number;
  }) {
    const t = this.teaching;
    const refs = await this.resolveNoteRefs(opts.upsert ?? []);
    const changed = refs.items.length || opts.plan ? await t.upsert(refs.items, this.clock(), opts.plan) : null;
    const ids = opts.ids ?? (changed ? [...changed.created, ...changed.updated] : undefined);
    // Only a plan written: no items listed unless asked for (ids, status, kind, tag).
    const planOnly = !!changed && !changed.created.length && !changed.updated.length;
    const filtered = opts.ids || opts.status || opts.kind || opts.tag;
    const items = planOnly && !filtered ? [] : await t.list({ ...opts, ids });
    const problems = [...(changed?.problems ?? []), ...refs.problems];
    return {
      ...(changed?.created.length ? { created: changed.created } : {}),
      ...(changed?.updated.length ? { updated: changed.updated } : {}),
      ...(changed?.plan_saved ? { plan_saved: true } : {}),
      ...(problems.length ? { problems } : {}),
      items,
    };
  }

  /**
   * The app's lessons page: the last lessons, each with its exercises and the notes added in it: those
   * created after it started (session_end included) and before the next one, within 12 hours.
   */
  async lessonsView(limit = 100) {
    const t = this.t;
    const { lessons } = await this.recentLessons(limit);
    if (!lessons.length) return { lessons: [] };
    const ids = JSON.stringify(lessons.map((l) => l.session_id));
    const lang = this.sessLang("s.");
    const [added, exercises] = await this.db.batch<Record<string, unknown>>([
      this.db
        .prepare(
          `SELECT n.id AS note_id, n.type, ${this.summarySql},
             (SELECT s.id FROM ${t.studySessions} s
              WHERE s.user_id = n.user_id AND s.started_at <= n.created_at AND s.started_at > n.created_at - ${12 * HOUR}${lang.sql}
                AND NOT ${this.emptySessionSql("s")}
              ORDER BY s.started_at DESC LIMIT 1) AS session_id
           FROM ${t.notes} n WHERE n.user_id = ? AND n.created_at >= ? ORDER BY n.created_at, n.rowid`,
        )
        .bind(...lang.vals, this.userId, Math.min(...lessons.map((l) => Date.parse(l.started_at!)))),
      this.db
        .prepare(
          `SELECT session_id, prompt, prompt_en, answer, expected, result, note FROM exercises
           WHERE user_id = ? AND language = ? AND session_id IN (SELECT value FROM json_each(?)) ORDER BY at, created_at`,
        )
        .bind(this.userId, this.schema.sessionLanguage ?? this.schema.language, ids),
    ]);
    const notesBy = groupBy(added!.results, (r) => r.session_id as string);
    const exBy = groupBy(exercises!.results, (r) => r.session_id as string);
    return {
      lessons: lessons.map((l) => ({
        ...l,
        added: (notesBy.get(l.session_id) ?? []).map((r) => {
          const [faces, rest] = this.splitSummary(r as Record<string, unknown> & { type: string });
          return { note_id: rest.note_id, ...faces };
        }),
        exercises: (exBy.get(l.session_id) ?? []).map(({ session_id: _, ...x }) => x),
      })),
    };
  }

  /** The app's debug page of the teaching state. */
  async teachingView() {
    return this.teaching.view();
  }

  /**
   * session_end's progress report from the reviews just planned (before commit): share
   * recalled vs the previous lessons, new cards started, lapses, cards that became stable
   * (stability crossed STABLE_DAYS), with the notes' faces. Early (volunteered) answers are ignored.
   */
  protected async lessonProgress(
    sessionId: string,
    entries: readonly { card: CoreCardRow<D>; rating: number; early?: boolean }[],
    final: ReadonlyMap<string, { state: SchedState }>,
  ) {
    const sched = entries.filter((e) => !e.early);
    if (!sched.length) return null;
    const t = this.t;
    const ids = [...new Set(sched.map((e) => e.card.id))];
    const { results: rows } = await this.db
      .prepare(
        `SELECT c.id AS card_id, n.id AS note_id, n.type, ${this.summarySql} FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
         WHERE c.user_id = ? AND c.id IN (SELECT value FROM json_each(?))`,
      )
      .bind(this.userId, JSON.stringify(ids))
      .all<Record<string, unknown> & { card_id: string; note_id: string; type: string }>();
    const face = new Map(
      rows.map((r) => {
        const [faces] = this.splitSummary(r);
        return [r.card_id, { note_id: r.note_id, ...faces }];
      }),
    );
    const item = (e: { card: CoreCardRow<D> }) => ({ ...face.get(e.card.id), direction: e.card.direction });
    // First review of each card in this batch tells where it started.
    const firstOf = new Map<string, (typeof sched)[number]>();
    for (const e of sched) if (!firstOf.has(e.card.id)) firstOf.set(e.card.id, e);
    const lapsed = sched.filter((e) => e.rating === 1 && e.card.state === 2);
    const started = [...firstOf.values()].filter((e) => e.card.state === 0);
    const nowStable = [...firstOf.values()].filter(
      (e) => e.card.stability < STABLE_DAYS && (final.get(e.card.id)?.state.stability ?? 0) >= STABLE_DAYS,
    );
    const again = sched.filter((e) => e.rating === 1).length;
    const lang = this.sessLang("s.");
    const prev = await this.db
      .prepare(
        `SELECT COUNT(*) AS reviews, SUM(r.rating = 1) AS again FROM ${t.reviewLog} r
         WHERE r.user_id = ? AND r.affects_schedule = 1 AND r.session_id IN (
           SELECT s.id FROM ${t.studySessions} s WHERE s.user_id = ? AND s.ended_at IS NOT NULL AND s.id != ?${lang.sql}
           ORDER BY s.ended_at DESC LIMIT 5)`,
      )
      .bind(this.userId, this.userId, sessionId, ...lang.vals)
      .first<{ reviews: number; again: number | null }>();
    return {
      reviews: sched.length,
      recalled: round2(1 - again / sched.length),
      ...(prev?.reviews ? { previous_lessons_recalled: round2(1 - (prev.again ?? 0) / prev.reviews) } : {}),
      new_cards_started: started.length,
      lapsed: lapsed.map(item),
      now_stable: nowStable.map(item),
    };
  }

  /**
   * Recurring mistakes over the last `days` (and since `since`), for the lesson brief:
   * per direction (reviews, again, hard, fail share), per answer part where the language
   * logs parts (de: article/plural, en: past/participle) with the notes most often wrong,
   * and the teacher's nudges. Scheduling reviews only; all decks of the language.
   */
  protected async errorPatterns(since: number, now: number, days = 30) {
    const t = this.t;
    const from = now - days * DAY;
    const { results: dirs } = await this.db
      .prepare(
        `SELECT c.direction, COUNT(*) AS reviews, SUM(r.rating = 1) AS again, SUM(r.rating = 2) AS hard,
           SUM(r.reviewed_at >= ?3) AS reviews_since, SUM(r.rating = 1 AND r.reviewed_at >= ?3) AS again_since
         FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
         WHERE r.user_id = ?1 AND r.affects_schedule = 1 AND r.reviewed_at >= ?2
         GROUP BY c.direction ORDER BY (SUM(r.rating <= 2) * 1.0 / COUNT(*)) DESC`,
      )
      .bind(this.userId, from, since)
      .all<{
        direction: D;
        reviews: number;
        again: number;
        hard: number;
        reviews_since: number;
        again_since: number;
      }>();
    const byDirection = dirs.map((d) => ({
      direction: d.direction,
      reviews: d.reviews,
      again: d.again,
      hard: d.hard,
      fail_share: round2((d.again + d.hard) / d.reviews),
      ...(d.reviews_since ? { since_last: { reviews: d.reviews_since, again: d.again_since } } : {}),
    }));
    let parts: {
      part: string;
      graded: number;
      wrong: number;
      wrong_since: number;
      notes: Record<string, unknown>[];
    }[] = [];
    if (this.schema.reviewParts) {
      const { results: totals } = await this.db
        .prepare(
          `SELECT j.key AS part, COUNT(*) AS graded, SUM(j.value = 0) AS wrong, SUM(j.value = 0 AND r.reviewed_at >= ?3) AS wrong_since
           FROM ${t.reviewLog} r, json_each(r.parts) j
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.parts IS NOT NULL
           GROUP BY j.key ORDER BY wrong DESC`,
        )
        .bind(this.userId, from, since)
        .all<{ part: string; graded: number; wrong: number; wrong_since: number }>();
      const { results: worst } = await this.db
        .prepare(
          `SELECT j.key AS part, n.id AS note_id, n.type, ${this.summarySql}, COUNT(*) AS wrong
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id JOIN ${t.notes} n ON n.id = c.note_id, json_each(r.parts) j
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.parts IS NOT NULL AND j.value = 0
           GROUP BY j.key, n.id ORDER BY wrong DESC LIMIT 60`,
        )
        .bind(this.userId, from)
        .all<Record<string, unknown> & { part: string; note_id: string; type: string; wrong: number }>();
      parts = totals
        .filter((p) => p.wrong > 0)
        .map((p) => ({
          ...p,
          notes: worst
            .filter((w) => w.part === p.part)
            .slice(0, 5)
            .map((w) => {
              const [faces] = this.splitSummary(w);
              return { note_id: w.note_id, ...faces, wrong: w.wrong };
            }),
        }));
    }
    const { results: nudges } = await this.db
      .prepare(
        `SELECT CASE WHEN review_id IS NULL THEN action ELSE 'sibling_' || action END AS action, COUNT(*) AS n
         FROM card_nudges WHERE user_id = ? AND language = ? AND created_at >= ? GROUP BY 1`,
      )
      .bind(this.userId, this.schema.language, from)
      .all<{ action: string; n: number }>();
    return {
      window_days: days,
      by_direction: byDirection,
      ...(parts.length ? { parts } : {}),
      ...(nudges.length ? { nudges: Object.fromEntries(nudges.map((x) => [x.action, x.n])) } : {}),
    };
  }

  /**
   * session_start's result, shared by every language. compact: counts, struggled notes (with
   * their failed answers), pending grading, patterns and lessons only (a voice lesson's start).
   * held_back.cards (the list) only with includeHeldCards; the counts are always there.
   */
  protected sessionBrief<O, L, P, Due extends object>(o: {
    sessionId: string;
    now: number;
    tz: string;
    since: number;
    sinceSource: string;
    unknown: string[];
    openSessions: O[];
    recentLessons: L[];
    patterns: P;
    perDeck: Awaited<ReturnType<StoreLessons<D, NI, NU>["deckOverview"]>>;
    due: Due | null;
    compact?: boolean;
    includeHeldCards?: boolean;
    /** From openSession: empty_sessions_skipped, stale_words (only when non-empty). */
    extras?: Record<string, unknown>;
    /** Today's new-note budget (newToday). */
    newToday: NewToday;
  }) {
    // Compact decks drop the per-direction counts, hardest_notes and reviews by source; typed as the
    // full deck overview so callers keep one shape (the dropped fields are simply absent).
    const decks = o.compact
      ? (o.perDeck.map((d) => ({
          deck: d.deck,
          due: { ...d.due, by_direction: undefined },
          struggled_since: d.struggled_since,
          pending_grading: d.pending_grading,
        })) as unknown as typeof o.perDeck)
      : o.perDeck;
    let due: Due | null = o.compact ? null : o.due;
    const held = (due as { held_back?: unknown } | null)?.held_back;
    if (due && !o.includeHeldCards && held && typeof held === "object") {
      const { cards: _, ...counts } = held as Record<string, unknown>;
      due = { ...due, held_back: counts };
    }
    // new_today is reported once, at the top level.
    if (due && "new_today" in due) {
      const { new_today: _, ...rest } = due as Record<string, unknown>;
      due = rest as Due;
    }
    return {
      session_id: o.sessionId,
      now: iso(o.now),
      tz: o.tz,
      since: iso(o.since),
      since_source: o.sinceSource,
      ...(o.unknown.length ? { unknown_decks: o.unknown } : {}),
      open_sessions: o.openSessions,
      recent_lessons: o.recentLessons,
      ...o.extras,
      patterns: o.patterns,
      pending_grading: o.perDeck.reduce((a, d) => a + d.pending_grading, 0),
      new_today: this.newTodayView(o.newToday),
      decks,
      ...(due ? { due } : {}),
    };
  }

  /** lesson_history: the last `limit` closed lessons (1..50, default 10), see recentLessons. */
  async lessonHistory(opts: { limit?: number } = {}) {
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
    const { lessons, empty_sessions_skipped } = await this.recentLessons(limit);
    return { lessons, ...(empty_sessions_skipped ? { empty_sessions_skipped } : {}) };
  }

  /**
   * SQL condition: session `s` (an alias of study_sessions) saved nothing: no review, seen mark,
   * lesson_note, next_steps, teaching item result, plan or exercise. Such sessions don't count as lessons (lesson_history) and don't set
   * session_start's since.
   */
  protected emptySessionSql(s: string) {
    const t = this.t;
    return `(NOT EXISTS (SELECT 1 FROM ${t.reviewLog} r WHERE r.session_id = ${s}.id AND r.user_id = ${s}.user_id)
      AND ${s}.lesson_note IS NULL AND ${s}.next_steps IS NULL
      AND NOT EXISTS (SELECT 1 FROM note_seen ns WHERE ns.session_id = ${s}.id AND ns.user_id = ${s}.user_id AND ns.language = '${this.schema.language}')
      AND NOT EXISTS (SELECT 1 FROM teach_item_results tr WHERE tr.session_id = ${s}.id AND tr.user_id = ${s}.user_id)
      AND NOT EXISTS (SELECT 1 FROM teach_plans tp WHERE tp.session_id = ${s}.id AND tp.user_id = ${s}.user_id)
      AND NOT EXISTS (SELECT 1 FROM exercises ex WHERE ex.session_id = ${s}.id AND ex.user_id = ${s}.user_id))`;
  }

  /**
   * The last closed lessons of this language, newest first: when, kind, the teacher's
   * lesson_note / next_steps, and what was reviewed (count, again/hard/good/easy, share recalled).
   * Empty sessions (no review, seen mark, lesson_note or next_steps, e.g. opened and auto-closed)
   * are left out and counted in empty_sessions_skipped, over the time the kept lessons cover
   * (all time when every lesson is shown). `keep` filters the lessons further (session_start).
   */
  protected async recentLessons(
    limit: number,
    keep: (l: { ended_at: string | null }, i: number) => boolean = () => true,
  ) {
    const t = this.t;
    const lang = this.sessLang("s.");
    const empty = this.emptySessionSql("s");
    const { results } = await this.db
      .prepare(
        `SELECT s.id, s.kind, s.started_at, s.ended_at, s.closed_by, s.lesson_note, s.next_steps,
           (SELECT COUNT(*) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS reviews,
           (SELECT SUM(r.rating = 1) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS again,
           (SELECT SUM(r.rating = 2) FROM ${t.reviewLog} r WHERE r.session_id = s.id AND r.user_id = s.user_id AND r.affects_schedule = 1) AS hard
         FROM ${t.studySessions} s
         WHERE s.user_id = ? AND s.ended_at IS NOT NULL${lang.sql} AND NOT ${empty}
         ORDER BY s.ended_at DESC LIMIT ?`,
      )
      .bind(this.userId, ...lang.vals, limit)
      .all<{
        id: string;
        kind: string | null;
        started_at: number;
        ended_at: number;
        closed_by: string | null;
        lesson_note: string | null;
        next_steps: string | null;
        reviews: number;
        again: number | null;
        hard: number | null;
      }>();
    const lessons = results
      .map((r) => ({
        session_id: r.id,
        kind: r.kind,
        started_at: iso(r.started_at),
        ended_at: iso(r.ended_at),
        ...endedBy(r.closed_by),
        reviews: r.reviews,
        ...(r.reviews
          ? { again: r.again ?? 0, hard: r.hard ?? 0, recalled: round2(1 - (r.again ?? 0) / r.reviews) }
          : {}),
        lesson_note: r.lesson_note,
        next_steps: r.next_steps,
      }))
      .filter(keep);
    // Empty sessions are counted over the window the lessons shown cover (all time if none was cut).
    const cut = results.length === limit || lessons.length < results.length;
    const from = cut && lessons.length ? Date.parse(lessons.at(-1)!.ended_at!) : -1;
    const skipped = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${t.studySessions} s
         WHERE s.user_id = ? AND s.ended_at IS NOT NULL AND s.ended_at >= ?${lang.sql} AND ${empty}`,
      )
      .bind(this.userId, from, ...lang.vals)
      .first<{ n: number }>();
    return { lessons, empty_sessions_skipped: skipped?.n ?? 0 };
  }

  // ---------- seen in a lesson / stale words ----------

  /**
   * session_end `seen`: mark notes as seen in this lesson (note_seen, one row per note and
   * session, latest time wins); no review, no nudge, schedule untouched. `resolve` (the language
   * store) matches each entry like a content review and may plan the creation of an unknown word.
   * `at` defaults to now and is checked like reviewed_at. Writes go into `w` (session_end's batch).
   */
  protected planSeen<T extends { at?: string | number }>(
    w: Writes<NI, NU>,
    sessionId: string,
    items: readonly (T | string)[] | undefined,
    now: number,
    tz: string,
    resolve: (item: T | string, i: number) => SeenResolution,
  ) {
    const seen: Record<string, unknown>[] = [];
    const problems: {
      index: number;
      field: "seen";
      status: string;
      reason: string;
      input: Record<string, unknown>;
      candidates?: unknown[];
    }[] = [];
    if (!items?.length) return { seen, problems };
    if (items.length > 300) throw new UserError("At most 300 seen entries per session_end");
    const times = items.map((x, i) => {
      try {
        return this.parseReviewTime(typeof x === "string" ? undefined : x.at, now, tz);
      } catch (e) {
        throw new UserError(`seen[${i}]: ${(e as Error).message.replace("reviewed_at", "at")}`);
      }
    });
    const latest = new Map<string, number>();
    items.forEach((x, i) => {
      const r = resolve(x, i);
      if ("status" in r) {
        problems.push({
          index: i,
          field: "seen",
          status: r.status,
          reason: r.reason,
          input: typeof x === "string" ? { text: x } : x,
          ...(r.candidates?.length ? { candidates: r.candidates } : {}),
        });
        return;
      }
      latest.set(r.note_id, Math.max(latest.get(r.note_id) ?? 0, times[i]!));
      seen.push({ index: i, note_id: r.note_id, ...r.faces, ...(r.created ? { note_created: true } : {}) });
    });
    for (const [id, at] of latest) w.seen.push([id, sessionId, at]);
    return { seen, problems };
  }

  /**
   * Topic summary (session_start `topics`): per topic tag (topic:food), the word notes in it, the
   * share known by ear (of the words with an ear card, those stable for TOPIC_KNOWN_DAYS; new words
   * count as not known; null when no word has that direction) and in production,
   * and the 3 weakest started words (lowest stability over both directions). Listening and production
   * stay separate: a learner may understand a topic well and still fail to produce it.
   */
  async topicSummary(decks?: string[], allWords = false) {
    const t = this.t;
    const { done_pct, descriptions } = this.topicSettings(await this.userSettings());
    const { ear, production } = this.schema.topicDirections;
    const { results } = await this.db
      .prepare(
        `SELECT g.tag, n.id AS note_id, n.type, ${this.summarySql},
           MAX(CASE WHEN c.direction = ?3 THEN c.state > 0 END) AS ear_has,
           MAX(CASE WHEN c.direction = ?3 AND c.state > 0 THEN c.stability END) AS ear_days,
           MAX(CASE WHEN c.direction = ?4 THEN c.state > 0 END) AS prod_has,
           MAX(CASE WHEN c.direction = ?4 AND c.state > 0 THEN c.stability END) AS prod_days,
           (SELECT COUNT(*) FROM (
              SELECT session_id FROM note_seen WHERE user_id = ?1 AND language = ?6 AND note_id = n.id
              UNION
              SELECT r.session_id FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
              WHERE rc.note_id = n.id AND r.session_id IS NOT NULL AND r.source IN ('lesson', 'chat'))) AS lessons
         FROM ${t.noteTags} g JOIN ${t.notes} n ON n.id = g.note_id JOIN ${t.decks} d ON d.id = n.deck_id
         JOIN ${t.cards} c ON c.note_id = n.id AND c.suspended = 0
         WHERE n.user_id = ?1 AND n.type = 'word' AND substr(g.tag, 1, ${TOPIC_PREFIX.length}) = ?2
           AND (?5 IS NULL OR d.name IN (SELECT value FROM json_each(?5)))
         GROUP BY g.tag, n.id ORDER BY g.tag`,
      )
      .bind(
        this.userId,
        TOPIC_PREFIX,
        ear,
        production,
        decks?.length ? JSON.stringify(decks) : null,
        this.schema.language,
      )
      .all<
        Record<string, unknown> & {
          tag: string;
          /** 1 started, 0 new, null no active card in that direction. */
          ear_has: number | null;
          ear_days: number | null;
          prod_has: number | null;
          /** Lesson sessions the word was reviewed or seen in. */
          lessons: number;
          prod_days: number | null;
        }
      >();
    const byTopic = new Map<string, typeof results>();
    for (const r of results) byTopic.set(r.tag, [...(byTopic.get(r.tag) ?? []), r]);
    const share = (rows: typeof results, card: "ear_has" | "prod_has", days: "ear_days" | "prod_days") => {
      const has = rows.filter((r) => r[card] != null);
      return has.length
        ? Math.round((100 * has.filter((r) => (r[days] ?? 0) >= TOPIC_KNOWN_DAYS).length) / has.length)
        : null;
    };
    const round = (d: number | null) => (d == null ? null : Math.round(d * 10) / 10);
    return [...byTopic].map(([tag, rows]) => {
      const topic = tag.slice(TOPIC_PREFIX.length);
      const ear = share(rows, "ear_has", "ear_days");
      const production = share(rows, "prod_has", "prod_days");
      const done = ear != null && production != null && Math.min(ear, production) >= done_pct;
      const word = (r: (typeof results)[number]) => {
        const [faces, rest] = this.splitSummary(r);
        return { note_id: rest.note_id, ...faces, ear_days: round(r.ear_days), production_days: round(r.prod_days) };
      };
      const weakest = rows
        .map((r) => ({ r, min: Math.min(r.ear_days ?? Infinity, r.prod_days ?? Infinity) }))
        .filter((x) => x.min < TOPIC_KNOWN_DAYS)
        .sort((a, b) => a.min - b.min)
        .slice(0, 3)
        .map(({ r }) => word(r));
      return {
        topic,
        ...(descriptions[topic] ? { description: descriptions[topic] } : {}),
        ...(done ? { done } : {}),
        words: rows.length,
        new: rows.filter((r) => r.lessons < NEW_UNTIL_LESSONS).length,
        known_by_ear_pct: ear,
        known_in_production_pct: production,
        weakest: done ? [] : weakest,
        // The app's Topics page: every word, with which directions it has, and the known threshold.
        ...(allWords
          ? {
              done_pct,
              list: rows.map((r) => ({ ...word(r), has_ear: r.ear_has != null, has_production: r.prod_has != null })),
            }
          : {}),
      };
    });
  }

  /**
   * The app's Progress page: word notes by stability per topic direction (understood / can say),
   * known = stable TOPIC_KNOWN_DAYS or more as on the Topics page; words started per local day
   * (first review of any of the word's cards), cumulated; started and reviews in the last 7 days;
   * topics known. Current state only: past stabilities aren't stored.
   */
  async progressView(tzIn?: string) {
    const t = this.t;
    const tz = tzIn && isValidTz(tzIn) ? tzIn : this.tz();
    const now = this.clock();
    const { ear, production } = this.schema.topicDirections;
    const [{ results }, week, topics] = await Promise.all([
      this.db
        .prepare(
          `SELECT n.id,
             MAX(c.direction = ?2 AND c.suspended = 0) AS has_ear,
             MAX(CASE WHEN c.direction = ?2 AND c.suspended = 0 AND c.state > 0 THEN c.stability END) AS ear,
             MAX(c.direction = ?3 AND c.suspended = 0) AS has_prod,
             MAX(CASE WHEN c.direction = ?3 AND c.suspended = 0 AND c.state > 0 THEN c.stability END) AS prod,
             (SELECT MIN(r.reviewed_at) FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
                WHERE rc.note_id = n.id AND r.user_id = ?1) AS first
           FROM ${t.notes} n JOIN ${t.cards} c ON c.note_id = n.id
           WHERE n.user_id = ?1 AND n.type = 'word' GROUP BY n.id`,
        )
        .bind(this.userId, ear, production)
        .all<{
          id: string;
          has_ear: number;
          ear: number | null;
          has_prod: number;
          prod: number | null;
          first: number | null;
        }>(),
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${t.reviewLog} WHERE user_id = ? AND reviewed_at >= ? AND superseded_by IS NULL`,
        )
        .bind(this.userId, now - 7 * DAY)
        .first<{ n: number }>(),
      this.topicSummary(),
    ]);
    // Stability buckets (days): new, under 1, 1-7, 7-30, 30-90, 90+.
    const EDGES = [1, TOPIC_KNOWN_DAYS, 30, 90];
    const direction = (has: "has_ear" | "has_prod", days: "ear" | "prod", name: string) => {
      const counts = [0, 0, 0, 0, 0, 0];
      let words = 0;
      for (const r of results) {
        if (!r[has]) continue;
        words++;
        const d = r[days];
        counts[d == null ? 0 : 1 + EDGES.filter((e) => d >= e).length]!++;
      }
      return { direction: name, words, known: counts[3]! + counts[4]! + counts[5]!, buckets: counts };
    };
    const firsts = results
      .map((r) => r.first)
      .filter((x): x is number => x != null)
      .sort((a, b) => a - b);
    const timeline: { date: string; started: number }[] = [];
    firsts.forEach((ms, i) => {
      const date = formatLocal(ms, tz).slice(0, 10);
      if (timeline.at(-1)?.date === date) timeline.at(-1)!.started = i + 1;
      else timeline.push({ date, started: i + 1 });
    });
    const milestones = [10, 25, 50, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000]
      .filter((m) => firsts.length >= m)
      .map((m) => ({ words: m, date: formatLocal(firsts[m - 1]!, tz).slice(0, 10) }));
    return {
      words: results.length,
      started: firsts.length,
      known_days: TOPIC_KNOWN_DAYS,
      bucket_edges_days: EDGES,
      directions: [direction("has_ear", "ear", ear), direction("has_prod", "prod", production)],
      timeline,
      milestones,
      this_week: { started: firsts.filter((ms) => ms >= now - 7 * DAY).length, reviews: week?.n ?? 0 },
      topics: { known: topics.filter((x) => x.done).length, total: topics.length },
    };
  }

  /**
   * The words the learner is working on (/mcp/everyday): those rated again or hard in the last 14 days,
   * then those started but not stable yet, weakest first. They end up in any chat's context, so every
   * text is kept to one short plain line. show_*: what the learner can't do without yet.
   */
  async everydayWords(limit = 10) {
    const t = this.t;
    const known = (await this.userSettings()).furigana_known_days;
    const { results } = await this.db
      .prepare(
        `SELECT n.id, n.type, ${this.summarySql},
           n.id IN (SELECT rc.note_id FROM ${t.reviewLog} r JOIN ${t.cards} rc ON rc.id = r.card_id
                    WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.rating <= 2 AND r.affects_schedule = 1
                      AND rc.suspended = 0) AS struggling,
           MIN(CASE WHEN c.suspended = 0 AND c.state > 0 THEN c.stability END) AS weakest,
           MAX(c.direction = ?3 AND c.state = 2 AND c.stability >= ${STABLE_DAYS}) AS understood,
           MAX(c.direction = 'kanji>kana' AND c.state = 2 AND c.stability >= ?4) AS readable
         FROM ${t.notes} n JOIN ${t.cards} c ON c.note_id = n.id
         WHERE n.user_id = ?1 AND n.type = 'word'
         GROUP BY n.id HAVING weakest IS NOT NULL AND (struggling OR weakest < ${STABLE_DAYS})
         ORDER BY struggling DESC, weakest, n.id LIMIT ?5`,
      )
      .bind(
        this.userId,
        this.clock() - 14 * DAY,
        this.schema.topicDirections.ear,
        typeof known === "number" ? known : 7,
        limit,
      )
      .all<Record<string, unknown> & { id: string; struggling: number; understood: number; readable: number }>();
    const line = (...parts: unknown[]) => {
      const text = plainText(
        parts
          .filter(Boolean)
          .join(" ")
          .replace(/[\s\p{Cc}]+/gu, " "),
      );
      return [...text.trim()].slice(0, 80).join("");
    };
    return results.map((r) => {
      const [f] = this.splitSummary(r);
      const reading = f.kanji ? line(f.kana) : null;
      return {
        id: r.id,
        text: line(f.article, f.kanji || f.kana || f.lemma || f.word),
        reading,
        meaning: line(f.meaning),
        why: r.struggling ? "struggling" : "recent",
        show_reading: !!reading && !r.readable,
        show_meaning: !r.understood,
      };
    });
  }

  /**
   * stale_words: word notes whose last lesson sighting is older than `days` days, oldest first.
   * A sighting is a seen mark (session_end `seen`) or a review with source lesson or chat;
   * ui/self reviews and nudges don't count, and notes never sighted in a lesson are not listed.
   * Notes whose cards are all suspended are left out.
   */
  async staleWords(opts: { days?: number; deck?: string; tag?: string; limit?: number } = {}) {
    const days = opts.days ?? STALE_DAYS;
    if (!(days >= 0)) throw new UserError("days must be 0 or more");
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
    const { total, words } = await this.staleRows(
      { days, decks: opts.deck ? [opts.deck.trim()] : undefined, tag: clean(opts.tag) ?? undefined, limit },
      this.clock(),
    );
    return { days, total, words };
  }

  /**
   * session_start `reading_first`: production cards in learning or relearning that keep failing,
   * hardest first, with what to suggest (reset when staged directions would hold production back
   * until reading is stable again, else suspend).
   */
  protected async readingFirst(now: number) {
    const t = this.t;
    const { ear, production } = this.schema.topicDirections;
    const settings = await this.userSettings();
    const staged = this.isStaged(settings) && !!this.schema.stages?.[production];
    const { results } = await this.db
      .prepare(
        `SELECT * FROM (SELECT n.id AS note_id, n.type, ${this.summarySql}, c.id AS card_id,
           (SELECT COUNT(*) FROM ${t.reviewLog} r WHERE r.card_id = c.id AND r.user_id = ?1 AND r.rating = 1
              AND r.reviewed_at >= ?2 AND r.affects_schedule = 1 AND r.superseded_by IS NULL) AS again,
           (SELECT MAX(s.stability) FROM ${t.cards} s WHERE s.note_id = n.id AND s.direction = ?3 AND s.state = 2
              AND s.suspended = 0) AS reading
         FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id
         WHERE c.user_id = ?1 AND c.direction = ?4 AND c.suspended = 0 AND c.state IN (1, 3) AND c.stability < 2)
         WHERE again >= ?5 ORDER BY again DESC, note_id LIMIT 10`,
      )
      .bind(this.userId, now - READING_FIRST_DAYS * DAY, ear, production, READING_FIRST_AGAIN)
      .all<Record<string, unknown> & { note_id: string; card_id: string; again: number; reading: number | null }>();
    return results.map((r) => {
      const [faces] = this.splitSummary(r);
      const holds = (r.reading ?? 0) >= STABLE_READING_DAYS;
      return {
        ...faces,
        note_id: r.note_id,
        card_id: r.card_id,
        again: r.again,
        reading_stability_days: r.reading == null ? null : Math.round(r.reading * 10) / 10,
        suggest: staged && !holds ? "reset" : "suspend",
      };
    });
  }

  protected async staleRows(opts: { days: number; decks?: string[]; tag?: string; limit: number }, now: number) {
    const t = this.t;
    const { results } = await this.db
      .prepare(
        `WITH sightings AS (
           SELECT note_id, seen_at AS at, 'seen' AS via FROM note_seen WHERE user_id = ?1 AND language = ?2
           UNION ALL
           SELECT c.note_id, r.reviewed_at, r.source FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id
           WHERE r.user_id = ?1 AND r.source IN ('lesson', 'chat')
         ), last AS (
           SELECT note_id, MAX(at) AS last_seen, via FROM sightings GROUP BY note_id
         )
         SELECT n.id AS note_id, n.type, ${this.summarySql}, d.name AS deck, l.last_seen, l.via, COUNT(*) OVER () AS total
         FROM last l JOIN ${t.notes} n ON n.id = l.note_id JOIN ${t.decks} d ON d.id = n.deck_id
         WHERE n.user_id = ?1 AND n.type = 'word' AND l.last_seen < ?3
           AND EXISTS (SELECT 1 FROM ${t.cards} c WHERE c.note_id = n.id AND c.suspended = 0)
           AND (?4 IS NULL OR d.name IN (SELECT value FROM json_each(?4)))
           AND (?5 IS NULL OR EXISTS (SELECT 1 FROM ${t.noteTags} g WHERE g.note_id = n.id AND g.tag = ?5))
         ORDER BY l.last_seen, n.id LIMIT ?6`,
      )
      .bind(
        this.userId,
        this.schema.language,
        now - opts.days * DAY,
        opts.decks?.length ? JSON.stringify(opts.decks) : null,
        opts.tag ?? null,
        opts.limit,
      )
      .all<Record<string, unknown> & { type: string; last_seen: number; total: number }>();
    return {
      total: results[0]?.total ?? 0,
      words: results.map(({ last_seen, total: _, ...row }) => {
        const [faces, rest] = this.splitSummary(row);
        return {
          note_id: rest.note_id,
          ...faces,
          deck: rest.deck,
          last_seen: iso(last_seen),
          days_ago: Math.floor((now - last_seen) / DAY),
          via: rest.via,
        };
      }),
    };
  }

  /**
   * session_start's per-deck overview since `since`: due counts per direction (with the
   * sibling-gap held_back), struggled_since, hardest_notes, reviews by source, pending grading.
   * `defaultDirections` is shown for decks without their own default_directions.
   */
  protected async deckOverview(
    decks: { id: string; name: string; description: string | null; default_directions: unknown }[],
    since: number,
    now: number,
    defaultDirections: readonly D[],
  ) {
    const t = this.t;
    const deckIds = JSON.stringify(decks.map((d) => d.id));
    const join = `JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} d ON d.id = n.deck_id`;
    const inDecks = `d.id IN (SELECT value FROM json_each(?))`;
    const summary = this.summarySql;
    const [counts, struggled, hardest, bySource, pendingRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT d.name AS deck, c.direction,
             SUM(c.state != 0 AND c.due <= ?1) AS due_reviews,
             SUM(c.state = 0 AND NOT ${this.staged.locked}) AS new_available,
             SUM(c.state IN (1, 3)) AS learning,
             SUM(c.state != 0 AND c.due <= ?1 AND EXISTS (
               SELECT 1 FROM ${t.cards} s JOIN ${t.reviewLog} r ON r.card_id = s.id
               WHERE s.note_id = c.note_id AND s.id != c.id AND r.reviewed_at > ?4
                 AND r.reviewed_at > COALESCE(c.last_review, -1))) AS held_back
           FROM ${t.cards} c ${join}
           WHERE c.user_id = ?2 AND c.suspended = 0 AND ${this.notPending} AND ${inDecks.replace("?", "?3")}
           GROUP BY d.id, c.direction ORDER BY c.direction`,
        )
        .bind(now, this.userId, deckIds, now - DEFAULT_SIBLING_GAP)
        .all<{
          deck: string;
          direction: D;
          due_reviews: number;
          new_available: number;
          learning: number;
          held_back: number;
        }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, n.id AS note_id, n.type, ${summary}, n.trap,
             c.id AS card_id, c.direction, c.lapses, c.due,
             SUM(r.rating = 1) AS again, SUM(r.rating = 2) AS hard, MAX(r.reviewed_at) AS last_failed_at,
             (SELECT x.rating FROM ${t.reviewLog} x WHERE x.card_id = c.id AND x.affects_schedule = 1 ORDER BY x.reviewed_at DESC, x.rowid DESC LIMIT 1) AS latest_rating,
             (SELECT json_object('review_id', x.id, 'answer', x.answer, 'source', x.source, 'rating', x.rating) FROM ${t.reviewLog} x
                WHERE x.card_id = c.id AND x.affects_schedule = 1 AND x.rating <= 2 ORDER BY x.reviewed_at DESC, x.rowid DESC LIMIT 1) AS last_failed
           FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${join}
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND r.rating <= 2 AND r.affects_schedule = 1 AND ${inDecks.replace("?", "?3")}
           GROUP BY c.id ORDER BY again DESC, last_failed_at DESC LIMIT 300`,
        )
        .bind(this.userId, since, deckIds)
        .all<
          Record<string, unknown> & {
            deck: string;
            type: string;
            direction: D;
            latest_rating: number;
            due: number;
            last_failed_at: number;
            last_failed: string | null;
          }
        >(),
      this.db
        .prepare(
          `SELECT * FROM (
             SELECT d.name AS deck, n.id AS note_id, n.type, ${summary}, n.trap,
               SUM(c.lapses) AS lapses, ROUND(MIN(c.stability), 2) AS min_stability_days,
               GROUP_CONCAT(c.direction || ' (lapses ' || c.lapses || ', stability ' || ROUND(c.stability, 1) || 'd)', '; ') AS directions,
               ROW_NUMBER() OVER (PARTITION BY d.id ORDER BY SUM(c.lapses) DESC, MIN(c.stability) ASC) AS rk
             FROM ${t.cards} c ${join}
             WHERE c.user_id = ?1 AND c.suspended = 0 AND c.state != 0 AND ${inDecks.replace("?", "?2")}
             GROUP BY n.id HAVING ${this.struggling.replace("?", "?3")}
           ) WHERE rk <= 15 ORDER BY deck, rk`,
        )
        .bind(this.userId, deckIds, since)
        .all<Record<string, unknown> & { deck: string; rk: number }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, r.source, COUNT(*) AS reviews FROM ${t.reviewLog} r JOIN ${t.cards} c ON c.id = r.card_id ${join}
           WHERE r.user_id = ?1 AND r.reviewed_at >= ?2 AND ${inDecks.replace("?", "?3")} GROUP BY d.id, r.source`,
        )
        .bind(this.userId, since, deckIds)
        .all<{ deck: string; source: string; reviews: number }>(),
      this.db
        .prepare(
          `SELECT d.name AS deck, COUNT(*) AS n FROM ${t.pendingAnswers} p JOIN ${t.cards} c ON c.id = p.card_id ${join}
           WHERE p.user_id = ?1 AND p.graded_at IS NULL AND ${inDecks.replace("?", "?2")} GROUP BY d.id`,
        )
        .bind(this.userId, deckIds)
        .all<{ deck: string; n: number }>(),
    ]);

    return decks.map((d) => {
      const dirs = counts.results.filter((c) => c.deck === d.name).map(({ deck: _, ...c }) => c);
      const sum = (k: "due_reviews" | "new_available" | "learning" | "held_back") =>
        dirs.reduce((a, c) => a + (c[k] ?? 0), 0);
      return {
        deck: d.name,
        description: d.description,
        default_directions: d.default_directions ?? [...defaultDirections],
        // due_reviews = available_now + held_back (held back by the sibling gap after a sibling was just reviewed).
        due: {
          due_reviews: sum("due_reviews"),
          available_now: sum("due_reviews") - sum("held_back"),
          held_back: sum("held_back"),
          new_available: sum("new_available"),
          learning: sum("learning"),
          by_direction: dirs,
        },
        struggled_since: struggled.results
          .filter((s) => s.deck === d.name)
          .slice(0, 40)
          .map(
            ({
              deck: _,
              latest_rating,
              due,
              last_failed_at,
              last_failed,
              ...row
            }): Record<string, unknown> & { last_failed_at: string | null; next_due: string | null } => {
              const [faces, s] = this.splitSummary(row);
              // The latest failed answer, so a false negative (e.g. kanji typed on a kana face) shows without note_history.
              const lf = parseJson<{
                review_id: string;
                answer: string | null;
                source: string;
                rating: number;
              } | null>(last_failed, null);
              const kanjiOnKana =
                !!lf?.answer &&
                String(row.direction).endsWith(">kana") &&
                /[\u3400-\u9fff\uf900-\ufaff]/.test(lf.answer);
              return {
                ...faces,
                ...s,
                last_failed_at: iso(last_failed_at),
                ...(lf
                  ? {
                      last_failed: {
                        // regrade_reviews takes it directly (no note_history needed).
                        review_id: lf.review_id,
                        answer: lf.answer,
                        source: lf.source,
                        rating: RATING_NAMES[lf.rating],
                        ...(kanjiOnKana ? { answer_has_kanji_on_kana_face: true } : {}),
                      },
                    }
                  : {}),
                latest_rating: RATING_NAMES[latest_rating],
                next_due: iso(due),
              };
            },
          ),
        // Notes already in struggled_since (with their failed answers) aren't listed again.
        hardest_notes: hardest.results
          .filter(
            (h) => h.deck === d.name && !struggled.results.some((x) => x.deck === d.name && x.note_id === h.note_id),
          )
          .map(({ deck: _, rk: __, ...row }): Record<string, unknown> => {
            const [faces, h] = this.splitSummary(row);
            return { ...faces, ...h };
          }),
        reviews_since_by_source: Object.fromEntries(
          bySource.results.filter((s) => s.deck === d.name).map((s) => [s.source, s.reviews]),
        ),
        // Answers typed in the UI with "Grade later": read them with get_pending_grading, grade with rate/session_end.
        pending_grading: pendingRows.results.find((p) => p.deck === d.name)?.n ?? 0,
      };
    });
  }

  /**
   * First step of session_end: load the session and decide whether this call may write.
   * - `duplicate`: the exact same request was already applied (client retry); return it as is.
   * - otherwise `appending` is true when adding to a session already closed by session_end
   *   (only with `append`); an auto-closed session may still be ended once.
   * `request` is everything that identifies the call (hashed for idempotency).
   */
  protected async beginSessionEnd(sessionId: string, request: object, append: boolean | undefined) {
    const requestHash = await sha256Hex(stableJson({ sessionId, ...request }));
    const lang = this.sessLang();
    const session = await this.db
      .prepare(`SELECT * FROM ${this.t.studySessions} WHERE id = ? AND user_id = ?${lang.sql}`)
      .bind(sessionId, this.userId, ...lang.vals)
      .first<SessionRow>();
    if (!session) {
      const { results: open } = await this.db
        .prepare(
          `SELECT id, started_at FROM ${this.t.studySessions} WHERE user_id = ? AND ended_at IS NULL${lang.sql}
           ORDER BY started_at DESC LIMIT 3`,
        )
        .bind(this.userId, ...lang.vals)
        .all<{ id: string; started_at: number }>();
      const ids = open.map((o) => `${o.id} (started ${iso(o.started_at)})`).join(", ");
      throw new UserError(
        `No study session ${sessionId}. ${ids ? `Open sessions: ${ids}` : "None is open: call session_start first"}`,
      );
    }
    let appending = false;
    if (session.ended_at != null && session.closed_by !== "auto") {
      const how = endedBy(session.closed_by);
      if (session.closed_by === "session_end" && session.end_request_hash === requestHash) {
        // The same call again (a client retry after a lost response): it was applied once, report that.
        return {
          session,
          requestHash,
          appending,
          duplicate: {
            session_id: sessionId,
            duplicate_request: true,
            note: "This exact session_end was already applied; nothing was written again.",
            started_at: iso(session.started_at),
            ended_at: iso(session.ended_at),
            ...how,
            summary: parseJson<Record<string, unknown>>(session.summary, {}),
          },
        };
      }
      if (!append) {
        throw new UserError(
          `Session ${sessionId} already ended at ${iso(session.ended_at)} (ended_by: ${how.ended_by}: ${how.ended_reason}; ` +
            `what it saved: ${session.summary ?? "no summary"}). Nothing was written. To add these reviews anyway, call session_end again with append: true ` +
            `(reviews identical to ones already saved in this session are skipped), or start a new session.`,
        );
      }
      appending = true;
    }
    return { session, requestHash, appending, duplicate: null };
  }

  /** Keys "card_id|rating|reviewed_at" of reviews already saved in a session (append: skip duplicates). */
  protected async savedReviewKeys(sessionId: string) {
    const { results: done } = await this.db
      .prepare(`SELECT card_id, rating, reviewed_at FROM ${this.t.reviewLog} WHERE user_id = ? AND session_id = ?`)
      .bind(this.userId, sessionId)
      .all<{ card_id: string; rating: number; reviewed_at: number }>();
    return new Set(done.map((d) => `${d.card_id}|${d.rating}|${d.reviewed_at}`));
  }

  /**
   * Voice sessions: reviews without reviewed_at are spread evenly, in the given order, between
   * the session's start and its end (now, or the time it was already closed at), instead of all
   * being stamped now. Text sessions and explicit times are unchanged.
   */
  /**
   * The lesson's end: session_end's ended_at (between the start and now), else for a voice lesson
   * the latest reviewed_at the teacher gave (voice lessons are written up after they end), else now.
   * `explicit`: an append moves the stored end only when ended_at is given.
   */
  protected lessonEnd(
    session: SessionRow,
    endedAt: string | null | undefined,
    given: readonly { at: number; timeGiven: boolean }[],
    now: number,
    tz: string,
  ) {
    if (endedAt) {
      let at: number;
      try {
        at = this.parseReviewTime(endedAt, now, tz);
      } catch (e) {
        throw new UserError(`ended_at: ${(e as Error).message}`);
      }
      if (at < session.started_at)
        throw new UserError(`ended_at: before the session started (${new Date(session.started_at).toISOString()})`);
      return { at, explicit: true };
    }
    const times = given.filter((x) => x.timeGiven).map((x) => x.at);
    if (session.kind === "voice" && times.length)
      return { at: Math.min(now, Math.max(session.started_at, ...times)), explicit: false };
    return { at: now, explicit: false };
  }

  protected spreadVoiceTimes(session: SessionRow, items: { at: number; timeGiven: boolean }[], now: number) {
    if (session.kind !== "voice") return;
    const open = items.filter((x) => !x.timeGiven);
    if (!open.length) return;
    const end = Math.min(now, session.ended_at ?? now);
    const start = Math.min(session.started_at, end);
    open.forEach((x, k) => {
      x.at = Math.round(start + ((end - start) * (k + 1)) / (open.length + 1));
    });
  }

  /**
   * Close the session FIRST in the batch, then abort the batch if that changed
   * nothing (already ended by a concurrent or retried call): the guard re-inserts
   * the session's own primary key only when changes() = 0, which fails the
   * whole transaction with a UNIQUE error -> nothing is written twice.
   * The update only applies if the session is still as read (open, auto-closed, or for
   * append the same end), so concurrent calls can't both write. Returns the stored end time.
   */
  protected closeSession(
    w: Writes<NI, NU>,
    session: SessionRow,
    summary: unknown,
    requestHash: string,
    now: number,
    lesson: LessonInput = {},
    appending = false,
    end: { at: number; explicit: boolean } = { at: now, explicit: false },
  ) {
    const t = this.t;
    // The update below only applies to the session as read, so joining here can't lose a concurrent note.
    const note = joinLessonText(session.lesson_note, lessonText(lesson.lesson_note, "lesson_note"));
    const next = joinLessonText(session.next_steps, lessonText(lesson.next_steps, "next_steps"));
    const l = this.schema.sessionLanguage;
    const endedAt = appending && session.ended_at != null && !end.explicit ? session.ended_at : end.at;
    w.first.push(
      this.db
        .prepare(
          // An append keeps the lesson's own end (lesson_history shows lesson length) and records
          // its time in appended_at; the request-hash guard keeps two concurrent appends apart.
          `UPDATE ${t.studySessions} SET ended_at = ?1, summary = ?2, closed_by = 'session_end', end_request_hash = ?3,
             lesson_note = ?8, next_steps = ?9, appended_at = ?11
           WHERE id = ?4 AND user_id = ?5 AND COALESCE(ended_at, -1) = ?6 AND COALESCE(closed_by, '') = ?7
             AND COALESCE(end_request_hash, '') = ?10`,
        )
        .bind(
          endedAt,
          JSON.stringify(summary),
          requestHash,
          session.id,
          this.userId,
          session.ended_at ?? -1,
          session.closed_by ?? "",
          note,
          next,
          session.end_request_hash ?? "",
          appending ? now : (session.appended_at ?? null),
        ),
      this.db
        .prepare(
          `INSERT INTO ${t.studySessions} (id, user_id, since, started_at, language) SELECT ?, ?, 0, 0, ? WHERE changes() = 0`,
        )
        .bind(session.id, this.userId, l),
    );
    return endedAt;
  }
}
