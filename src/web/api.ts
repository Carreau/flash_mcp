import { type BrowseOptions, BROWSE_DUE, BROWSE_LINKS, BROWSE_SORTS, BROWSE_STATES } from "../db/core";
import { type LanguageTables, STAGE_DAYS } from "../db/schema";
import { FIELD_MAX, Store, UserError } from "../db/store";
import { CONNECTORS, type StoreOf, type WordLangCode } from "../connectors";
import { isLangCode, LANGUAGE_CODES, type LangCode } from "../languages";
import { acceptedAnswers, acceptedWithWarning, splitDirection, type Direction } from "../model/directions";
import { checkAnswer, imeReading, kanjiMatches, partlyKana, splitKanaKanji } from "../model/grading";
import { FALLBACK_TZ, formatLocal, isValidTz, parseTime } from "../model/time";
import { signOutEverywhere } from "./session";

// JSON API behind the browser UI. Every handler runs as the session's user
// through a store, which scopes all queries by user_id.
// Paths: /api/<lang>/... with lang one of src/languages.ts's codes.
// /api/me and /api/languages are language-neutral.

const TABLES = (lang: LangCode): LanguageTables => CONNECTORS[lang].schema.tables;

type WordStore = StoreOf<WordLangCode>;
const makeWordStore = (lang: WordLangCode, db: D1Database, userId: string): WordStore =>
  CONNECTORS[lang].makeStore(db, userId);
const COMMON_EDIT_FIELDS = ["deck", "meaning", "front", "back", "notes", "trap", "tags"];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const err = (message: string, status: number) => json({ error: message }, status);

const num = (v: string | null) => (v == null || v === "" ? undefined : Number(v));
const str = (v: string | null) => (v == null || v === "" ? undefined : v);
const bool = (v: string | null) => (v == null || v === "" ? undefined : v === "true" || v === "1");

async function body<T>(request: Request): Promise<T> {
  let b: unknown;
  try {
    b = await request.json();
  } catch {
    throw new UserError("Body must be JSON");
  }
  if (b == null || typeof b !== "object") throw new UserError("Body must be a JSON object");
  checkSizes(b);
  return b as T;
}

/** The length limit of the teacher tools, for every text in a request. */
function checkSizes(v: unknown): void {
  if (typeof v === "string" && v.length > FIELD_MAX) throw new UserError(`Text too long (max ${FIELD_MAX} characters)`);
  if (v && typeof v === "object") Object.values(v).forEach(checkSizes);
}

/** A request's list of objects. */
function entries<T extends object>(v: readonly T[] | undefined, name: string): readonly T[] {
  if (!Array.isArray(v) || v.length > 500 || v.some((x) => x == null || typeof x !== "object"))
    throw new UserError(`${name} must be a list of at most 500 objects`);
  return v;
}

/** ime: what the learner typed before the Japanese keyboard made kanji of it (see imeReading). */
interface AnswerToCheck {
  card_id: string;
  answer: string;
  ime?: { shown?: string; keys?: string };
}

