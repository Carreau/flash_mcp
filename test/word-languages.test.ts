import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { CONNECTORS, type WordLangCode } from "../src/connectors";
import { Store } from "../src/db/store";
import { StoreAr } from "../src/db/store-ar";
import { StoreDe } from "../src/db/store-de";
import { StoreEn } from "../src/db/store-en";
import { StorePt } from "../src/db/store-pt";
import type { WordStore } from "../src/db/store-word";
import { LANGUAGE_CODES, LANGUAGE_META } from "../src/languages";
import { INSTRUCTIONS_AR } from "../src/mcp-ar";
import { INSTRUCTIONS_DE } from "../src/mcp-de";
import { INSTRUCTIONS_EN } from "../src/mcp-en";
import { INSTRUCTIONS_PT } from "../src/mcp-pt";
import { HOUR, count, makeUser, testClock } from "./helpers";

// The contract every word language (de, en, pt, ar) keeps: same scenarios, run against each
// language's store from the registry (src/connectors.ts, src/languages.ts) with sample words from
// the fixture table below. Language-specific rules stay in german / english / portuguese / arabic.test.ts.

type AnyWordStore = WordStore<any, any, any, any, any, any, any, any>;
type Rec = Record<string, unknown>;

interface Fixture {
  Store: new (db: D1Database, userId: string, clock: () => number) => AnyWordStore;
  instructions: string;
  /** Language-specific checks on the connector instructions, besides the shared ones. */
  instructionsMust?: RegExp[];
  instructionsMustNot?: RegExp[];
  /** Words that mustn't show in get_due, besides the Japanese ones. */
  dueMustNot?: RegExp[];
  deck: string;
  /** A word with parts on its production card (article / plural / verb forms). */
  word: {
    input: Rec;
    /** Stored written form. */
    key: string;
    /** How a content review names it (may be folded). */
    ref: string;
    /** Its written face in get_due. */
    shown: string;
    afterAnswer: Rec;
    /** The production prompt's answer (toMatchObject). */
    production: Rec;
    reviewParts: Record<string, boolean>;
  };
  /** A word found from a misspelling by sound only. */
  fuzzy: { input?: Rec; typo: string; key: string };
  /** A word created by session_end from a content review with a meaning. */
  unknown: { input: Rec; key: string };
  /** A word that isn't there and has no meaning (unmatched). */
  missing: string;
  /** Two words with the same written form, told apart by the language's qualifier. */
  homographs: {
    words: [Rec, Rec];
    bare: Rec;
    /** Lookups that find one of them, and what they find. */
    found: [Rec, Rec][];
  };
  bulk: {
    entry: string;
    meaning: string;
    query: string;
    expect: Rec;
    plain: Rec;
    basic: Rec;
    csv: { entry: string; meaning: string; query: string; expect: Rec };
  };
}

