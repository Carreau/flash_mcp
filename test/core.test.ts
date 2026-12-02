import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StoreCore, UserError } from "../src/db/core";
import type { LanguageSchema } from "../src/db/schema";
import type { BaseNoteInsert } from "../src/db/writes";

// The language-neutral core runs against another language's tables (here a
// throwaway "xx" language with faces word/meaning and its own study sessions
// table with a language column), without touching the Japanese tables.

const HOUR = 3_600_000;
let now = Date.parse("2026-11-20T09:00:00Z");
const clock = () => now;

const XX: LanguageSchema = {
  language: "xx",
  tables: {
    decks: "xx_decks",
    notes: "xx_notes",
    noteTags: "xx_note_tags",
    cards: "xx_cards",
    reviewLog: "xx_review_log",
    pendingAnswers: "xx_pending_answers",
    studySessions: "xx_study_sessions",
  },
  notes: {
    faceColumns: ["word", "meaning", "front", "back"],
    summaryColumns: ["word", "meaning", "front"],
    summaryFaces: (n) => (n.type === "word" ? { word: n.word, meaning: n.meaning } : { front: n.front }),
  },
  sessionLanguage: "xx",
};

interface XxNote extends BaseNoteInsert {
  word: string | null;
  meaning: string | null;
  front: string | null;
  back: string | null;
}

/** A minimal language store: the core plus a way to add a word. */
class XxStore extends StoreCore<"word>meaning" | "meaning>word", XxNote> {
  constructor(db: D1Database, userId: string) {
    super(db, userId, clock, "Europe/Paris", XX);
  }
  async addWord(deck: string, word: string, meaning: string) {
    const w = this.writes();
    const d = this.deckResolver(w, await this.loadDecks())(deck);
    const id = this.id();
    w.notes.push({
      id,
      deck_id: d.id,
      type: "word",
      word,
      meaning,
      front: null,
      back: null,
      enabled_directions: '["word>meaning","meaning>word"]',
      notes: null,
      extra: null,
      external_id: null,
      trap: "a trap",
    });
    const cards = { "word>meaning": this.id(), "meaning>word": this.id() };
    for (const [dir, cid] of Object.entries(cards)) w.cards.push([cid, id, dir]);
    await this.commit(w);
    return { id, cards };
  }
  due(opts: { deck?: string } = {}) {
    return this.dueRows<{ word: string | null; meaning: string | null }>(opts, clock()).then((d) => ({
      ...d,
      counts: this.dueCounts(d, clock()),
    }));
  }
  start() {
    return this.openSession({ tz: "Europe/Paris", decks: null, kind: "text" }, clock());
  }
  async end(sessionId: string, cardId: string) {
    const b = await this.beginSessionEnd(sessionId, { cardId }, false);
    if (b.duplicate) return b.duplicate;
    const w = this.writes();
    const card = (await this.cardsByIds([cardId]))[0]!;
    await this.planRatings(w, [
      { card, rating: 1, at: clock(), timeGiven: false, defaultSource: "chat", answer: "x", session_id: sessionId },
    ]);
    this.closeSession(w, b.session, { reviews: 1 }, b.requestHash, clock());
    await this.commit(w);
    return { ok: true };
  }
  overview(since: number) {
    return this.listDecks().then((decks) => this.deckOverview(decks, since, clock(), ["word>meaning"]));
  }
}

