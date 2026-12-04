-- How the question reached the learner (owner, 4 Dec 2026), sent by the review page: 'heard' (played,
-- text hidden), 'read', or 'both'. NULL: not known (older answers, lessons; a voice lesson's reviews are
-- those of a study session of kind 'voice'). Listening shares the card's schedule for now: with this,
-- it can get its own later by replaying the answers of each kind.
ALTER TABLE review_log ADD COLUMN asked_via TEXT;
ALTER TABLE pending_answers ADD COLUMN asked_via TEXT;
ALTER TABLE de_review_log ADD COLUMN asked_via TEXT;
ALTER TABLE de_pending_answers ADD COLUMN asked_via TEXT;
ALTER TABLE en_review_log ADD COLUMN asked_via TEXT;
ALTER TABLE en_pending_answers ADD COLUMN asked_via TEXT;
ALTER TABLE pt_review_log ADD COLUMN asked_via TEXT;
ALTER TABLE pt_pending_answers ADD COLUMN asked_via TEXT;
ALTER TABLE ar_review_log ADD COLUMN asked_via TEXT;
ALTER TABLE ar_pending_answers ADD COLUMN asked_via TEXT;
