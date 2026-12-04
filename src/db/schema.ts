// Per-language storage description used by the language-neutral store core
// (src/db/core.ts) and the set-based writer (src/db/writes.ts).
// See docs/store-core.md for what a new language must provide.

/**
 * Table names for one language. Every language has its own notes/cards/history
 * tables in the same D1; `users`, `user_settings` and (for now) `study_sessions`
 * are shared.
 *
 * Required columns (the core reads and writes them; see migrations/ for the ja types):
 * - notes: id, user_id, deck_id, type ('word'|'basic'), enabled_directions (JSON array),
 *   notes, trap, extra (JSON object), external_id, created_at, updated_at, plus the
 *   language's face columns ({@link NoteAdapter.faceColumns}).
 * - cards: id, user_id, note_id, direction, suspended, the FSRS columns (due, stability,
 *   difficulty, elapsed_days, scheduled_days, learning_steps, reps, lapses, state,
 *   last_review), initial_state, created_at; UNIQUE (note_id, direction).
 * - reviewLog: id, user_id, card_id, rating, reviewed_at, source, answer, session_id,
 *   verified, affects_schedule, feedback, feedback_seen_at, created_at.
 * - pendingAnswers: id, user_id, card_id, answer, answered_at, source, created_at,
 *   graded_at, review_id.
 * - decks: id, user_id, name, description, default_directions, basic_directions, created_at; UNIQUE (user_id, name).
 * - noteTags: note_id, tag; PRIMARY KEY (note_id, tag).
 * - studySessions: id, user_id, kind, decks, since, started_at, ended_at, summary,
 *   closed_by, end_request_hash, lesson_note, next_steps, language (= {@link LanguageSchema.sessionLanguage}).
 */
export interface LanguageTables {
  decks: string;
  notes: string;
  noteTags: string;
  cards: string;
  reviewLog: string;
  pendingAnswers: string;
  studySessions: string;
}

/** The language-specific bits of the note table that the core needs to know about. */
/** @public Part of the per-language interface (docs/store-core.md). */
export interface NoteAdapter {
  /**
   * Note columns holding the language's faces, besides the shared ones
   * (id, deck_id, type, enabled_directions, notes, trap, extra, external_id).
   * They are inserted by Writes and may be changed by Writes.patchNote.
   * ja: kanji, kana, meaning, front, back.
   */
  faceColumns: readonly string[];
  /**
   * Note columns that identify a note in summaries (struggled_since, hardest_notes,
   * stats.hardest_notes), selected raw in this order. ja: kanji, kana, meaning, front.
   */
  summaryColumns: readonly string[];
  /**
   * The faces shown for a note in summaries (held_back cards, struggled_since,
   * hardest_notes, created notes), from a row with `type` and the summary columns.
   * ja: word → {kanji, kana, meaning}, basic → {front}.
   */
  summaryFaces(row: { type: string } & Record<string, unknown>): Record<string, unknown>;
  /** Human reason for a UNIQUE failure on one of this language's indexes, else null. */
  uniqueReason?(msg: string): string | null;
}

/** Tags with this prefix name a word's topic (one per note: adding one replaces the others). */
export const TOPIC_PREFIX = "topic:";

/**
 * Look-alike groups: a card suspended (nudge suspend) with reason "group:<name>" is parked until
 * another note joins the group (gets the tag group:<name>); then it is unsuspended.
 */
export const GROUP_PREFIX = "group:";

/** Staged directions: default days of stability before the other directions open. */
export const STAGE_DAYS = { production: 7, kanji: 21 };
export type StageWait = keyof typeof STAGE_DAYS;

