-- "Seen in a lesson" marks: session_end's `seen` records that a note came up in a lesson
-- without rating it (no review, no nudge, schedule untouched). One row per note and session
-- (the latest time wins), so the log stays small and auditable. Shared by every language like
-- card_nudges: note_id points into that language's notes table, so there is no foreign key.
-- Additive only.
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