/** Look up cards + notes for answer checking, scoped to the user. */
async function checkAnswers(env: Env, userId: string, answers: AnswerToCheck[]) {
  if (!Array.isArray(answers) || answers.length > 50) throw new UserError("answers must be a list of at most 50");
  const { results } = await env.DB.prepare(
    `SELECT c.id AS card_id, c.direction, n.type, n.kanji, n.kana, n.meaning, n.front, n.back, n.extra,
            c.note_id, (SELECT k.id FROM cards k WHERE k.note_id = n.id AND k.direction = 'meaning>kanji') AS kanji_card_id,
            EXISTS (SELECT 1 FROM cards k WHERE k.note_id = n.id AND k.direction = 'kanji>kana' AND k.suspended = 0
                      AND k.state != 0 AND k.stability >= COALESCE(json_extract(d.stage_days, '$.kanji'), ?3)) AS kanji_known
     FROM (SELECT DISTINCT value FROM json_each(?2)) j CROSS JOIN cards c ON c.id = j.value
     JOIN notes n ON n.id = c.note_id JOIN decks d ON d.id = n.deck_id
     WHERE c.user_id = ?1`,
  )
    .bind(userId, JSON.stringify(answers.map((a) => a.card_id)), STAGE_DAYS.kanji)
    .all<{
      card_id: string;
      note_id: string;
      direction: Direction;
      type: "word" | "basic";
      kanji: string | null;
      kana: string | null;
      meaning: string | null;
      front: string | null;
      back: string | null;
      extra: string | null;
      kanji_card_id: string | null;
      kanji_known: number;
    }>();
  const byId = new Map(results.map((r) => [r.card_id, r]));
  const checked = answers.map(({ card_id, answer, ime }) => {
    const c = byId.get(card_id);
    if (!c) throw new UserError(`No card ${card_id}`);
    const [show, face] = splitDirection(c.direction);
    const extra = c.extra ? (JSON.parse(c.extra) as Record<string, unknown>) : {};
    const note = { ...c, extra };
    const expected = acceptedAnswers(note, face, show);
    // kanji>kana: the note's kanji and alt_kanji are right but leave the reading unchecked.
    const withWarning = acceptedWithWarning(note, face, show);
    const shownText = (c as unknown as Record<string, string | null>)[show] ?? undefined;
    // Sentences: the raw texts with furigana markup, so kanji and kana can be mixed per word.
    const alts = face === "back" ? extra.alt_backs : face === "front" ? extra.alt_fronts : null;
    const marked =
      face === "front" || face === "back"
        ? [c[face], ...(Array.isArray(alts) ? (alts as unknown[]) : [])].filter(
            (x): x is string => typeof x === "string",
          )
        : [];
    // meaning>kana answered with reading and kanji ("いぬ/犬"): the reading grades this card; the kanji
    // is checked against the note and, when the note has a meaning>kanji card, graded there (the
    // learner's app sends that review), so the two skills stay independent.
    const forms = [c.kanji, ...(Array.isArray(extra.alt_kanji) ? (extra.alt_kanji as string[]) : [])];
    const given = String(answer ?? "");
    const typed = face === "kana" && show === "meaning" && c.kanji ? splitKanaKanji(given) : null;
    // Same when the reading was captured before the keyboard turned it into kanji.
    const reading =
      face === "kana" && ime && !typed
        ? imeReading(String(ime.shown ?? ""), String(ime.keys ?? ""), [...expected, c.kana ?? ""])
        : null;
    const split =
      typed ??
      (reading && show === "meaning" && c.kanji && !partlyKana(given, forms, c.kana ?? "")
        ? { kana: reading, kanji: given }
        : null);
    return {
      card_id,
      face,
      ...checkAnswer(face, reading ?? typed?.kana ?? given, expected, shownText, marked, withWarning),
      ...(reading ? { reading } : {}),
      expected,
      ...(split
        ? {
            kanji: {
              answer: split.kanji,
              correct: kanjiMatches(split.kanji, forms),
              expected: c.kanji,
              card_id: c.kanji_card_id,
            },
          }
        : {}),
    };
  });
  // Writing the kanji is tracked without being asked: once its reading is solid, the word gets a
  // meaning>kanji card, suspended, which only these verdicts review. (Switched on, it is asked too.)
  for (const r of checked) {
    const c = byId.get(r.card_id)!;
    if (!r.kanji || r.kanji.card_id || !c.kanji_known) continue;
    const [, row] = await env.DB.batch<{ id: string }>([
      env.DB.prepare(
        `INSERT OR IGNORE INTO cards (id, user_id, note_id, direction, suspended, due, created_at)
         VALUES (?1, ?2, ?3, 'meaning>kanji', 1, ?4, ?4)`,
      ).bind(crypto.randomUUID(), userId, c.note_id, Date.now()),
      env.DB.prepare(`SELECT id FROM cards WHERE note_id = ? AND direction = 'meaning>kanji'`).bind(c.note_id),
    ]);
    r.kanji.card_id = row!.results[0]!.id;
  }
  return checked;
}

/**
 * When cards come due: "now" (overdue, due, plus new cards) then one bucket per local day
 * (index 0 = the rest of today), then "later". Active cards only; cards with an answer
 * waiting for grading are skipped, like the due counts. Read-only, one query.
 */
