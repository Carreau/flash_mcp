-- The teacher's own memory: a short note on each lesson (what was covered, what went wrong)
-- and what to do next, written by session_end and returned by the next session_start.
-- Additive only.
ALTER TABLE study_sessions ADD COLUMN lesson_note TEXT;
ALTER TABLE study_sessions ADD COLUMN next_steps TEXT;
