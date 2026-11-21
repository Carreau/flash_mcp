-- English (en) tables for a French-speaking learner (meanings are French). Additive only:
-- no existing table is rebuilt or dropped. Same shape as the de_* tables (0007); see
-- docs/store-core.md "Word languages". Sessions: study_sessions.language = 'en'.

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
  created_at        INTEGER NOT NULL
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
