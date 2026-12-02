-- Modern Standard Arabic (ar): ar_* tables for an English-speaking learner (meanings are English).
-- Same shape as the pt_* tables, with Arabic grammar columns (gender, plural, present, root,
-- transliteration) and no article; see docs/store-core.md "Word languages". Sessions, nudges and
-- seen marks use the shared tables with language 'ar'.

CREATE TABLE ar_decks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT,
  -- JSON array of directions new word notes get; NULL = ar>meaning + meaning>ar.
  default_directions  TEXT,
  -- JSON array of directions new basic notes get; NULL = front>back.
  basic_directions    TEXT,
  -- order of new notes in get_due: NULL (card due date) | 'oldest' | 'newest' | 'random' (see 0019)
  new_order           TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE ar_notes (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id             TEXT NOT NULL REFERENCES ar_decks(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK (type IN ('word', 'basic')),
  -- word: as the teacher wrote it, harakat optional ("كِتَاب", "كَتَبَ", "مَعَ السَّلَامَة")
  lemma               TEXT,
  -- lookup keys, computed by the app: matchKeyAr(lemma) (no harakat, alef variants and hamza
  -- seats folded, ة → ه, ى → ي); an Arabic phonetic key of it; identity form_key:
  -- "pos|letters with harakat" (the app also matches a form without harakat to it).
  lemma_fold          TEXT,
  lemma_phon          TEXT,
  form_key            TEXT,
  pos                 TEXT,           -- noun | verb | adjective | adverb | preposition | phrase | ...
  gender              TEXT CHECK (gender IN ('m', 'f')),
  plural              TEXT,           -- "كُتُب" (often a broken plural); "–" = no plural; NULL = not given
  present             TEXT,           -- verbs: present (imperfect) form, "يَكْتُبُ"
  root                TEXT,           -- root letters, "ك ت ب"
  translit            TEXT,           -- Latin transliteration, "kitāb"
  meaning             TEXT,           -- English gloss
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
CREATE INDEX ar_notes_user_deck ON ar_notes(user_id, deck_id);
CREATE UNIQUE INDEX ar_notes_word_form ON ar_notes(user_id, form_key) WHERE type = 'word';
CREATE INDEX ar_notes_fold ON ar_notes(user_id, lemma_fold);
CREATE INDEX ar_notes_phon ON ar_notes(user_id, lemma_phon);
CREATE UNIQUE INDEX ar_notes_external ON ar_notes(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE ar_note_tags (
  note_id  TEXT NOT NULL REFERENCES ar_notes(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);
CREATE INDEX ar_note_tags_tag ON ar_note_tags(tag);

CREATE TABLE ar_cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id         TEXT NOT NULL REFERENCES ar_notes(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN ('ar>meaning', 'meaning>ar', 'front>back', 'back>front')),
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
CREATE INDEX ar_cards_user_due ON ar_cards(user_id, suspended, due);

CREATE TABLE ar_review_log (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT NOT NULL REFERENCES ar_cards(id) ON DELETE CASCADE,
  rating            INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 4),
  reviewed_at       INTEGER NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('chat', 'lesson', 'self', 'ui')),
  answer            TEXT,
  session_id        TEXT,
  verified          INTEGER NOT NULL DEFAULT 1,
  affects_schedule  INTEGER NOT NULL DEFAULT 1,
  feedback          TEXT,
  feedback_seen_at  INTEGER,
  -- JSON per-part result of an answer, e.g. {"word": true, "plural": false}
  parts             TEXT,
  created_at        INTEGER NOT NULL,
  superseded_by     TEXT
);
CREATE INDEX ar_review_log_card ON ar_review_log(card_id, reviewed_at);
CREATE INDEX ar_review_log_user_time ON ar_review_log(user_id, reviewed_at);
CREATE INDEX ar_review_log_session ON ar_review_log(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX ar_review_log_feedback ON ar_review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL;

CREATE TABLE ar_pending_answers (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id      TEXT NOT NULL REFERENCES ar_cards(id) ON DELETE CASCADE,
  answer       TEXT,
  answered_at  INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ui',
  created_at   INTEGER NOT NULL,
  graded_at    INTEGER,
  review_id    TEXT
);
CREATE INDEX ar_pending_answers_open ON ar_pending_answers(user_id, graded_at);
CREATE INDEX ar_pending_answers_card ON ar_pending_answers(card_id);
