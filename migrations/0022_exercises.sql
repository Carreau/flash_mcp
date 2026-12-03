-- Exercises done in a lesson (teacher request of 3 Dec 2026): the log of what was asked and how it
-- went, so a prompt is never reused and a lesson log can be rebuilt. Shared by all languages (language
-- column, like teach_items); written by session_end, searched with teaching_items.
CREATE TABLE exercises (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  prompt      TEXT NOT NULL,         -- in the language studied (furigana markup allowed)
  prompt_key  TEXT NOT NULL,         -- prompt without markup, spaces or punctuation, NFKC, lower case
  prompt_en   TEXT,                  -- the same prompt in the meaning language
  answer      TEXT,                  -- what the learner said or typed
  expected    TEXT,                  -- a model answer
  result      TEXT NOT NULL,         -- right | right_after_hint | wrong | unprompted | typed | with_screen
  hint_step   INTEGER NOT NULL DEFAULT 0,
  by_ear      INTEGER NOT NULL DEFAULT 1,
  item_ids    TEXT,                  -- JSON array of teach_items ids it exercised
  note        TEXT,
  at          INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX exercises_key ON exercises(user_id, language, prompt_key);
CREATE INDEX exercises_at ON exercises(user_id, language, at);
