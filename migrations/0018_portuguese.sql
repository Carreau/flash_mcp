-- Brazilian Portuguese (pt): pt_* tables for a French-speaking learner (meanings are French).
-- Same shape as the de_* tables (word + gender article + plural); see docs/store-core.md
-- "Word languages". Sessions, nudges and seen marks use the shared tables with language 'pt'.

CREATE TABLE pt_decks (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  description         TEXT,
  -- JSON array of directions new word notes get; NULL = pt>meaning + meaning>pt.
  default_directions  TEXT,
  -- JSON array of directions new basic notes get; NULL = front>back.
  basic_directions    TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (user_id, name)
);

CREATE TABLE pt_notes (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deck_id             TEXT NOT NULL REFERENCES pt_decks(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK (type IN ('word', 'basic')),
  -- word: without article ("gato", "mão", "sentar-se")
  lemma               TEXT,
  -- lookup keys, computed by the app: matchKeyPt(lemma) (lowercase, no accents, no article);
  -- a Portuguese phonetic key of it; identity form_key: "article|lemma" (lowercase, no accents)
  -- for nouns (keeps o capital / a capital apart; "o pao" is "o pão"), "|pos|lemma" without one.
  lemma_fold          TEXT,
  lemma_phon          TEXT,
  form_key            TEXT,
  article             TEXT CHECK (article IN ('o', 'a', 'os', 'as')),
  plural              TEXT,           -- "os gatos"; "–" = no plural; NULL = not given
  pos                 TEXT,           -- noun | verb | adjective | adverb | phrase | ...
  verb_forms          TEXT,           -- irregular verbs: "eu faço, ele fez, feito"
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
  CHECK (type = 'basic' OR (lemma IS NOT NULL AND form_key IS NOT NULL))
);
CREATE INDEX pt_notes_user_deck ON pt_notes(user_id, deck_id);
CREATE UNIQUE INDEX pt_notes_word_form ON pt_notes(user_id, form_key) WHERE type = 'word';
CREATE INDEX pt_notes_fold ON pt_notes(user_id, lemma_fold);
CREATE INDEX pt_notes_phon ON pt_notes(user_id, lemma_phon);
CREATE UNIQUE INDEX pt_notes_external ON pt_notes(user_id, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE pt_note_tags (
  note_id  TEXT NOT NULL REFERENCES pt_notes(id) ON DELETE CASCADE,
  tag      TEXT NOT NULL,
  PRIMARY KEY (note_id, tag)
);
CREATE INDEX pt_note_tags_tag ON pt_note_tags(tag);

CREATE TABLE pt_cards (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id         TEXT NOT NULL REFERENCES pt_notes(id) ON DELETE CASCADE,
  direction       TEXT NOT NULL CHECK (direction IN ('pt>meaning', 'meaning>pt', 'front>back', 'back>front')),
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
CREATE INDEX pt_cards_user_due ON pt_cards(user_id, suspended, due);

CREATE TABLE pt_review_log (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id           TEXT NOT NULL REFERENCES pt_cards(id) ON DELETE CASCADE,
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
CREATE INDEX pt_review_log_card ON pt_review_log(card_id, reviewed_at);
CREATE INDEX pt_review_log_user_time ON pt_review_log(user_id, reviewed_at);
CREATE INDEX pt_review_log_session ON pt_review_log(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX pt_review_log_feedback ON pt_review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL;

CREATE TABLE pt_pending_answers (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id      TEXT NOT NULL REFERENCES pt_cards(id) ON DELETE CASCADE,
  answer       TEXT,
  answered_at  INTEGER NOT NULL,
  source       TEXT NOT NULL DEFAULT 'ui',
  created_at   INTEGER NOT NULL,
  graded_at    INTEGER,
  review_id    TEXT
);
CREATE INDEX pt_pending_answers_open ON pt_pending_answers(user_id, graded_at);
CREATE INDEX pt_pending_answers_card ON pt_pending_answers(card_id);