async function dueForecast(
  env: Env,
  userId: string,
  t: LanguageTables,
  opts: { deck?: string; days: number; tz: string },
) {
  const days = Math.max(1, Math.min(60, Math.floor(opts.days) || 14));
  if (!isValidTz(opts.tz)) throw new UserError(`Unknown time zone "${opts.tz}"`);
  const now = Date.now();
  const [y, mo, d] = formatLocal(now, opts.tz).slice(0, 10).split("-").map(Number) as [number, number, number];
  const dates: string[] = [];
  const bounds: number[] = []; // local midnight that ends day i
  for (let i = 0; i < days; i++) {
    dates.push(new Date(Date.UTC(y, mo - 1, d + i)).toISOString().slice(0, 10));
    bounds.push(parseTime(new Date(Date.UTC(y, mo - 1, d + i + 1)).toISOString().slice(0, 10), opts.tz));
  }
  const { results } = await env.DB.prepare(
    `SELECT bucket, is_new, COUNT(*) AS n FROM (
       SELECT c.state = 0 AS is_new,
              CASE WHEN c.state = 0 OR c.due <= ?2 THEN -1 ELSE (SELECT COUNT(*) FROM json_each(?3) WHERE value <= c.due) END AS bucket
       FROM ${t.cards} c JOIN ${t.notes} n ON n.id = c.note_id JOIN ${t.decks} dk ON dk.id = n.deck_id
       WHERE c.user_id = ?1 AND c.suspended = 0
         AND NOT EXISTS (SELECT 1 FROM ${t.pendingAnswers} pa WHERE pa.card_id = c.id AND pa.graded_at IS NULL)
         -- Like get_due: a new card is only offered once its due time has passed.
         AND NOT (c.state = 0 AND c.due > ?2)
         AND (?4 IS NULL OR dk.name = ?4))
     GROUP BY bucket, is_new`,
  )
    .bind(userId, now, JSON.stringify(bounds), opts.deck ?? null)
    .all<{ bucket: number; is_new: number; n: number }>();
  const out = {
    tz: opts.tz,
    today: dates[0]!,
    now: { reviews: 0, new: 0 },
    days: dates.map((date) => ({ date, reviews: 0 })),
    later: { reviews: 0 },
  };
  for (const r of results) {
    if (r.bucket < 0) out.now[r.is_new ? "new" : "reviews"] += r.n;
    else if (r.bucket >= days) out.later.reviews += r.n;
    else out.days[r.bucket]!.reviews += r.n;
  }
  return out;
}

export async function handleApi(
  request: Request,
  env: Env,
  user: { userId: string; email: string },
): Promise<Response> {
  const url = new URL(request.url);
  const m = request.method;
  // CSRF: a custom header can't be sent cross-origin without a CORS preflight, which we never allow.
  if (m !== "GET" && request.headers.get("X-Requested-With") !== "flash")
    return err("Missing X-Requested-With header", 403);

  try {
    if (m === "GET" && url.pathname === "/api/me")
      return json({
        email: user.email,
        languages: LANGUAGE_CODES,
        version: { commit: env.GIT_COMMIT ?? null, deployed_at: env.DEPLOYED_AT ?? null },
      });
    if (m === "POST" && url.pathname === "/api/signout-everywhere")
      return json(await signOutEverywhere(env, user.userId));
    if (m === "GET" && url.pathname === "/api/languages") return json(await languageCounts(env, user.userId));
    const route = /^\/api\/([a-z]+)(\/.*)$/.exec(url.pathname);
    const lang = route?.[1];
    if (!route || !isLangCode(lang))
      return err(`Not found: use /api/<language>/... (${LANGUAGE_CODES.join(", ")})`, 404);
    const path = route[2]!;
    const api: Api = { request, env, user, path, q: url.searchParams, m };
    if (lang === "ja") return await handleJa(api);
    return await handleWord(api, lang, makeWordStore(lang, env.DB, user.userId));
  } catch (e) {
    if (e instanceof UserError) return err(e.message, 400);
    if (e instanceof URIError) return err("Bad URL", 400);
    throw e;
  }
}