beforeAll(async () => {
  await env.DB.batch(
    [
      `CREATE TABLE IF NOT EXISTS xx_decks (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT, default_directions TEXT, basic_directions TEXT, new_order TEXT, created_at INTEGER NOT NULL, UNIQUE (user_id, name))`,
      `CREATE TABLE IF NOT EXISTS xx_notes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, deck_id TEXT NOT NULL REFERENCES xx_decks(id) ON DELETE CASCADE, type TEXT NOT NULL,
         word TEXT, meaning TEXT, front TEXT, back TEXT, enabled_directions TEXT NOT NULL, notes TEXT, extra TEXT, external_id TEXT, trap TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS xx_note_tags (note_id TEXT NOT NULL REFERENCES xx_notes(id) ON DELETE CASCADE, tag TEXT NOT NULL, PRIMARY KEY (note_id, tag))`,
      `CREATE TABLE IF NOT EXISTS xx_cards (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, note_id TEXT NOT NULL REFERENCES xx_notes(id) ON DELETE CASCADE, direction TEXT NOT NULL,
         suspended INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, stability REAL NOT NULL DEFAULT 0, difficulty REAL NOT NULL DEFAULT 0, elapsed_days INTEGER NOT NULL DEFAULT 0,
         scheduled_days INTEGER NOT NULL DEFAULT 0, learning_steps INTEGER NOT NULL DEFAULT 0, reps INTEGER NOT NULL DEFAULT 0, lapses INTEGER NOT NULL DEFAULT 0,
         state INTEGER NOT NULL DEFAULT 0, last_review INTEGER, initial_state TEXT, created_at INTEGER NOT NULL, UNIQUE (note_id, direction))`,
      `CREATE TABLE IF NOT EXISTS xx_review_log (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES xx_cards(id) ON DELETE CASCADE, rating INTEGER NOT NULL,
         reviewed_at INTEGER NOT NULL, source TEXT NOT NULL, answer TEXT, session_id TEXT, verified INTEGER NOT NULL DEFAULT 1, affects_schedule INTEGER NOT NULL DEFAULT 1,
         feedback TEXT, feedback_seen_at INTEGER, created_at INTEGER NOT NULL, superseded_by TEXT)`,
      `CREATE TABLE IF NOT EXISTS xx_pending_answers (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, card_id TEXT NOT NULL REFERENCES xx_cards(id) ON DELETE CASCADE, answer TEXT,
         answered_at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'ui', created_at INTEGER NOT NULL, graded_at INTEGER, review_id TEXT)`,
      `CREATE TABLE IF NOT EXISTS xx_study_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT, decks TEXT, since INTEGER NOT NULL, started_at INTEGER NOT NULL,
         ended_at INTEGER, summary TEXT, closed_by TEXT, end_request_hash TEXT, language TEXT NOT NULL, lesson_note TEXT, next_steps TEXT, appended_at INTEGER)`,
    ].map((s) => env.DB.prepare(s)),
  );
});

let store: XxStore;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-20T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  store = new XxStore(env.DB, userId);
});

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

describe("store core on another language's tables", () => {
  it("writes, rates, holds back siblings, grades later and reports stats only in its own tables", async () => {
    const { id, cards } = await store.addWord("Deutsch", "Hund", "dog");
    expect(await count(`SELECT COUNT(*) AS n FROM xx_cards WHERE note_id = ?`, id)).toBe(2);
    expect(await count(`SELECT COUNT(*) AS n FROM notes WHERE user_id = ?`, userId)).toBe(0);
    expect(await store.listDecks()).toMatchObject([
      { name: "Deutsch", notes: 1, cards: 2, new_cards: 2, due_reviews: 0 },
    ]);

    const [r] = await store.rate([{ card_id: cards["word>meaning"], rating: "good" }]);
    expect(r).toMatchObject({ direction: "word>meaning", state: "learning" });
    now += HOUR;
    const due = await store.due({ deck: "Deutsch" });
    // The sibling (meaning>word, new) is held back after word>meaning was just reviewed.
    expect(due.results.map((x) => [x.direction, x.word])).toEqual([["word>meaning", "Hund"]]);
    expect(due.counts.held_back).toMatchObject({ new_cards: 1, due_review_cards: 0 });

    await store.gradeLater([{ card_id: cards["word>meaning"], answer: "dgo" }]);
    expect((await store.due()).results).toHaveLength(0);
    const [g] = await store.rate([{ card_id: cards["word>meaning"], rating: "hard" }]);
    expect(g!.graded_pending_answer).toMatchObject({ answer: "dgo" });
    expect(await count(`SELECT COUNT(*) AS n FROM xx_review_log WHERE user_id = ?`, userId)).toBe(2);
    expect(await count(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = ?`, userId)).toBe(0);

    const stats = await store.stats({});
    expect(stats.by_direction.map((d) => d.direction)).toEqual(["meaning>word", "word>meaning"]);
    expect(stats.hardest_notes).toEqual([expect.objectContaining({ word: "Hund", meaning: "dog", front: null })]);
  });

  it("sessions: language column, idempotent end, already-ended guard", async () => {
    const { cards } = await store.addWord("Deutsch", "Katze", "cat");
    const s = await store.start();
    expect(s.sinceSource).toBe("default_7_days");
    expect(
      await count(`SELECT COUNT(*) AS n FROM xx_study_sessions WHERE id = ? AND language = 'xx'`, s.sessionId),
    ).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM study_sessions WHERE user_id = ?`, userId)).toBe(0);
    now += HOUR;
    expect(await store.end(s.sessionId, cards["word>meaning"])).toEqual({ ok: true });
    expect(await store.end(s.sessionId, cards["word>meaning"])).toMatchObject({
      duplicate_request: true,
      ended_by: "session_end",
    });
    await expect(store.end(s.sessionId, cards["meaning>word"])).rejects.toThrow(UserError);
    const next = await store.start();
    expect(next.sinceSource).toBe("last_session_start");
    const [deck] = await store.overview(next.since - HOUR);
    expect(deck!.struggled_since).toEqual([
      expect.objectContaining({ word: "Katze", meaning: "cat", direction: "word>meaning", again: 1 }),
    ]);
    expect(deck!.default_directions).toEqual(["word>meaning"]);
  });
});
