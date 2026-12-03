-- Answer times (owner, 3 Dec 2026), sent by the review page. Only recorded for now, to learn what is
-- "fast" for each learner. NULL: not measured.
--   think_ms   from the prompt to the first key typed (on the card whose answer was typed first)
--   answer_ms  from the prompt to Check / Show answer. Cards asked together share it (same note and
--              reviewed_at): compare it with the length of all their answers.
ALTER TABLE review_log ADD COLUMN think_ms INTEGER;
ALTER TABLE review_log ADD COLUMN answer_ms INTEGER;
ALTER TABLE de_review_log ADD COLUMN think_ms INTEGER;
ALTER TABLE de_review_log ADD COLUMN answer_ms INTEGER;
ALTER TABLE en_review_log ADD COLUMN think_ms INTEGER;
ALTER TABLE en_review_log ADD COLUMN answer_ms INTEGER;
ALTER TABLE pt_review_log ADD COLUMN think_ms INTEGER;
ALTER TABLE pt_review_log ADD COLUMN answer_ms INTEGER;
ALTER TABLE ar_review_log ADD COLUMN think_ms INTEGER;
ALTER TABLE ar_review_log ADD COLUMN answer_ms INTEGER;
