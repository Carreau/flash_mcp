import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { StoreEn, phoneticEn } from "../src/db/store-en";

const HOUR = 3_600_000;
let now = Date.parse("2026-11-21T09:00:00Z");
const clock = () => now;

let en: StoreEn;
let de: StoreDe;
let ja: Store;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-21T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  en = new StoreEn(env.DB, userId, clock);
  de = new StoreDe(env.DB, userId, clock);
  ja = new Store(env.DB, userId, clock);
});

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;

describe("English phonetic key", () => {
  it("groups common misspellings and sound-alikes", () => {
    const same = [
      ["phone", "fone"],
      ["knight", "nite"],
      ["receive", "recieve"],
      ["colour", "color"],
      ["through", "thru"],
      ["separate", "seperate"],
      ["write", "rite"],
      ["accommodate", "acommodate"],
    ];
    for (const [a, b] of same) expect(phoneticEn(a!), `${a} / ${b}`).toBe(phoneticEn(b!));
    expect(phoneticEn("cat")).not.toBe(phoneticEn("dog"));
    expect(phoneticEn("ship")).not.toBe(phoneticEn("sip"));
    expect(phoneticEn("")).toBe("");
  });
});

describe("English decks and words", () => {
  it("creates a deck with English default directions", async () => {
    const d = await en.createDeck("English", "lesson words");
    expect(d).toMatchObject({ name: "English", default_directions: ["en>meaning", "meaning>en"], notes: 0 });
    const r = await en.createDeck("Reading", null, ["en>meaning"]);
    expect(r!.default_directions).toEqual(["en>meaning"]);
    await expect(en.createDeck("Bad", null, ["de>meaning"])).rejects.toThrow(/Not English word directions/);
    const [w] = await en.addWords("Reading", [{ word: "dog", meaning: "chien" }]);
    expect(w!.cards).toEqual(["en>meaning"]);
  });

  it('parses "go, went, gone" into verb_forms', async () => {
    const [g] = await en.addWords("English", [{ word: "go, went, gone", meaning: "aller" }]);
    expect(g).toMatchObject({ status: "created", word: "go", cards: ["en>meaning", "meaning>en"] });
    expect(await en.getNote(g!.note_id!)).toMatchObject({
      word: "go",
      verb_forms: "went, gone",
      pos: "verb",
      meaning: "aller",
    });
    // Same word again, plain: exists.
    expect((await en.addWords("English", [{ word: "go", meaning: "aller" }]))[0]!.status).toBe("exists");
  });

  it("colour/color: either spelling finds the word", async () => {
    await en.addWords("English", [
      { word: "colour (US color)", meaning: "couleur" },
      { word: "organise", meaning: "organiser" },
    ]);
    const l = await en.lookup({
      words: [{ word: "color" }, { word: "Colour" }, { word: "organize" }, { word: "table" }],
    });
    expect(l.words[0]).toMatchObject({ found: true, word: "colour" });
    expect(l.words[0]).not.toHaveProperty("fuzzy");
    expect(l.words[1]).toMatchObject({ found: true, word: "colour" });
    expect(l.words[2]).toMatchObject({ found: true, word: "organise" });
    expect(l.words[3]).toMatchObject({ found: false, status: "not_found" });
    // A typo is found by sound, flagged fuzzy.
    await en.addWords("English", [{ word: "receive", meaning: "recevoir" }]);
    expect((await en.lookup({ words: [{ word: "recieve" }] })).words[0]).toMatchObject({
      found: true,
      fuzzy: true,
      word: "receive",
    });
  });

  it("record (n.) and record (v.) coexist", async () => {
    const out = await en.addWords("English", [
      { word: "record (n.)", meaning: "disque, enregistrement" },
      { word: "record", pos: "verb", meaning: "enregistrer" },
    ]);
    expect(out.map((o) => [o.status, o.pos])).toEqual([
      ["created", "noun"],
      ["created", "verb"],
    ]);
    const l = await en.lookup({
      words: [
        { word: "record" },
        { word: "record (v.)" },
        { word: "record", pos: "n" },
        { word: "record", meaning: "enregistrer" },
      ],
    });
    expect(l.words.map((w) => [w.status, (w as { pos?: string }).pos ?? null])).toEqual([
      ["ambiguous", null],
      ["found", "verb"],
      ["found", "noun"],
      ["found", "verb"],
    ]);
  });

  it("the same word in German and English decks doesn't collide", async () => {
    await en.addWords("Vocabulary", [{ word: "gift", meaning: "cadeau" }]);
    await de.addWords("Vocabulary", [{ lemma: "Gift", article: "das", meaning: "poison" }]);
    expect(await count(`SELECT COUNT(*) AS n FROM en_notes WHERE user_id = ?`, userId)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM de_notes WHERE user_id = ?`, userId)).toBe(1);
    expect((await en.lookup({ verbose: true, words: [{ word: "gift" }] })).words[0]).toMatchObject({
      found: true,
      meaning: "cadeau",
    });
    expect((await de.lookup({ verbose: true, words: [{ lemma: "Gift" }] })).words[0]).toMatchObject({
      found: true,
      meaning: "poison",
    });
  });

  it("bulk_import: rows and CSV, schedule only on en>meaning", async () => {
    const r = await en.bulkImport({
      deck: "English",
      rows: [
        {
          entry: "take, took, taken",
          meaning: "prendre",
          schedule: { due: "2026-11-25T09:00:00Z", stability: 10, last_review: "2026-11-15T09:00:00Z" },
        },
        { word: "still", meaning: "encore, toujours", trap: "still = encore, pas 'tranquille' ici" },
        { front: "I've been waiting for ages.", back: "J'attends depuis des lustres." },
        { word: "", meaning: "x" },
      ],
    });
    expect(r).toMatchObject({ rows: 4, created: 3, errors: [{ row: 4 }] });
    const [take] = await en.searchNotes({ query: "take" });
    expect(take).toMatchObject({ word: "take", verb_forms: "took, taken" });
    expect(Object.fromEntries(take!.cards.map((c) => [c.direction, c.state]))).toEqual({
      "en>meaning": "review",
      "meaning>en": "new",
    });
    const c = await en.bulkImport({
      csv: 'deck,entry,meaning,tags\nEnglish,"give up (phrasal)",abandonner,a2;verbs\n',
    });
    expect(c.created).toBe(1);
    const [gu] = await en.searchNotes({ query: "give up" });
    expect(gu).toMatchObject({ word: "give up", pos: "phrasal verb", tags: ["a2", "verbs"] });
  });
});

describe("English review", () => {
  it("get_due: English faces, French meanings, no Japanese/German wording", async () => {
    await en.addWords("English", [{ word: "go, went, gone", meaning: "aller", ipa: "/ɡəʊ/", trap: "gone, pas goed" }]);
    await en.addBasic("English", [{ front: "Where is the station?", back: "Où est la gare ?" }]);
    const due = await en.getDue({ deck: "English" });
    const json = JSON.stringify(due);
    for (const bad of [/kana/, /romaji/, /\bIME\b/, /furigana/, /kanji/, /lemma/, /\barticle\b/])
      expect(json).not.toMatch(bad);
    const item = due.items.find((i) => i.type === "word")!;
    expect(item.faces).toEqual({ en: "go", meaning: "aller" });
    expect(item.after_answer).toMatchObject({
      full: "go, went, gone",
      ipa: "/ɡəʊ/",
      verb_forms: "went, gone",
      trap: "gone, pas goed",
    });
    const prompts = item.prompts as {
      show: string;
      ask: { face: string; accept: string[]; parts?: { name: string; accept: string[] }[] }[];
    }[];
    expect(prompts[0]).toMatchObject({ show: "en", ask: [{ face: "meaning", accept: ["aller"] }] });
    const all = await en.getDue({ deck: "English", all_prompts: true });
    const prod = (all.items.find((i) => i.type === "word")!.prompts as typeof prompts).find(
      (p) => p.show === "meaning",
    )!;
    expect(prod.ask[0]!.face).toBe("en");
    expect(prod.ask[0]!.accept).toContain("go");
    expect(prod.ask[0]!.parts!.map((p) => p.name)).toEqual(["word", "past", "participle"]);
    expect(prod.ask[0]!.parts![1]!.accept).toContain("went");
    expect(prod.ask[0]!.parts![2]!.accept).toContain("gone");
  });

  it("UK/US spellings are in the accept list of production prompts", async () => {
    await en.addWords("English", [{ word: "colour", meaning: "couleur" }]);
    const all = await en.getDue({ deck: "English", all_prompts: true });
    const prod = (all.items[0]!.prompts as { show: string; ask: { accept: string[] }[] }[]).find(
      (p) => p.show === "meaning",
    )!;
    expect(prod.ask[0]!.accept[0]).toBe("colour");
    expect(prod.ask[0]!.accept).toContain("color");
  });

  it("session_end by content saves parts and creates unknown words", async () => {
    await en.addWords("English", [{ word: "go, went, gone", meaning: "aller" }]);
    const s = await en.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const out = await en.sessionEnd(s.session_id, {
      reviews: [
        { word: "go", direction: "meaning>en", rating: "hard", parts: { word: true, past: true, participle: false } },
        {
          word: "to bring",
          meaning: "apporter",
          direction: "en>meaning",
          rating: "again",
          trap: "brought, pas bringed",
        },
        { word: "cucumber", direction: "en>meaning", rating: "good" },
      ],
    });
    expect(out.summary).toMatchObject({ reviews_applied: 2, notes_created: 1, problems: 1 });
    expect(out.reviews[0]).toMatchObject({
      word: "go",
      direction: "meaning>en",
      rating: "hard",
      parts: { participle: false },
    });
    expect(out.reviews[1]).toMatchObject({ word: "bring", note_created: true, rating: "again" });
    expect(out.problems).toEqual([expect.objectContaining({ index: 2, status: "unmatched" })]);
    const row = await env.DB.prepare(
      `SELECT r.parts, r.source FROM en_review_log r JOIN en_cards c ON c.id = r.card_id WHERE c.direction = 'meaning>en' AND r.user_id = ?`,
    )
      .bind(userId)
      .first<{ parts: string; source: string }>();
    expect(JSON.parse(row!.parts)).toEqual({ word: true, past: true, participle: false });
    expect(row!.source).toBe("lesson");
    const hist = await en.noteHistory(out.reviews[0]!.note_id);
    expect(hist.history.find((h) => h.direction === "meaning>en")).toMatchObject({
      rating: "hard",
      parts: { participle: false },
    });
    const next = await en.sessionStart({ include_due: false, since: "2026-11-21T00:00:00Z" });
    const deck = next.decks.find((d) => d.deck === "English")!;
    expect(deck.struggled_since.map((x) => x.word)).toEqual(expect.arrayContaining(["go", "bring"]));
  });

  it("English, German and Japanese sessions are isolated", async () => {
    const sj = await ja.sessionStart({ include_due: false });
    const sd = await de.sessionStart({ include_due: false });
    const se = await en.sessionStart({ include_due: false });
    const open = async (s: {
      sessionStart: (o: { include_due: boolean }) => Promise<{ open_sessions: { session_id: string }[] }>;
    }) => (await s.sessionStart({ include_due: false })).open_sessions.map((o) => o.session_id);
    const enOpen = await open(en);
    expect(enOpen).toContain(se.session_id);
    expect(enOpen).not.toContain(sd.session_id);
    expect(enOpen).not.toContain(sj.session_id);
    expect(await open(de)).not.toContain(se.session_id);
    expect(await open(ja)).not.toContain(se.session_id);
    await expect(de.sessionEnd(se.session_id, {})).rejects.toThrow(/No study session/);
    await expect(en.sessionEnd(sd.session_id, {})).rejects.toThrow(/No study session/);
    now += HOUR;
    await en.sessionEnd(se.session_id, { lesson_note: "short check" });
    expect((await en.sessionStart({ include_due: false })).since_source).toBe("last_session_start");
    expect((await de.sessionStart({ include_due: false })).since_source).toBe("default_7_days");
  });

  it("update_note re-keys on pos; variants are editable", async () => {
    const [r] = await en.addWords("English", [{ word: "record", meaning: "disque" }]);
    const [u] = await en.updateNotes([{ note_id: r!.note_id!, pos: "n.", variants: ["recording"] }]);
    expect(u).toMatchObject({ pos: "noun", variants: ["recording"] });
    expect((await en.lookup({ words: [{ word: "record (noun)" }] })).words[0]).toMatchObject({ found: true });
    expect((await en.addWords("English", [{ word: "record", pos: "verb", meaning: "enregistrer" }]))[0]!.status).toBe(
      "created",
    );
  });
});

describe("English connector instructions", async () => {
  const { INSTRUCTIONS_EN } = await import("../src/mcp-en");
  it("are English-only, mention French meanings, and are compact", () => {
    for (const bad of [/kana/i, /kanji/i, /romaji/i, /furigana/i, /\bIME\b/, /Japanese/, /German/, /lemma/])
      expect(INSTRUCTIONS_EN).not.toMatch(bad);
    expect(INSTRUCTIONS_EN).toMatch(/French/);
    expect(INSTRUCTIONS_EN.length).toBeLessThan(3300);
  });
});