/** Everything the core needs to run against one language's tables. */
export interface LanguageSchema {
  /** Short code, e.g. "ja", "de". */
  language: string;
  tables: LanguageTables;
  notes: NoteAdapter;
  /**
   * This language's value in the shared study_sessions.language column (sessions are
   * filtered and inserted with it).
   */
  sessionLanguage: string;
  /**
   * Word directions for the topic summary: `ear` understands the language (kana>meaning, de>meaning),
   * `production` produces it (meaning>kana, meaning>de).
   */
  topicDirections: { ear: string; production: string };
  /**
   * Staged directions (on unless user_settings staged.<language> is false): a never-reviewed card in this
   * direction waits until the note's `from` card is stable for the deck's `wait` days (decks.stage_days,
   * default STAGE_DAYS). Notes without it aren't gated.
   */
  stages?: Record<string, { from: string; wait: StageWait }>;
  /** The review log has a `parts` JSON column (per-part results of an answer, e.g. a German noun's article). */
  reviewParts?: boolean;
}

const jaFaces = (n: { type: string } & Record<string, unknown>) =>
  n.type === "word" ? { kanji: n.kanji, kana: n.kana, meaning: n.meaning } : { front: n.front };

/** Japanese: the original tables. */
export const JA_SCHEMA: LanguageSchema = {
  language: "ja",
  tables: {
    decks: "decks",
    notes: "notes",
    noteTags: "note_tags",
    cards: "cards",
    reviewLog: "review_log",
    pendingAnswers: "pending_answers",
    studySessions: "study_sessions",
  },
  notes: {
    faceColumns: ["kanji", "kana", "meaning", "front", "back"],
    summaryColumns: ["kanji", "kana", "meaning", "front"],
    summaryFaces: jaFaces,
    uniqueReason: (msg) =>
      msg.includes("notes_word_unique") ? "Another word with the same kanji and kana already exists" : null,
  },
  sessionLanguage: "ja",
  topicDirections: { ear: "kana>meaning", production: "meaning>kana" },
  stages: {
    "kanji>kana": { from: "kana>meaning", wait: "kanji" },
    "kanji>meaning": { from: "kana>meaning", wait: "kanji" },
    "meaning>kana": { from: "kana>meaning", wait: "production" },
    "meaning>kanji": { from: "kanji>kana", wait: "kanji" },
    "kana>kanji": { from: "kanji>kana", wait: "kanji" },
  },
};

const deFaces = (n: { type: string } & Record<string, unknown>) =>
  n.type === "word" ? { lemma: n.lemma, article: n.article ?? null, meaning: n.meaning } : { front: n.front };

/** German: de_* tables (migrations/0001_init.sql), sessions shared with language 'de'. */
export const DE_SCHEMA: LanguageSchema = {
  language: "de",
  tables: {
    decks: "de_decks",
    notes: "de_notes",
    noteTags: "de_note_tags",
    cards: "de_cards",
    reviewLog: "de_review_log",
    pendingAnswers: "de_pending_answers",
    studySessions: "study_sessions",
  },
  notes: {
    faceColumns: [
      "lemma",
      "lemma_fold",
      "lemma_phon",
      "form_key",
      "article",
      "plural",
      "pos",
      "verb_forms",
      "separable",
      "meaning",
      "front",
      "back",
    ],
    summaryColumns: ["lemma", "article", "meaning", "front"],
    summaryFaces: deFaces,
    uniqueReason: (msg) =>
      msg.includes("form_key") || msg.includes("de_notes_word_form")
        ? "Another German word with the same article and lemma already exists"
        : null,
  },
  sessionLanguage: "de",
  topicDirections: { ear: "de>meaning", production: "meaning>de" },
  stages: { "meaning>de": { from: "de>meaning", wait: "production" } },
  reviewParts: true,
};

const enFaces = (n: { type: string } & Record<string, unknown>) =>
  n.type === "word" ? { word: n.word, pos: n.pos ?? null, meaning: n.meaning } : { front: n.front };

