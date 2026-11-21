-- German (de) tables next to the Japanese ones. Additive only: no Japanese table is
-- rebuilt or dropped. See plan.md "Multi-language support" and docs/store-core.md.

-- Shared study sessions get a language, so auto-close / open_sessions / since are per language.
ALTER TABLE study_sessions ADD COLUMN language TEXT NOT NULL DEFAULT 'ja';
CREATE INDEX study_sessions_user_lang ON study_sessions(user_id, language, ended_at);

-- German decks are separate from the Japanese ones (the store core takes one decks table
-- per language), so a "Vocabulary" deck can exist in both languages.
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
  -- identity "article|foldDe(lemma)" (keeps der See / die See and das Essen / essen apart).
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
  created_at        INTEGER NOT NULL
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