interface Api {
  request: Request;
  env: Env;
  user: { userId: string; email: string };
  path: string;
  q: URLSearchParams;
  m: string;
}

/** The app holds a word's other directions back this long after a review (teachers' get_due: 6 h). */
const APP_SIBLING_GAP_HOURS = 3;

/**
 * Notes, due reviews and available new cards per language (the home page), in one batch. The
 * counts are get_due's due_review_cards / new_cards_available (dueSummaryQuery), so they match
 * the review screen (held-back siblings excluded, new cards within today's budget).
 */
async function languageCounts(env: Env, userId: string) {
  const stores = LANGUAGE_CODES.map((l) => (l === "ja" ? new Store(env.DB, userId) : makeWordStore(l, env.DB, userId)));
  const summaries = stores.map((s) => s.dueSummaryQuery(undefined, { sibling_gap_hours: APP_SIBLING_GAP_HOURS }));
  const rs = await env.DB.batch([
    ...LANGUAGE_CODES.map((l) =>
      env.DB.prepare(`SELECT COUNT(*) AS n FROM ${TABLES(l).notes} WHERE user_id = ?`).bind(userId),
    ),
    ...summaries.flatMap((s) => s.stmts),
  ]);
  let i = LANGUAGE_CODES.length;
  return LANGUAGE_CODES.map((language, k) => {
    const notes = (rs[k]?.results[0] as { n?: number } | undefined)?.n ?? 0;
    const s = summaries[k]!;
    const counts = s.finish(rs.slice(i, (i += s.stmts.length)));
    if (!notes) return { language, notes, due_reviews: 0, new_cards: 0 };
    return { language, notes, ...counts };
  });
}

/** Routes shared by every language; null when the path isn't one of them. */
async function shared(api: Api, store: Store | WordStore, lang: LangCode): Promise<Response | null> {
  const { path, q, m, env, user, request } = api;
  if (m === "GET" && path === "/decks") return json(await store.listDecks());
  if (m === "POST" && path === "/more_new") {
    const b = await body<{ count: number; tz?: string }>(request);
    return json(await store.moreNewToday(b.count, typeof b.tz === "string" ? b.tz : undefined));
  }
  // Settings page: when a deck's harder directions open.
  if (m === "PUT" && path === "/decks") {
    const b = await body<{ name: string; production_after_days?: number | null; kanji_after_days?: number | null }>(
      request,
    );
    const { production_after_days, kanji_after_days } = b;
    return json(await store.updateDeck(String(b.name), { production_after_days, kanji_after_days }));
  }
  if (m === "GET" && path === "/settings") return json(await store.getSettings());
  if (m === "PUT" && path === "/settings") return json(await store.updateSettings(await body(api.request)));
  if (m === "GET" && path === "/tags") return json(await store.listTags());
  if (m === "GET" && path === "/due_forecast") {
    return json(
      await dueForecast(env, user.userId, TABLES(lang), {
        deck: str(q.get("deck")),
        days: num(q.get("days")) ?? 14,
        tz: str(q.get("tz")) ?? FALLBACK_TZ,
      }),
    );
  }
  if (m === "POST" && path === "/rate") {
    const b = await body<{ reviews: Parameters<Store["rate"]>[0] }>(request);
    return json(await store.rate(entries(b.reviews, "reviews").map((r) => ({ ...r, source: "ui" as const }))));
  }
  if (m === "POST" && path === "/grade-later") {
    const b = await body<{ answers: { card_id: string; answer?: string; review_id?: string; asked_via?: string }[] }>(
      request,
    );
    // Time is the server's: the learner answers now. review_id: client UUID, retries are duplicates.
    return json(
      await store.gradeLater(
        entries(b.answers, "answers").map((a) => ({
          card_id: String(a.card_id),
          answer: a.answer == null ? null : String(a.answer),
          review_id: a.review_id,
          asked_via: a.asked_via,
        })),
      ),
    );
  }
  if (m === "GET" && path === "/pending")
    return json(await store.pendingGrading({ deck: str(q.get("deck")), limit: num(q.get("limit")) }));
  if (m === "GET" && path === "/feedback")
    return json(await store.feedbackInbox({ unseen_only: bool(q.get("unseen")), limit: num(q.get("limit")) }));
  if (m === "POST" && path === "/feedback/seen") {
    const b = await body<{ review_ids: string[] }>(request);
    return json(await store.markFeedbackSeen(b.review_ids));
  }
  if (m === "GET" && path === "/stats") {
    // The Stats page: the store's statsView plus the next 30 days of the due forecast.
    const deck = str(q.get("deck"));
    const tz = str(q.get("tz")) ?? FALLBACK_TZ;
    const [view, forecast] = await Promise.all([
      store.statsView({ deck, days: num(q.get("days")), tz }),
      dueForecast(env, user.userId, TABLES(lang), { deck, days: 30, tz }),
    ]);
    return json({ ...view, forecast });
  }
  // Debug page: the teacher's items, their results and the last plans (read-only).
  if (m === "GET" && path === "/teaching") return json(await store.teachingView());
  if (m === "GET" && path === "/lessons") return json(await store.lessonsView());
  if (m === "GET" && path === "/topics") return json(await store.topicSummary(undefined, true));
  if (m === "GET" && path === "/progress") return json(await store.progressView(str(q.get("tz")) ?? undefined));
  if (m === "GET" && path === "/browse") return json(await store.browseNotes(browseOptions(q)));
  if (m === "GET" && path === "/notes") {
    const type = str(q.get("type"));
    return json(
      await store.searchNotes({
        query: str(q.get("query")),
        deck: str(q.get("deck")),
        tag: str(q.get("tag")),
        type: type === "word" || type === "basic" ? type : undefined,
        limit: num(q.get("limit")),
        offset: num(q.get("offset")),
      }),
    );
  }
  return null;
}

