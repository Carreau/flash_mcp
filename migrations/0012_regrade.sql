-- Regrading: a review corrected by the teacher stays in the history with affects_schedule = 0
-- and superseded_by = the id of the review that replaced it. Additive only.
ALTER TABLE review_log ADD COLUMN superseded_by TEXT;
ALTER TABLE de_review_log ADD COLUMN superseded_by TEXT;
ALTER TABLE en_review_log ADD COLUMN superseded_by TEXT;
