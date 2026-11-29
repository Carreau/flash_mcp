-- Consolidated schema of migrations 0001–0014, as of 2026-11-29. It creates the final
-- schema directly; the data fixes of those migrations (0011, 0013) are no-ops on a fresh
-- database and were dropped. Deployed databases have recorded 0001_init.sql … 0014_note_seen.sql
-- in d1_migrations, so they skip this file. New migrations start at 0015.
--
-- Columns added later by ALTER TABLE sit at the end of their table, so a fresh database has
-- the same column order as the deployed ones. Times are unix epoch milliseconds.

-- ===========================================================================
-- Shared tables (every language)
-- ===========================================================================

-- Users log in on this Worker's own page (no third-party identity provider).
-- password_hash: "pbkdf2-sha256$<iterations>$<salt b64>$<hash b64>", see src/auth/password.ts.
CREATE TABLE users (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  name           TEXT,
  password_hash  TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);

-- Failed-login counters (fixed 15-minute windows), keyed "ip:<ip>" and "email-ip:<email>|<ip>".
-- In D1 rather than KV so the increment is atomic and immediately consistent.
CREATE TABLE login_failures (
  key           TEXT PRIMARY KEY,
  count         INTEGER NOT NULL,
  window_start  INTEGER NOT NULL
);

-- Browser sessions for the web UI (/app). The cookie holds a random token;
-- only its SHA-256 is stored.
CREATE TABLE web_sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX web_sessions_user ON web_sessions(user_id);

-- Per-user settings (JSON object), e.g. {"furigana_known_days": 7}.
CREATE TABLE user_settings (
  user_id   TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings  TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per study session opened by session_start and closed by session_end.
-- <lang>review_log.session_id points here (no FK: older rows may carry free-form ids).
-- closed_by: 'session_end' (explicit), 'auto' (session_start closed it after 12 h without
--   session_end), NULL = open, or closed before the column existed. An auto-closed session
--   still accepts one later session_end (which sets 'session_end').
-- end_request_hash: session_end idempotency; a retried identical call returns the first result.
-- language: auto-close / open_sessions / since are per language.
-- lesson_note, next_steps: the teacher's own memory, written by session_end and returned by
--   the next session_start (what was covered, what went wrong, what to do next).
CREATE TABLE study_sessions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind              TEXT,            -- 'text' | 'voice' | NULL
  decks             TEXT,            -- JSON array of deck names, NULL = all decks
  since             INTEGER NOT NULL,-- start of the "since last time" window reported by session_start
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER,
  summary           TEXT,            -- small JSON written by session_end
  closed_by         TEXT,
  end_request_hash  TEXT,
  language          TEXT NOT NULL DEFAULT 'ja',
  lesson_note       TEXT,
  next_steps        TEXT
);
CREATE INDEX study_sessions_user_ended ON study_sessions(user_id, ended_at);
CREATE INDEX study_sessions_user_lang ON study_sessions(user_id, language, ended_at);

-- Teacher nudges: schedule changes that are not reviews (a word used well or badly in a
-- sentence, a card to bring forward, suspend or reset). card_id points into that language's
-- cards table, so there is no foreign key on it.
CREATE TABLE card_nudges (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  action      TEXT NOT NULL,   -- later | sooner | due | suspend | unsuspend | reset
  weight      REAL,            -- later: share of a "good" review's gain (0..1)
  reason      TEXT,
  before      TEXT,            -- JSON: due, stability, state, suspended before the nudge
  after       TEXT,            -- JSON: the same after it
  created_at  INTEGER NOT NULL
);
CREATE INDEX card_nudges_card ON card_nudges(user_id, card_id, created_at);

-- "Seen in a lesson" marks: session_end's `seen` records that a note came up in a lesson
-- without rating it (no review, no nudge, schedule untouched). One row per note and session
-- (the latest time wins). note_id points into that language's notes table, so no foreign key.
CREATE TABLE note_seen (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  note_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  seen_at     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (language, note_id, session_id)
);
CREATE INDEX note_seen_user ON note_seen(user_id, language, note_id, seen_at);

-- ===========================================================================
-- Japanese (ja): unprefixed tables
-- ===========================================================================

CREATE TABLE decks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT,
  -- JSON array of directions new word notes in this deck get; NULL = app default.
  default_directions  TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