/** One of `allowed`, else undefined (unknown values are ignored like a missing parameter). */
const oneOf = <T extends string>(v: string | null, allowed: readonly T[]) =>
  allowed.includes(v as T) ? (v as T) : undefined;

/**
 * Query of GET /browse (the cards browser): query, deck, type, tag (repeatable), tag_mode
 * (any|all), untagged, state, due, weak (days), links (ja: any|missing), sort, limit, offset, tz.
 */
function browseOptions(q: URLSearchParams): BrowseOptions {
  const type = q.get("type");
  const tags = q
    .getAll("tag")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tags.length > 50) throw new UserError("At most 50 tags");
  return {
    query: str(q.get("query")),
    deck: str(q.get("deck")),
    type: type === "word" || type === "basic" ? type : undefined,
    tags,
    tag_mode: q.get("tag_mode") === "all" ? "all" : "any",
    untagged: bool(q.get("untagged")),
    state: oneOf(q.get("state"), BROWSE_STATES),
    due: oneOf(q.get("due"), BROWSE_DUE),
    weak_below_days: num(q.get("weak")),
    links: oneOf(q.get("links"), BROWSE_LINKS),
    sort: oneOf(q.get("sort"), BROWSE_SORTS),
    limit: num(q.get("limit")),
    offset: num(q.get("offset")),
    tz: str(q.get("tz")),
  };
}

const pickFields = (b: Record<string, unknown>, allowed: readonly string[]) =>
  Object.fromEntries(Object.entries(b).filter(([k]) => allowed.includes(k)));

