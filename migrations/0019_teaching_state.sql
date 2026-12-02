-- session_end append keeps the lesson's own ended_at and records the append's time here.
ALTER TABLE study_sessions ADD COLUMN appended_at INTEGER;

-- Order of new notes in get_due, per deck: NULL = by card due date (≈ oldest first),
-- 'oldest' | 'newest' (note creation time) | 'random' (a fixed shuffle, by note id).
ALTER TABLE decks ADD COLUMN new_order TEXT;
ALTER TABLE de_decks ADD COLUMN new_order TEXT;
ALTER TABLE en_decks ADD COLUMN new_order TEXT;
ALTER TABLE pt_decks ADD COLUMN new_order TEXT;
