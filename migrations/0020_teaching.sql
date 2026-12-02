-- Teaching state kept by the teacher agent (plan.md, "Teacher requests of 2026-12-02", item 1):
-- teachable points that are not one word card, how each went per exercise, and the next lesson's
-- plan. Shared by all languages (language column, like study_sessions); written by session_end in
-- the same batch as the reviews, returned by session_start.

-- A teachable point: a grammar pattern, a particle rule, a lesson phrase, a listening skill.
-- id is the teacher's own slug ("i-adj-past"), unique per user and language.
CREATE TABLE teach_items (
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language          TEXT NOT NULL,
  id                TEXT NOT NULL,
  kind              TEXT NOT NULL,   -- grammar | phrase_em | phrase_teacher | listening | word_check
  title             TEXT NOT NULL,
  rule              TEXT,            -- one line
  examples          TEXT,            -- JSON array of strings (furigana markup allowed)
  status            TEXT NOT NULL DEFAULT 'new', -- new | queue | confirm_once | solid | first_slip | demoted
  priority          INTEGER NOT NULL DEFAULT 0,  -- higher first
  next_action       TEXT,            -- one line
  note_ids          TEXT,            -- JSON array of linked note ids (cards are not created or rescheduled)
  tags              TEXT,            -- JSON array; "red-thread" marks the phrases checked every lesson
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  status_changed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, language, id)
);

-- One result per item per exercise.
CREATE TABLE teach_item_results (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  item_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  result      TEXT NOT NULL,         -- right | right_after_hint | wrong | unprompted | typed | with_screen
  hint_step   INTEGER NOT NULL DEFAULT 0, -- 0 to 4
  by_ear      INTEGER NOT NULL DEFAULT 1,
  first_try   INTEGER NOT NULL DEFAULT 1,
  note        TEXT,
  at          INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX teach_item_results_item ON teach_item_results(user_id, language, item_id, at);
CREATE INDEX teach_item_results_session ON teach_item_results(session_id);

-- The next-session plan written at session_end; the latest one is the current plan.
CREATE TABLE teach_plans (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  scene       TEXT,
  steps       TEXT NOT NULL,         -- JSON array of {text, item_ids?, short_session?}
  notes       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX teach_plans_latest ON teach_plans(user_id, language, created_at);
CREATE INDEX teach_plans_session ON teach_plans(session_id);