async function handleWord(api: Api, lang: WordLangCode, store: WordStore): Promise<Response> {
  const { path, q, m, request } = api;
  const done = await shared(api, store, lang);
  if (done) return done;
  const noteMatch = /^\/notes\/([^/]+)(\/directions)?$/.exec(path);
  if (noteMatch) {
    const id = decodeURIComponent(noteMatch[1]!);
    if (noteMatch[2]) {
      if (m !== "POST") return err("Method not allowed", 405);
      const b = await body<{ enable?: string[]; disable?: string[] }>(request);
      return json(await store.setDirections(id, b.enable ?? [], b.disable ?? []));
    }
    if (m === "GET") return json(await store.noteHistory(id));
    if (m === "PATCH") {
      const b = await body<Record<string, unknown>>(request);
      const update = pickFields(b, [...COMMON_EDIT_FIELDS, ...CONNECTORS[lang].editFields]);
      // The web form edits the full tag list, so replace rather than merge.
      return json(await store.updateNote(id, { ...update, replace_tags: true }));
    }
    if (m === "DELETE") return json(await store.deleteNotes([id], { confirm: true }));
  }
  if (m === "GET" && path === "/due") {
    // Word languages answer on one keyboard, so "same_script" is the same as "grouped".
    const mode = q.get("ask_mode") === "single" ? "single" : "grouped";
    return json(
      await store.getDue({
        deck: str(q.get("deck")),
        tag: str(q.get("tag")),
        limit: num(q.get("limit")),
        new_limit: num(q.get("new_limit")),
        include_new: bool(q.get("include_new")),
        ask_mode: mode,
        include_not_due: bool(q.get("include_not_due")),
        min_stability: num(q.get("min_stability")),
        sibling_gap_hours: num(q.get("sibling_gap_hours")) ?? APP_SIBLING_GAP_HOURS,
        directions: str(q.get("directions"))?.split(",") as never,
        tz: str(q.get("tz")),
        // Review links: given cards, or a whole deck.
        cards: str(q.get("cards"))?.split(",").slice(0, 100),
        no_budget: bool(q.get("no_budget")),
        // pending (in this deck) and unseen feedback, so the UI needs no extra requests.
        inbox_counts: true,
      }),
    );
  }
  if (m === "POST" && path === "/check") {
    const b = await body<{ answers: { card_id: string; answer: string }[] }>(request);
    return json(await store.checkAnswers([...entries(b.answers, "answers")]));
  }
  return err("Not found", 404);
}

async function handleJa(api: Api): Promise<Response> {
  const { path, q, m, env, user, request } = api;
  const store = new Store(env.DB, user.userId);
  const done = await shared(api, store, "ja");
  if (done) return done;
  const noteMatch = /^\/notes\/([^/]+)(\/directions)?$/.exec(path);
  if (noteMatch) {
    const id = decodeURIComponent(noteMatch[1]!);
    if (noteMatch[2]) {
      if (m !== "POST") return err("Method not allowed", 405);
      const b = await body<{ enable?: Direction[]; disable?: Direction[] }>(request);
      return json(await store.setDirections(id, b.enable ?? [], b.disable ?? []));
    }
    if (m === "GET") return json(await store.noteDetail(id));
    if (m === "PATCH") {
      const b = await body<Record<string, unknown>>(request);
      const update = pickFields(b, [...COMMON_EDIT_FIELDS, ...CONNECTORS.ja.editFields]);
      // The web form edits the full tag list, so replace rather than merge.
      return json(await store.updateNote(id, { ...update, replace_tags: true }));
    }
    if (m === "DELETE") return json(await store.deleteNote(id));
  }
  if (m === "GET" && path === "/due") {
    return json(
      await store.getDue({
        deck: str(q.get("deck")),
        tag: str(q.get("tag")),
        limit: num(q.get("limit")),
        new_limit: num(q.get("new_limit")),
        include_new: bool(q.get("include_new")),
        ask_mode: ["grouped", "same_script", "single"].includes(q.get("ask_mode") ?? "")
          ? q.get("ask_mode")
          : undefined,
        // Practice ahead of schedule (cards not due yet).
        include_not_due: bool(q.get("include_not_due")),
        min_stability: num(q.get("min_stability")),
        sibling_gap_hours: num(q.get("sibling_gap_hours")) ?? APP_SIBLING_GAP_HOURS,
        directions: str(q.get("directions"))?.split(","),
        tz: str(q.get("tz")),
        // Review links: given cards, or a whole deck.
        cards: str(q.get("cards"))?.split(",").slice(0, 100),
        no_budget: bool(q.get("no_budget")),
        // pending (in this deck) and unseen feedback, so the UI needs no extra requests.
        inbox_counts: true,
      } as Parameters<Store["getDue"]>[0]),
    );
  }
  if (m === "POST" && path === "/check") {
    const b = await body<{ answers: AnswerToCheck[] }>(request);
    return json(await checkAnswers(env, user.userId, [...entries(b.answers, "answers")]));
  }
  return err("Not found", 404);
}