-- A note is the thing you learn (a word, or a free-form front/back).
-- Cards are derived from it, one per direction.
CREATE TABLE notes (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id             TEXT NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK (type IN ('word', 'basic')),
  -- word faces
  kanji               TEXT,
  kana                TEXT,
  meaning             TEXT,
  -- basic faces
  front               TEXT,
  back                TEXT,
  -- JSON array: which directions are switched on for this note.
  enabled_directions  TEXT NOT NULL,
  notes               TEXT,
  -- JSON object: alt readings/meanings, part of speech, example sentence...
  extra               TEXT,
  external_id         TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  -- Short "trap" note shown after the answer (e.g. "ともだちに, not を", "午 noon, not 牛 cow").
  trap                TEXT
);
CREATE INDEX notes_user_deck ON notes(user_id, deck_id);
CREATE UNIQUE INDEX notes_word_unique ON notes(user_id, COALESCE(kanji, ''), kana) WHERE type = 'word';
CREATE UNIQUE INDEX notes_external ON notes(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE note_tags (
  note_id  TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);
CREATE INDEX note_tags_tag ON note_tags(tag);

-- One schedulable card per (note, direction). FSRS state is a cache of review_log.
CREATE TABLE cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id         TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN (
                    'kanji>kana', 'kanji>meaning', 'kana>meaning', 'meaning>kana',
                    'kana>kanji', 'meaning>kanji', 'front>back', 'back>front')),
  suspended       INTEGER NOT NULL DEFAULT 0,
  due             INTEGER NOT NULL,
  stability       REAL NOT NULL DEFAULT 0,
  difficulty      REAL NOT NULL DEFAULT 0,
  elapsed_days    INTEGER NOT NULL DEFAULT 0,
  scheduled_days  INTEGER NOT NULL DEFAULT 0,
  learning_steps  INTEGER NOT NULL DEFAULT 0,
  reps            INTEGER NOT NULL DEFAULT 0,
  lapses          INTEGER NOT NULL DEFAULT 0,
  state           INTEGER NOT NULL DEFAULT 0,
  last_review     INTEGER,
  created_at      INTEGER NOT NULL,
  -- Schedule imported from another tool (JSON SchedState). Replays start from it instead of a new card.
  initial_state   TEXT,
  UNIQUE (note_id, direction)
);
CREATE INDEX cards_user_due ON cards(user_id, suspended, due);

-- verified = 0: judged correct but the answer couldn't be checked (e.g. IME produced the
--   shown kanji, or another kanji with the same reading, instead of the typed kana).
-- affects_schedule = 0: an "early" answer to a card that wasn't asked (volunteered by the
--   learner), or a review superseded by a regrade; kept in history, ignored by scheduling
--   and by replay.
-- feedback, feedback_seen_at: teacher feedback on a review (shown in the UI) and when the
--   learner saw it.
-- superseded_by: id of the review that replaced this one when the teacher regraded it.
CREATE TABLE review_log (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  rating            INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  reviewed_at       INTEGER NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('chat', 'lesson', 'self', 'ui')),
  answer            TEXT,
  session_id        TEXT,
  created_at        INTEGER NOT NULL,
  verified          INTEGER NOT NULL DEFAULT 1,
  affects_schedule  INTEGER NOT NULL DEFAULT 1,
  feedback          TEXT,
  feedback_seen_at  INTEGER,
  superseded_by     TEXT
);
CREATE INDEX review_log_card ON review_log(card_id, reviewed_at);
CREATE INDEX review_log_user_time ON review_log(user_id, reviewed_at);
CREATE INDEX review_log_session ON review_log(session_id) WHERE session_id IS NOT NULL;

-- "Grade later": answers typed in the UI that the UI can't judge (sentences, free production).
-- The card isn't asked again (nor counted as due) while it has an ungraded answer; the next
-- scheduling review of that card (rate / session_end, usually by the teacher agent) grades it.
CREATE TABLE pending_answers (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id      TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  answer       TEXT,
  answered_at  INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ui',
  created_at   INTEGER NOT NULL,
  graded_at    INTEGER,          -- NULL = waiting for grading
  review_id    TEXT              -- review_log row that graded it
);
CREATE INDEX pending_answers_open ON pending_answers(user_id, graded_at);
CREATE INDEX pending_answers_card ON pending_answers(card_id);

-- ===========================================================================
-- German (de): de_* tables. Same shape as the ja tables with German faces. Decks are a
-- separate table per language (the store core takes one decks table per language), so a
-- "Vocabulary" deck can exist in several languages. See docs/store-core.md.
-- ===========================================================================