/** English (French glosses): en_* tables (migrations/0001_init.sql), sessions shared with language 'en'. */
export const EN_SCHEMA: LanguageSchema = {
  language: "en",
  tables: {
    decks: "en_decks",
    notes: "en_notes",
    noteTags: "en_note_tags",
    cards: "en_cards",
    reviewLog: "en_review_log",
    pendingAnswers: "en_pending_answers",
    studySessions: "study_sessions",
  },
  notes: {
    faceColumns: [
      "word",
      "word_fold",
      "word_phon",
      "form_key",
      "pos",
      "ipa",
      "verb_forms",
      "particle",
      "variants",
      "meaning",
      "front",
      "back",
    ],
    summaryColumns: ["word", "pos", "meaning", "front"],
    summaryFaces: enFaces,
    uniqueReason: (msg) =>
      msg.includes("form_key") || msg.includes("en_notes_word_form")
        ? "Another English word with the same spelling and part of speech already exists"
        : null,
  },
  sessionLanguage: "en",
  topicDirections: { ear: "en>meaning", production: "meaning>en" },
  stages: { "meaning>en": { from: "en>meaning", wait: "production" } },
  reviewParts: true,
};

const ptFaces = (n: { type: string } & Record<string, unknown>) =>
  n.type === "word" ? { lemma: n.lemma, article: n.article ?? null, meaning: n.meaning } : { front: n.front };

/** Brazilian Portuguese (French glosses): pt_* tables (migrations/0018_portuguese.sql), sessions shared with language 'pt'. */
export const PT_SCHEMA: LanguageSchema = {
  language: "pt",
  tables: {
    decks: "pt_decks",
    notes: "pt_notes",
    noteTags: "pt_note_tags",
    cards: "pt_cards",
    reviewLog: "pt_review_log",
    pendingAnswers: "pt_pending_answers",
    studySessions: "study_sessions",
  },
  notes: {
    faceColumns: [
      "lemma",
      "lemma_fold",
      "lemma_phon",
      "form_key",
      "article",
      "plural",
      "pos",
      "verb_forms",
      "meaning",
      "front",
      "back",
    ],
    summaryColumns: ["lemma", "article", "meaning", "front"],
    summaryFaces: ptFaces,
    uniqueReason: (msg) =>
      msg.includes("form_key") || msg.includes("pt_notes_word_form")
        ? "Another Portuguese word with the same article and spelling already exists"
        : null,
  },
  sessionLanguage: "pt",
  topicDirections: { ear: "pt>meaning", production: "meaning>pt" },
  stages: { "meaning>pt": { from: "pt>meaning", wait: "production" } },
  reviewParts: true,
};

const arFaces = (n: { type: string } & Record<string, unknown>) =>
  n.type === "word" ? { lemma: n.lemma, pos: n.pos ?? null, meaning: n.meaning } : { front: n.front };

/** Modern Standard Arabic (English glosses): ar_* tables (migrations/0021_arabic.sql), sessions shared with language 'ar'. */
export const AR_SCHEMA: LanguageSchema = {
  language: "ar",
  tables: {
    decks: "ar_decks",
    notes: "ar_notes",
    noteTags: "ar_note_tags",
    cards: "ar_cards",
    reviewLog: "ar_review_log",
    pendingAnswers: "ar_pending_answers",
    studySessions: "study_sessions",
  },
  notes: {
    faceColumns: [
      "lemma",
      "lemma_fold",
      "lemma_phon",
      "form_key",
      "pos",
      "gender",
      "plural",
      "present",
      "root",
      "translit",
      "meaning",
      "front",
      "back",
    ],
    summaryColumns: ["lemma", "pos", "meaning", "front"],
    summaryFaces: arFaces,
    uniqueReason: (msg) =>
      msg.includes("form_key") || msg.includes("ar_notes_word_form")
        ? "Another Arabic word with the same part of speech, letters and harakat already exists"
        : null,
  },
  sessionLanguage: "ar",
  topicDirections: { ear: "ar>meaning", production: "meaning>ar" },
  stages: { "meaning>ar": { from: "ar>meaning", wait: "production" } },
  reviewParts: true,
};
