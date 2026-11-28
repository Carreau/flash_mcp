import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";

const HOUR = 3_600_000;
let now = Date.parse("2026-11-21T09:00:00Z");
const clock = () => now;

let de: StoreDe;
let ja: Store;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-21T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  de = new StoreDe(env.DB, userId, clock);
  ja = new Store(env.DB, userId, clock);
});

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

describe("German decks and words", () => {
  it("creates a deck with German default directions, recognition-only allowed", async () => {
    const d = await de.createDeck("German", "lesson words");
    expect(d).toMatchObject({ name: "German", default_directions: ["de>meaning", "meaning>de"], notes: 0 });
    const r = await de.createDeck("Lesen", null, ["de>meaning"]);
    expect(r!.default_directions).toEqual(["de>meaning"]);
    await expect(de.createDeck("Bad", null, ["kanji>kana"])).rejects.toThrow(/Not German word directions/);
    const [w] = await de.addWords("Lesen", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    expect(w!.cards).toEqual(["de>meaning"]);
    expect(await count(`SELECT COUNT(*) AS n FROM decks WHERE user_id = ?`, userId)).toBe(0);
  });

  it("splits a raw teacher entry into lemma, article and plural", async () => {
    const [k] = await de.addWords("German", [{ lemma: "der Kuchen, die Kuchen", meaning: "cake" }]);
    expect(k).toMatchObject({
      status: "created",
      lemma: "Kuchen",
      article: "der",
      cards: ["de>meaning", "meaning>de"],
    });
    const note = await de.getNote(k!.note_id!);
    expect(note).toMatchObject({ lemma: "Kuchen", article: "der", plural: "die Kuchen", pos: "noun", meaning: "cake" });
    // Same word again (also without article): exists.
    const again = await de.addWords("German", [
      { lemma: "Kuchen", meaning: "cake" },
      { entry: "der Kuchen, -", meaning: "cake" },
    ]);
    expect(again.map((a) => a.status)).toEqual(["exists", "exists"]);
    // Explicit fields + separable verb.
    const [v] = await de.addWords("German", [
      { lemma: "auf|stehen", meaning: "to get up", verb_forms: "steht auf, ist aufgestanden" },
    ]);
    expect(await de.getNote(v!.note_id!)).toMatchObject({ lemma: "aufstehen", separable: "auf|stehen", pos: "verb" });
  });

  it("der See and die See coexist; same lemma in ja and de doesn't collide", async () => {
    const out = await de.addWords("German", [
      { lemma: "See", article: "der", meaning: "lake" },
      { lemma: "See", article: "die", meaning: "sea" },
    ]);
    expect(out.map((o) => o.status)).toEqual(["created", "created"]);
    await ja.addWords("German", [{ kana: "see", meaning: "lake (romaji test)" }]);
    expect(await count(`SELECT COUNT(*) AS n FROM notes WHERE user_id = ?`, userId)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM de_notes WHERE user_id = ?`, userId)).toBe(2);
    expect((await ja.listDecks()).map((d) => (d as unknown as { notes: number }).notes)).toEqual([1]);
    expect((await de.listDecks()).map((d) => (d as unknown as { notes: number }).notes)).toEqual([2]);
    // Without article: ambiguous between the two.
    const l = await de.lookup({ words: [{ lemma: "See" }, { lemma: "die See" }, { lemma: "See", meaning: "lake" }] });
    expect(l.words.map((w) => [w.status, (w as { article?: string }).article ?? null])).toEqual([
      ["ambiguous", null],
      ["found", "die"],
      ["found", "der"],
    ]);
  });

  it("lookup: folded match, then Kölner Phonetik marked fuzzy", async () => {
    await de.addWords("German", [
      { entry: "der Schlüssel, die Schlüssel", meaning: "key" },
      { lemma: "glücklich", meaning: "happy", trap: "happy, not lucky" },
    ]);
    const l = await de.lookup({
      words: [{ lemma: "schluessel" }, { lemma: "Schlüsel" }, { lemma: "Tisch" }, { lemma: "glücklich" }],
    });
    expect(l.words[0]).toMatchObject({ found: true, lemma: "Schlüssel", article: "der" });
    expect(l.words[0]).not.toHaveProperty("fuzzy");
    expect(l.words[1]).toMatchObject({ found: true, fuzzy: true, lemma: "Schlüssel" });
    expect(l.words[2]).toMatchObject({ found: false, status: "not_found" });
    expect(l.words[3]).toMatchObject({ found: true, trap: "happy, not lucky" });
  });

  it("bulk_import: rows and CSV with an entry column, schedule only on de>meaning", async () => {
    const r = await de.bulkImport({
      deck: "German",
      rows: [
        {
          entry: "der Tisch, -e",
          meaning: "table",
          schedule: { due: "2026-11-25T09:00:00Z", stability: 10, last_review: "2026-11-15T09:00:00Z" },
        },
        { lemma: "immer", meaning: "always", trap: "always, not 'only'" },
        { front: "Ich bin zu Hause.", back: "I am at home.", accept: ["I'm at home."] },
        { lemma: "", meaning: "x" },
      ],
    });
    expect(r).toMatchObject({ rows: 4, created: 3, errors: [{ row: 4 }] });
    const [tisch] = await de.searchNotes({ query: "Tisch" });
    expect(tisch).toMatchObject({ plural: "die Tische", article: "der" });
    const states = Object.fromEntries(tisch!.cards.map((c) => [c.direction, c.state]));
    expect(states).toEqual({ "de>meaning": "review", "meaning>de": "new" });
    const csv = 'deck,entry,meaning,tags\nGerman,"das Fenster, -",window,house;a1\n';
    const c = await de.bulkImport({ csv });
    expect(c.created).toBe(1);
    const [fenster] = await de.searchNotes({ query: "fenster" });
    expect(fenster).toMatchObject({ lemma: "Fenster", article: "das", plural: "die Fenster", tags: ["a1", "house"] });
  });
});

describe("German review", () => {
  it("get_due: German faces, parts on meaning>de nouns, no Japanese wording", async () => {
    await de.addWords("German", [{ entry: "der Schlüssel, die Schlüssel", meaning: "key", trap: "der, not die" }]);
    await de.addBasic("German", [{ front: "Wo ist der Bahnhof?", back: "Where is the station?" }]);
    const due = await de.getDue({ deck: "German" });
    const json = JSON.stringify(due);
    for (const bad of ["kana", "romaji", "IME", "furigana", "kanji"]) expect(json).not.toContain(bad);
    const item = due.items.find((i) => i.type === "word")!;
    expect(item.faces).toEqual({ de: "der Schlüssel", meaning: "key" });
    expect(item.after_answer).toMatchObject({ full: "der Schlüssel, die Schlüssel", trap: "der, not die" });
    const prompts = item.prompts as { show: string; ask: { face: string; accept: string[]; parts?: unknown }[] }[];
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ show: "de", ask: [{ face: "meaning", accept: ["key"] }] });
    // Production prompt: parts article / word / plural.
    const all = await de.getDue({ deck: "German", all_prompts: true });
    const prod = (all.items[0]!.prompts as typeof prompts).find((p) => p.show === "meaning")!;
    expect(prod.ask[0]).toMatchObject({
      face: "de",
      accept: ["Schlüssel", "der Schlüssel"],
      parts: [
        { name: "article", accept: ["der"] },
        { name: "word", accept: ["Schlüssel"] },
        { name: "plural", accept: ["die Schlüssel", "Schlüssel"] },
      ],
    });
  });

  it("session_end by content saves parts, creates unknown words, flags fuzzy matches", async () => {
    await de.addWords("German", [{ entry: "der Schlüssel, die Schlüssel", meaning: "key" }]);
    const s = await de.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const out = await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "Schlüssel", direction: "meaning>de", rating: "hard", parts: { article: false } },
        { lemma: "bekommen", meaning: "to get", direction: "de>meaning", rating: "again", trap: "get, not become" },
        { lemma: "Schlüsel", direction: "de>meaning", rating: "good" },
        { lemma: "Gurke", direction: "de>meaning", rating: "good" },
      ],
    });
    expect(out.summary).toMatchObject({ reviews_applied: 3, notes_created: 1, problems: 1, fuzzy_matches: 1 });
    expect(out.reviews[0]).toMatchObject({
      lemma: "Schlüssel",
      direction: "meaning>de",
      rating: "hard",
      parts: { article: false },
    });
    expect(out.reviews[1]).toMatchObject({ lemma: "bekommen", note_created: true, rating: "again" });
    expect(out.reviews[2]).toMatchObject({ fuzzy: true, matched_lemma: "Schlüssel" });
    expect(out.problems).toEqual([expect.objectContaining({ index: 3, status: "unmatched" })]);
    const parts = await env.DB.prepare(
      `SELECT r.parts, r.source FROM de_review_log r JOIN de_cards c ON c.id = r.card_id WHERE c.direction = 'meaning>de' AND r.user_id = ?`,
    )
      .bind(userId)
      .first<{ parts: string; source: string }>();
    expect(JSON.parse(parts!.parts)).toEqual({ article: false });
    expect(parts!.source).toBe("lesson");
    const hist = await de.noteHistory(out.reviews[0]!.note_id);
    expect(hist.history.find((h) => h.direction === "meaning>de")).toMatchObject({
      rating: "hard",
      parts: { article: false },
    });
    // struggled_since and hardest notes still work on German decks.
    const next = await de.sessionStart({ include_due: false, since: "2026-11-21T00:00:00Z" });
    const deck = next.decks.find((d) => d.deck === "German")!;
    expect(deck.struggled_since.map((x) => x.lemma)).toEqual(expect.arrayContaining(["Schlüssel", "bekommen"]));
    expect(deck.hardest_notes.length).toBeGreaterThan(0);
  });

  it("Japanese and German sessions don't see each other", async () => {
    const sj = await ja.sessionStart({ include_due: false });
    const sd = await de.sessionStart({ include_due: false });
    const jaOpen = (await ja.sessionStart({ include_due: false })).open_sessions.map((o) => o.session_id);
    const deOpen = (await de.sessionStart({ include_due: false })).open_sessions.map((o) => o.session_id);
    expect(jaOpen).toContain(sj.session_id);
    expect(jaOpen).not.toContain(sd.session_id);
    expect(deOpen).toContain(sd.session_id);
    expect(deOpen).not.toContain(sj.session_id);
    // A German session can't be ended through the Japanese store.
    await expect(ja.sessionEnd(sd.session_id, {})).rejects.toThrow(/No study session/);
    now += HOUR;
    await de.sessionEnd(sd.session_id, { lesson_note: "Articles of -ung nouns." });
    // Lesson notes are per language too.
    expect((await de.sessionStart({ include_due: false })).recent_lessons[0]).toMatchObject({
      lesson_note: "Articles of -ung nouns.",
    });
    expect((await ja.sessionStart({ include_due: false })).recent_lessons.map((l) => l.lesson_note)).not.toContain(
      "Articles of -ung nouns.",
    );
    // `since` is per language: Japanese still defaults to 7 days.
    expect((await ja.sessionStart({ include_due: false })).since_source).toBe("default_7_days");
    expect((await de.sessionStart({ include_due: false })).since_source).toBe("last_session_start");
  });

  it("rate accepts parts; update_note re-keys the word", async () => {
    const [k] = await de.addWords("German", [{ lemma: "Kuchen", article: "der", meaning: "cake" }]);
    const note = await de.getNote(k!.note_id!);
    const prod = note.cards.find((c) => c.direction === "meaning>de")!;
    const [r] = await de.rate([{ card_id: prod.card_id, rating: "hard", parts: { plural: false } }]);
    expect(r).toMatchObject({ rating: "hard", parts: { plural: false } });
    const [u] = await de.updateNotes([{ note_id: k!.note_id!, article: "das", plural: "Kuchen" }]);
    expect(u).toMatchObject({ article: "das", plural: "die Kuchen" });
    expect((await de.lookup({ words: [{ lemma: "das Kuchen" }] })).words[0]).toMatchObject({ found: true });
    expect((await de.addWords("German", [{ lemma: "Kuchen", article: "der", meaning: "cake" }]))[0]!.status).toBe(
      "created",
    );
  });
});

describe("German connector instructions", async () => {
  const { INSTRUCTIONS_DE } = await import("../src/mcp-de");
  it("are German-only and compact", () => {
    for (const bad of [/kana/i, /kanji/i, /romaji/i, /furigana/i, /\bIME\b/, /Japanese/])
      expect(INSTRUCTIONS_DE).not.toMatch(bad);
    expect(INSTRUCTIONS_DE).toMatch(/article/);
    expect(INSTRUCTIONS_DE.length).toBeLessThan(3300);
  });
});

describe("lesson brief", () => {
  it("session_start lists recurring part mistakes with the notes behind them", async () => {
    const [k] = await de.addWords("German", [{ lemma: "Zeitung", article: "die", meaning: "newspaper" }]);
    const card = (await de.getNote(k!.note_id!)).cards.find((c) => c.direction === "meaning>de")!;
    await de.rate([{ card_id: card.card_id, rating: "hard", parts: { article: false, word: true } }]);
    now += HOUR;
    await de.rate([{ card_id: card.card_id, rating: "hard", parts: { article: false, word: true } }]);
    const s = await de.sessionStart({ include_due: false });
    expect(s.patterns.by_direction[0]).toMatchObject({ direction: "meaning>de", reviews: 2, hard: 2, fail_share: 1 });
    expect(s.patterns.parts?.[0]).toMatchObject({ part: "article", graded: 2, wrong: 2 });
    expect(s.patterns.parts?.[0]?.notes[0]).toMatchObject({ lemma: "Zeitung", article: "die", wrong: 2 });
  });
});

describe("German identity (teacher feedback 2026-11-22)", () => {
  it("a lowercase lemma never matches a noun; pos keeps homographs apart", async () => {
    await de.addWords("Lessons", [{ lemma: "Morgen", article: "der", meaning: "morning" }]);
    const res = (await de.bulkImport({
      deck: "Lessons",
      rows: [{ lemma: "morgen", pos: "adv", meaning: "tomorrow" }],
    })) as any;
    expect(res).toMatchObject({ created: 1, existing: 0 });
    expect(res.parse_warnings[0].warnings.join(" ")).toMatch(/der Morgen \(morning\).*capitalization/);

    await de.addWords("Lessons", [{ lemma: "sein", pos: "verb", meaning: "to be" }]);
    const [poss] = await de.addWords("Lessons", [{ lemma: "sein", pos: "possessive", meaning: "his" }]);
    expect(poss).toMatchObject({ status: "created" });
    // Same pos again: exists, and says what it matched and why.
    const [again] = (await de.addWords("Lessons", [{ lemma: "sein", pos: "possessive", meaning: "his" }])) as any[];
    expect(again).toMatchObject({ status: "exists", matched: { lemma: "sein", pos: "possessive", meaning: "his" } });
    expect(again.reason).toBeTruthy();
    // No pos with two candidates: ambiguous, both listed.
    const [amb] = (await de.addWords("Lessons", [{ lemma: "sein", meaning: "x" }])) as any[];
    expect(amb.status).toBe("ambiguous");
    expect(amb.candidates.map((c: any) => c.pos).sort()).toEqual(["possessive", "verb"]);
    // The noun shortcut still works: "Schlüssel" without article updates der Schlüssel.
    await de.addWords("Lessons", [{ lemma: "Schlüssel", article: "der", meaning: "key" }]);
    const [k] = (await de.addWords("Lessons", [{ lemma: "Schlüssel", meaning: "key" }])) as any[];
    expect(k).toMatchObject({
      status: "exists",
      matched: { article: "der" },
      reason: "no article given, matched by lemma",
    });
  });

  it("session_end reviews: homographs need pos; case mismatch is a problem, not a new word", async () => {
    await de.addWords("Lessons", [
      { lemma: "zu", pos: "prep", meaning: "to" },
      { lemma: "zu", pos: "adv", meaning: "too" },
      { lemma: "Morgen", article: "der", meaning: "morning" },
    ]);
    const s = await de.sessionStart({ include_due: false });
    const out = (await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "zu", direction: "de>meaning", rating: "good" },
        { lemma: "zu", pos: "adverb", direction: "de>meaning", rating: "good" },
        { lemma: "morgen", direction: "de>meaning", rating: "good", meaning: "tomorrow" },
      ],
    })) as any;
    const byIndex = Object.fromEntries(out.problems.map((p: any) => [p.index, p]));
    expect(byIndex[0]).toMatchObject({ status: "ambiguous" });
    expect(byIndex[0].candidates).toHaveLength(2);
    expect(byIndex[1]).toBeUndefined();
    expect(byIndex[2]).toMatchObject({ status: "case_mismatch" });
  });

  it("plural-only nouns: die Ferien (pl.), no plural part", async () => {
    const res = (await de.bulkImport({
      deck: "Lessons",
      csv: "lemma,plural_only,meaning\nFerien,true,holidays",
    })) as any;
    expect(res.created).toBe(1);
    const [f] = await de.searchNotes({ query: "Ferien" });
    const note = await de.getNote(f!.note_id);
    expect(note).toMatchObject({ article: "die", plural: "(pl.)", pos: "noun" });
    const due = await de.getDue({ deck: "Lessons", all_prompts: true, include_new: true });
    const item = due.items.find((i: any) => i.note_id === f!.note_id) as any;
    expect(item.faces.de).toBe("die Ferien (pl.)");
    const prod = item.prompts.flatMap((p: any) => p.ask).find((a: any) => a.face === "de");
    expect(prod.parts.map((p: any) => p.name)).toEqual(["article", "word"]);
  });

  it("decks report the default directions that apply", async () => {
    const d = (await de.createDeck("Fresh")) as any;
    expect(d).toMatchObject({
      default_directions: ["de>meaning", "meaning>de"],
      default_directions_source: "language default",
    });
  });
});

describe("German lookup and updates (follow-up 2026-11-22)", () => {
  it("lookup prefers the lemma as written; pos narrows; candidates carry pos", async () => {
    await de.addWords("Lessons", [
      { lemma: "Morgen", article: "der", meaning: "morning" },
      { lemma: "morgen", pos: "adv", meaning: "tomorrow" },
      { lemma: "sein", pos: "verb", meaning: "to be" },
      { lemma: "sein", pos: "possessive", meaning: "his" },
    ]);
    const r = (await de.lookup({
      verbose: true,
      words: [
        { lemma: "morgen" },
        { lemma: "Morgen" },
        { lemma: "MORGEN" },
        { lemma: "sein", pos: "verb" },
        { lemma: "sein" },
      ],
    })) as any;
    const [low, cap, upper, seinVerb, sein] = r.words;
    expect(low).toMatchObject({ found: true });
    expect(JSON.stringify(low)).toContain("tomorrow");
    expect(cap).toMatchObject({ found: true });
    expect(JSON.stringify(cap)).toContain("morning");
    expect(upper.status).toBe("ambiguous");
    expect(seinVerb).toMatchObject({ found: true });
    expect(JSON.stringify(seinVerb)).toContain("to be");
    expect(sein.status).toBe("ambiguous");
    expect(sein.candidates.map((c: any) => c.pos).sort()).toEqual(["possessive", "verb"]);
  });

  it("session_end: morgen and Morgen resolve to their own notes", async () => {
    await de.addWords("Lessons", [
      { lemma: "Morgen", article: "der", meaning: "morning" },
      { lemma: "morgen", pos: "adv", meaning: "tomorrow" },
    ]);
    const s = await de.sessionStart({ include_due: false });
    const out = (await de.sessionEnd(s.session_id, {
      reviews: [
        { lemma: "morgen", direction: "de>meaning", rating: "good" },
        { lemma: "Morgen", direction: "de>meaning", rating: "good" },
      ],
    })) as any;
    expect(out.problems).toEqual([]);
  });

  it("on_conflict update returns the note after the change, and before", async () => {
    await de.addWords("Lessons", [{ lemma: "Ferien", article: "die", plural: "die Ferien", meaning: "holidays" }]);
    const [u] = (await de.addWords(
      "Lessons",
      [{ lemma: "Ferien", article: "die", plural_only: true, meaning: "holidays" }],
      {
        on_conflict: "update",
      },
    )) as any[];
    expect(u).toMatchObject({ status: "updated", matched: { plural: "(pl.)" }, before: { plural: "die Ferien" } });
  });
});