CREATE TABLE de_decks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT,
  -- JSON array of directions new word notes get; NULL = de>meaning + meaning>de.
  default_directions  TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE de_notes (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id             TEXT NOT NULL REFERENCES de_decks(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK (type IN ('word', 'basic')),
  -- word: lemma without article ("Schlüssel", "auf|stehen" is stored as lemma "aufstehen" + separable)
  lemma               TEXT,
  -- lookup keys, computed by the app: foldDe(lemma) without article; Kölner Phonetik of it;
  -- identity form_key: "article|foldDe(lemma)" for nouns with an article (keeps der See /
  -- die See apart), "|pos|foldDe(lemma)" without one (keeps sein verb / sein possessive apart).
  lemma_fold          TEXT,
  lemma_phon          TEXT,
  form_key            TEXT,
  article             TEXT CHECK (article IN ('der', 'die', 'das')),
  plural              TEXT,           -- "die Schlüssel"; "–" = no plural
  pos                 TEXT,           -- noun | verb | adj | adv | phrase | ...
  verb_forms          TEXT,           -- "er backt, hat gebacken"
  separable           TEXT,           -- "auf|stehen"
  meaning             TEXT,
  -- basic
  front               TEXT,
  back                TEXT,
  enabled_directions  TEXT NOT NULL,
  notes               TEXT,
  trap                TEXT,
  -- JSON: alt_meanings, example, alt_backs
  extra               TEXT,
  external_id         TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  CHECK (type = 'basic' OR (lemma IS NOT NULL AND form_key IS NOT NULL))
);
CREATE INDEX de_notes_user_deck ON de_notes(user_id, deck_id);
CREATE UNIQUE INDEX de_notes_word_form ON de_notes(user_id, form_key) WHERE type = 'word';
CREATE INDEX de_notes_fold ON de_notes(user_id, lemma_fold);
CREATE INDEX de_notes_phon ON de_notes(user_id, lemma_phon);
CREATE UNIQUE INDEX de_notes_external ON de_notes(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE de_note_tags (
  note_id  TEXT NOT NULL REFERENCES de_notes(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);
CREATE INDEX de_note_tags_tag ON de_note_tags(tag);

CREATE TABLE de_cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id         TEXT NOT NULL REFERENCES de_notes(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN ('de>meaning', 'meaning>de', 'front>back', 'back>front')),
  suspended       INTEGER NOT NULL DEFAULT 0,
  due             INTEGER NOT NULL,
  stability       REAL NOT NULL DEFAULT 0,
  difficulty      REAL NOT NULL DEFAULT 0,
  elapsed_days    INTEGER NOT NULL DEFAULT 0,
  scheduled_days  INTEGER NOT NULL DEFAULT 0,
  learning_steps  INTEGER NOT NULL DEFAULT 0,
  reps            INTEGER NOT NULL DEFAULT 0,
  lapses          INTEGER NOT NULL DEFAULT 0,
  state           INTEGER NOT NULL DEFAULT 0,
  last_review     INTEGER,
  initial_state   TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (note_id, direction)
);
CREATE INDEX de_cards_user_due ON de_cards(user_id, suspended, due);

CREATE TABLE de_review_log (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT NOT NULL REFERENCES de_cards(id) ON DELETE CASCADE,
  rating            INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  reviewed_at       INTEGER NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('chat', 'lesson', 'self', 'ui')),
  answer            TEXT,
  session_id        TEXT,
  verified          INTEGER NOT NULL DEFAULT 1,
  affects_schedule  INTEGER NOT NULL DEFAULT 1,
  feedback          TEXT,
  feedback_seen_at  INTEGER,
  -- JSON per-part result of a noun answer, e.g. {"article": false, "word": true}
  parts             TEXT,
  created_at        INTEGER NOT NULL,
  superseded_by     TEXT
);
CREATE INDEX de_review_log_card ON de_review_log(card_id, reviewed_at);
CREATE INDEX de_review_log_user_time ON de_review_log(user_id, reviewed_at);
CREATE INDEX de_review_log_session ON de_review_log(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE de_pending_answers (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id      TEXT NOT NULL REFERENCES de_cards(id) ON DELETE CASCADE,
  answer       TEXT,
  answered_at  INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ui',
  created_at   INTEGER NOT NULL,
  graded_at    INTEGER,
  review_id    TEXT
);
CREATE INDEX de_pending_answers_open ON de_pending_answers(user_id, graded_at);
CREATE INDEX de_pending_answers_card ON de_pending_answers(card_id);

-- ===========================================================================
-- English (en): en_* tables for a French-speaking learner (meanings are French).
-- Same shape as the de_* tables; see docs/store-core.md "Word languages".
-- ===========================================================================

CREATE TABLE en_decks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT,
  -- JSON array of directions new word notes get; NULL = en>meaning + meaning>en.
  default_directions  TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE en_notes (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id             TEXT NOT NULL REFERENCES en_decks(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK (type IN ('word', 'basic')),
  -- word: base form without "to" ("go", "give up", "colour")
  word                TEXT,
  -- lookup keys, computed by the app: matchKeyEn(word); English phonetic key of it;
  -- identity "foldEn(word)|pos" (keeps record (noun) / record (verb) apart).
  word_fold           TEXT,
  word_phon           TEXT,
  form_key            TEXT,
  pos                 TEXT,           -- noun | verb | adjective | adverb | phrasal verb | phrase | ...
  ipa                 TEXT,           -- "/ɡəʊ/"
  verb_forms          TEXT,           -- irregular verbs: "went, gone" (past, past participle)
  particle            TEXT,           -- phrasal verbs: "up" for "give up"
  variants            TEXT,           -- JSON array of other accepted spellings: ["color"]
  meaning             TEXT,           -- French gloss
  -- basic
  front               TEXT,
  back                TEXT,
  enabled_directions  TEXT NOT NULL,
  notes               TEXT,
  trap                TEXT,
  -- JSON: alt_meanings, example, alt_backs
  extra               TEXT,
  external_id         TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  CHECK (type = 'basic' OR (word IS NOT NULL AND form_key IS NOT NULL))
);
CREATE INDEX en_notes_user_deck ON en_notes(user_id, deck_id);
CREATE UNIQUE INDEX en_notes_word_form ON en_notes(user_id, form_key) WHERE type = 'word';
CREATE INDEX en_notes_fold ON en_notes(user_id, word_fold);
CREATE INDEX en_notes_phon ON en_notes(user_id, word_phon);
CREATE UNIQUE INDEX en_notes_external ON en_notes(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE en_note_tags (
  note_id  TEXT NOT NULL REFERENCES en_notes(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);
CREATE INDEX en_note_tags_tag ON en_note_tags(tag);

CREATE TABLE en_cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id         TEXT NOT NULL REFERENCES en_notes(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN ('en>meaning', 'meaning>en', 'front>back', 'back>front')),
  suspended       INTEGER NOT NULL DEFAULT 0,
  due             INTEGER NOT NULL,
  stability       REAL NOT NULL DEFAULT 0,
  difficulty      REAL NOT NULL DEFAULT 0,
  elapsed_days    INTEGER NOT NULL DEFAULT 0,
  scheduled_days  INTEGER NOT NULL DEFAULT 0,
  learning_steps  INTEGER NOT NULL DEFAULT 0,
  reps            INTEGER NOT NULL DEFAULT 0,
  lapses          INTEGER NOT NULL DEFAULT 0,
  state           INTEGER NOT NULL DEFAULT 0,
  last_review     INTEGER,
  initial_state   TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (note_id, direction)
);
CREATE INDEX en_cards_user_due ON en_cards(user_id, suspended, due);

CREATE TABLE en_review_log (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT NOT NULL REFERENCES en_cards(id) ON DELETE CASCADE,
  rating            INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  reviewed_at       INTEGER NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('chat', 'lesson', 'self', 'ui')),
  answer            TEXT,
  session_id        TEXT,
  verified          INTEGER NOT NULL DEFAULT 1,
  affects_schedule  INTEGER NOT NULL DEFAULT 1,
  feedback          TEXT,
  feedback_seen_at  INTEGER,
  -- JSON per-part result of an irregular verb answer, e.g. {"word": true, "past": false}
  parts             TEXT,
  created_at        INTEGER NOT NULL,
  superseded_by     TEXT
);
CREATE INDEX en_review_log_card ON en_review_log(card_id, reviewed_at);
CREATE INDEX en_review_log_user_time ON en_review_log(user_id, reviewed_at);
CREATE INDEX en_review_log_session ON en_review_log(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE en_pending_answers (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id      TEXT NOT NULL REFERENCES en_cards(id) ON DELETE CASCADE,
  answer       TEXT,
  answered_at  INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ui',
  created_at   INTEGER NOT NULL,
  graded_at    INTEGER,
  review_id    TEXT
);
CREATE INDEX en_pending_answers_open ON en_pending_answers(user_id, graded_at);
CREATE INDEX en_pending_answers_card ON en_pending_answers(card_id);