const FIXTURES = {
  de: {
    Store: StoreDe,
    instructions: INSTRUCTIONS_DE,
    instructionsMust: [/article/],
    deck: "German",
    word: {
      input: { entry: "der Schlüssel, die Schlüssel", meaning: "key", trap: "der, not die" },
      key: "Schlüssel",
      ref: "Schlüssel",
      shown: "der Schlüssel",
      afterAnswer: { full: "der Schlüssel, die Schlüssel", trap: "der, not die" },
      production: {
        accept: ["Schlüssel", "der Schlüssel"],
        parts: [
          { name: "article", accept: ["der"] },
          { name: "word", accept: ["Schlüssel"] },
          { name: "plural", accept: ["die Schlüssel", "Schlüssel"] },
        ],
      },
      reviewParts: { article: false },
    },
    fuzzy: { typo: "Schlüsel", key: "Schlüssel" },
    unknown: { input: { lemma: "bekommen", meaning: "to get", trap: "get, not become" }, key: "bekommen" },
    missing: "Gurke",
    homographs: {
      words: [
        { lemma: "See", article: "der", meaning: "lake" },
        { lemma: "See", article: "die", meaning: "sea" },
      ],
      bare: { lemma: "See" },
      found: [
        [{ lemma: "die See" }, { article: "die" }],
        [{ lemma: "See", meaning: "lake" }, { article: "der" }],
      ],
    },
    bulk: {
      entry: "der Tisch, -e",
      meaning: "table",
      query: "Tisch",
      expect: { plural: "die Tische", article: "der" },
      plain: { lemma: "immer", meaning: "always", trap: "always, not 'only'" },
      basic: { front: "Ich bin zu Hause.", back: "I am at home.", accept: ["I'm at home."] },
      csv: {
        entry: "das Fenster, -",
        meaning: "window",
        query: "fenster",
        expect: { lemma: "Fenster", article: "das", plural: "die Fenster" },
      },
    },
  },
  en: {
    Store: StoreEn,
    instructions: INSTRUCTIONS_EN,
    instructionsMustNot: [/lemma/],
    dueMustNot: [/lemma/, /\barticle\b/],
    deck: "English",
    word: {
      input: { word: "go, went, gone", meaning: "aller", ipa: "/ɡəʊ/", trap: "gone, pas goed" },
      key: "go",
      ref: "go",
      shown: "go",
      afterAnswer: { full: "go, went, gone", ipa: "/ɡəʊ/", verb_forms: "went, gone", trap: "gone, pas goed" },
      production: {
        accept: expect.arrayContaining(["go"]),
        parts: [
          { name: "word" },
          { name: "past", accept: expect.arrayContaining(["went"]) },
          { name: "participle", accept: expect.arrayContaining(["gone"]) },
        ],
      },
      reviewParts: { word: true, past: true, participle: false },
    },
    fuzzy: { input: { word: "receive", meaning: "recevoir" }, typo: "recieve", key: "receive" },
    unknown: { input: { word: "to bring", meaning: "apporter", trap: "brought, pas bringed" }, key: "bring" },
    missing: "cucumber",
    homographs: {
      words: [
        { word: "record (n.)", meaning: "disque, enregistrement" },
        { word: "record", pos: "verb", meaning: "enregistrer" },
      ],
      bare: { word: "record" },
      found: [
        [{ word: "record (v.)" }, { pos: "verb" }],
        [{ word: "record", pos: "n" }, { pos: "noun" }],
        [{ word: "record", meaning: "enregistrer" }, { pos: "verb" }],
      ],
    },
    bulk: {
      entry: "take, took, taken",
      meaning: "prendre",
      query: "take",
      expect: { word: "take", verb_forms: "took, taken" },
      plain: { word: "still", meaning: "encore, toujours", trap: "still = encore, pas 'tranquille' ici" },
      basic: { front: "I've been waiting for ages.", back: "J'attends depuis des lustres." },
      csv: {
        entry: "give up (phrasal)",
        meaning: "abandonner",
        query: "give up",
        expect: { word: "give up", pos: "phrasal verb" },
      },
    },
  },
  pt: {
    Store: StorePt,
    instructions: INSTRUCTIONS_PT,
    instructionsMust: [/Brazilian Portuguese/],
    instructionsMustNot: [/\bder\b/, /Kölner/, /umlaut/i, /separable/],
    deck: "Português",
    word: {
      input: { entry: "o pão, os pães", meaning: "pain", trap: "pão, pas pau" },
      key: "pão",
      ref: "pao",
      shown: "o pão",
      afterAnswer: { full: "o pão, os pães", trap: "pão, pas pau" },
      production: {
        accept: ["pão", "o pão", "um pão"],
        parts: [{ name: "article" }, { name: "word" }, { name: "plural" }],
      },
      reviewParts: { article: false },
    },
    fuzzy: { typo: "pau", key: "pão" },
    unknown: { input: { lemma: "obrigado", meaning: "merci" }, key: "obrigado" },
    missing: "queijo",
    homographs: {
      words: [
        { lemma: "capital", article: "o", meaning: "capital (argent)" },
        { lemma: "capital", article: "a", meaning: "capitale" },
      ],
      bare: { lemma: "capital" },
      found: [
        [{ lemma: "a capital" }, { article: "a" }],
        [{ lemma: "o capital" }, { article: "o" }],
      ],
    },
    bulk: {
      entry: "a flor, -es",
      meaning: "fleur",
      query: "flor",
      expect: { lemma: "flor", article: "a", plural: "as flores" },
      plain: { lemma: "sempre", meaning: "toujours", trap: "sempre = toujours, pas 'simple'" },
      basic: { front: "Eu estou em casa.", back: "Je suis à la maison." },
      csv: {
        entry: "o ônibus, -",
        meaning: "bus",
        query: "ônibus",
        expect: { lemma: "ônibus", article: "o", plural: "os ônibus" },
      },
    },
  },
  ar: {
    Store: StoreAr,
    instructions: INSTRUCTIONS_AR,
    instructionsMust: [/Modern Standard Arabic/],
    instructionsMustNot: [/Portug/, /\bder\b/, /article \(o/],
    deck: "العربية",
    word: {
      input: { entry: "كِتَاب ج كُتُب (kitāb)", meaning: "book", trap: "كُتُب is the plural" },
      key: "كِتَاب",
      ref: "كتاب",
      shown: "كِتَاب",
      afterAnswer: { full: "كِتَاب ج كُتُب", translit: "kitāb", trap: "كُتُب is the plural" },
      production: { parts: [{ name: "word" }, { name: "plural" }] },
      reviewParts: { plural: false },
    },
    fuzzy: { input: { lemma: "مَدْرَسَة", meaning: "school" }, typo: "مدرصة", key: "مَدْرَسَة" },
    unknown: { input: { lemma: "شُكْرًا", pos: "phrase", meaning: "thank you" }, key: "شُكْرًا" },
    missing: "قلم",
    homographs: {
      words: [
        { lemma: "عِلْم", pos: "noun", meaning: "knowledge" },
        { lemma: "عَلَم", pos: "noun", meaning: "flag" },
      ],
      bare: { lemma: "علم" },
      found: [
        [{ lemma: "عِلْم" }, { lemma: "عِلْم" }],
        [{ lemma: "علم", meaning: "flag" }, { lemma: "عَلَم" }],
      ],
    },
    bulk: {
      entry: "كِتَاب ج كُتُب",
      meaning: "book",
      query: "كتاب",
      expect: { lemma: "كِتَاب", plural: "كُتُب" },
      plain: { lemma: "دَائِمًا", meaning: "always", trap: "always, not 'sometimes'" },
      basic: { front: "أَنَا فِي البَيْت.", back: "I am at home." },
      csv: { entry: "قَلَم، أَقْلَام", meaning: "pen", query: "قلم", expect: { lemma: "قَلَم", plural: "أَقْلَام" } },
    },
  },
} satisfies Record<WordLangCode, Fixture>;

const WORD_CODES = LANGUAGE_CODES.filter((c): c is WordLangCode => c !== "ja");

describe.each(WORD_CODES)("%s: word-language contract", (code) => {
  const fx: Fixture = FIXTURES[code];
  const c = CONNECTORS[code];
  const meta = LANGUAGE_META[code];
  const tables = c.schema.tables;
  const face = c.faces[0]!; // "de", "en", …
  const W = c.faceColumns[face]!; // word column / input field: "lemma", "word"
  const recognition = `${face}>meaning`;
  const production = `meaning>${face}`;
  const word = (w: string, more: Rec = {}) => ({ [W]: w, ...more });
  // Another word language, for isolation checks.
  const other = WORD_CODES[(WORD_CODES.indexOf(code) + 1) % WORD_CODES.length]!;

  const time = testClock("2026-12-02T09:00:00Z");
  let userId: string;
  let store: AnyWordStore;
  let ja: Store;
  let otherStore: AnyWordStore;
  beforeEach(async () => {
    time.reset();
    userId = await makeUser();
    store = new fx.Store(env.DB, userId, time.clock);
    ja = new Store(env.DB, userId, time.clock);
    otherStore = new FIXTURES[other].Store(env.DB, userId, time.clock);
  });

  it("decks: language default directions, recognition-only allowed, foreign directions refused", async () => {
    const d = await store.createDeck(fx.deck, "lesson words");
    expect(d).toMatchObject({ name: fx.deck, default_directions: [recognition, production], notes: 0 });
    expect(c.wordDirections).toEqual([recognition, production]);
    const fresh = await store.createDeck("Fresh");
    expect(fresh).toMatchObject({
      default_directions: [recognition, production],
      default_directions_source: "language default",
    });
    const r = await store.createDeck("Reading", null, [recognition]);
    expect(r!.default_directions).toEqual([recognition]);
    await expect(store.createDeck("Bad", null, ["kanji>kana"])).rejects.toThrow(
      new RegExp(`Not ${meta.faceName} word directions`),
    );
    await expect(store.createDeck("Bad", null, [`${CONNECTORS[other].faces[0]}>meaning`])).rejects.toThrow(
      /word directions/,
    );
    const [w] = await store.addWords("Reading", [fx.word.input]);
    expect(w!.cards).toEqual([recognition]);
    // Japanese decks are untouched.
    expect(await count(`SELECT COUNT(*) AS n FROM decks WHERE user_id = ?`, userId)).toBe(0);
  });

  it("homographs: both kept, a bare form is ambiguous, the qualifier or meaning picks one", async () => {
    const out = await store.addWords(fx.deck, fx.homographs.words);
    expect(out.map((o) => o.status)).toEqual(["created", "created"]);
    const l = await store.lookup({ words: [fx.homographs.bare, ...fx.homographs.found.map(([q]) => q)] });
    expect(l.words[0]).toMatchObject({ status: "ambiguous" });
    fx.homographs.found.forEach(([q, found], i) =>
      expect(l.words[i + 1], JSON.stringify(q)).toMatchObject({ status: "found", ...found }),
    );
  });

  it("tables and decks are separate from Japanese and the other word languages", async () => {
    await store.addWords(fx.deck, [fx.word.input]);
    await ja.addWords(fx.deck, [{ kana: "see", meaning: "lake (romaji test)" }]);
    expect(await count(`SELECT COUNT(*) AS n FROM ${tables.notes} WHERE user_id = ?`, userId)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM notes WHERE user_id = ?`, userId)).toBe(1);
    for (const o of WORD_CODES.filter((x) => x !== code)) {
      const t = CONNECTORS[o].schema.tables.notes;
      expect(await count(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`, userId), o).toBe(0);
    }
    expect((await store.listDecks()).map((d) => (d as unknown as { notes: number }).notes)).toEqual([1]);
    expect((await ja.listDecks()).map((d) => (d as unknown as { notes: number }).notes)).toEqual([1]);
    expect(await otherStore.listDecks()).toEqual([]);
    expect((await store.lookup({ verbose: true, words: [word(fx.word.key)] })).words[0]).toMatchObject({
      found: true,
      meaning: fx.word.input.meaning,
    });
  });

  it("bulk_import: rows and CSV with an entry column, a schedule only on the recognition card", async () => {
    const b = fx.bulk;
    const r = await store.bulkImport({
      deck: fx.deck,
      rows: [
        {
          entry: b.entry,
          meaning: b.meaning,
          schedule: { due: "2026-12-06T09:00:00Z", stability: 10, last_review: "2026-11-26T09:00:00Z" },
        },
        b.plain,
        b.basic,
        word("", { meaning: "x" }),
      ],
    });
    expect(r).toMatchObject({ rows: 4, created: 3, errors: [{ row: 4 }] });
    const [n] = await store.searchNotes({ query: b.query });
    expect(n).toMatchObject(b.expect);
    const states = Object.fromEntries(n!.cards.map((x) => [x.direction, x.state]));
    expect(states).toEqual({ [recognition]: "review", [production]: "new" });
    const csv = `deck,entry,meaning,tags\n${fx.deck},"${b.csv.entry}",${b.csv.meaning},a1;house\n`;
    expect((await store.bulkImport({ csv })).created).toBe(1);
    const [m] = await store.searchNotes({ query: b.csv.query });
    expect(m).toMatchObject({ ...b.csv.expect, tags: ["a1", "house"] });
  });

  it("get_due: the language's faces, parts on the production prompt, no Japanese wording", async () => {
    await store.addWords(fx.deck, [fx.word.input]);
    await store.addBasic(fx.deck, [fx.bulk.basic as { front: string; back: string }]);
    const due = await store.getDue({ deck: fx.deck });
    const json = JSON.stringify(due);
    for (const bad of [/kana/, /romaji/, /IME/, /furigana/, /kanji/, ...(fx.dueMustNot ?? [])])
      expect(json).not.toMatch(bad);
    const item = due.items.find((i) => i.type === "word")!;
    expect(item.faces).toEqual({ [face]: fx.word.shown, meaning: fx.word.input.meaning });
    expect(item.after_answer).toMatchObject(fx.word.afterAnswer);
    type Prompt = { show: string; ask: { face: string; accept: string[]; parts?: { name: string }[] }[] };
    const prompts = item.prompts as Prompt[];
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ show: face, ask: [{ face: "meaning", accept: [fx.word.input.meaning] }] });
    const all = await store.getDue({ deck: fx.deck, all_prompts: true });
    const prod = (all.items.find((i) => i.type === "word")!.prompts as Prompt[]).find((p) => p.show === "meaning")!;
    expect(prod.ask[0]).toMatchObject({ face, ...fx.word.production });
  });

  it("session_end by content: parts saved, unknown words created, fuzzy flagged, unmatched reported", async () => {
    await store.addWords(fx.deck, [fx.word.input, ...(fx.fuzzy.input ? [fx.fuzzy.input] : [])]);
    const s = await store.sessionStart({ kind: "voice", include_due: false });
    time.now += HOUR;
    const out = await store.sessionEnd(s.session_id, {
      reviews: [
        word(fx.word.ref, { direction: production, rating: "hard", parts: fx.word.reviewParts }),
        { ...fx.unknown.input, direction: recognition, rating: "again" },
        word(fx.fuzzy.typo, { direction: recognition, rating: "good" }),
        word(fx.missing, { direction: recognition, rating: "good" }),
      ],
      lesson_note: "First lesson",
    });
    expect(out.summary).toMatchObject({ reviews_applied: 3, notes_created: 1, problems: 1, fuzzy_matches: 1 });
    expect(out.reviews[0]).toMatchObject({
      [W]: fx.word.key,
      direction: production,
      rating: "hard",
      parts: fx.word.reviewParts,
    });
    expect(out.reviews[1]).toMatchObject({ [W]: fx.unknown.key, note_created: true, rating: "again" });
    expect(out.reviews[2]).toMatchObject({ fuzzy: true, [`matched_${W}`]: fx.fuzzy.key });
    expect(out.problems).toEqual([expect.objectContaining({ index: 3, status: "unmatched" })]);
    const row = await env.DB.prepare(
      `SELECT r.parts, r.source FROM ${tables.reviewLog} r JOIN ${tables.cards} c ON c.id = r.card_id
       WHERE c.direction = ? AND r.user_id = ?`,
    )
      .bind(production, userId)
      .first<{ parts: string; source: string }>();
    expect(JSON.parse(row!.parts)).toEqual(fx.word.reviewParts);
    expect(row!.source).toBe("lesson");
    const hist = await store.noteHistory(out.reviews[0]!.note_id);
    expect(hist.history.find((h: { direction: string }) => h.direction === production)).toMatchObject({
      rating: "hard",
      parts: fx.word.reviewParts,
    });
    const sessions = await env.DB.prepare(`SELECT language FROM study_sessions WHERE user_id = ?`)
      .bind(userId)
      .all<{ language: string }>();
    expect(sessions.results.map((x) => x.language)).toEqual([code]);
    // The next lesson brief: struggled words and hardest notes.
    const next = await store.sessionStart({ include_due: false, since: "2026-12-02T00:00:00Z" });
    const deck = next.decks.find((d) => d.deck === fx.deck)!;
    expect(deck.struggled_since.map((x: Rec) => x[W])).toEqual(expect.arrayContaining([fx.word.key, fx.unknown.key]));
    // Hardest notes already in struggled_since aren't repeated.
    const struggled = new Set(deck.struggled_since.map((x: Rec) => x.note_id));
    expect(deck.hardest_notes.every((h: Rec) => !struggled.has(h.note_id))).toBe(true);
  });

  it("sessions and lesson notes are isolated from Japanese and the other word languages", async () => {
    const sj = await ja.sessionStart({ include_due: false });
    const so = await otherStore.sessionStart({ include_due: false });
    const sx = await store.sessionStart({ include_due: false });
    const open = async (s: Store | AnyWordStore) =>
      (await s.sessionStart({ include_due: false })).open_sessions.map((o: { session_id: string }) => o.session_id);
    const mine = await open(store);
    expect(mine).toContain(sx.session_id);
    expect(mine).not.toContain(so.session_id);
    expect(mine).not.toContain(sj.session_id);
    expect(await open(ja)).not.toContain(sx.session_id);
    expect(await open(otherStore)).not.toContain(sx.session_id);
    // Another language's session can't be ended through this store, nor this one through theirs.
    await expect(ja.sessionEnd(sx.session_id, {})).rejects.toThrow(/No study session/);
    await expect(otherStore.sessionEnd(sx.session_id, {})).rejects.toThrow(/No study session/);
    await expect(store.sessionEnd(so.session_id, {})).rejects.toThrow(/No study session/);
    time.now += HOUR;
    await store.sessionEnd(sx.session_id, { lesson_note: "Plurals." });
    expect((await store.sessionStart({ include_due: false })).recent_lessons[0]).toMatchObject({
      lesson_note: "Plurals.",
    });
    for (const s of [ja, otherStore]) {
      const brief = await s.sessionStart({ include_due: false });
      expect(brief.recent_lessons.map((l: { lesson_note: string | null }) => l.lesson_note)).not.toContain("Plurals.");
      // `since` is per language: the others still default to 7 days.
      expect(brief.since_source).toBe("default_7_days");
    }
    expect((await store.sessionStart({ include_due: false })).since_source).toBe("last_session_start");
  });

  it("connector instructions: this language only, its meaning language, compact", () => {
    const text = fx.instructions;
    for (const bad of [/kana/i, /kanji/i, /romaji/i, /furigana/i, /\bIME\b/, /Japanese/]) expect(text).not.toMatch(bad);
    for (const o of WORD_CODES.filter((x) => x !== code && x !== meta.meaning))
      expect(text, o).not.toMatch(new RegExp(LANGUAGE_META[o].faceName));
    expect(text).toMatch(meta.meaning === "fr" ? /French/ : /English/);
    if (meta.meaning !== "fr") expect(text).not.toMatch(/French/);
    for (const re of fx.instructionsMust ?? []) expect(text).toMatch(re);
    for (const re of fx.instructionsMustNot ?? []) expect(text).not.toMatch(re);
    expect(text.length).toBeLessThan(3300);
  });
});
