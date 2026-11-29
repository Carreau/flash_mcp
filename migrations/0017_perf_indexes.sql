-- Feedback inbox and unseen count (every GET /api/<lang>/due asks for the unseen count): a small
-- partial index over the reviews that carry teacher feedback. user_id + feedback_seen_at serve
-- the unseen count and the unseen list (ordered by created_at); the full list sorts the user's
-- few feedback rows instead of walking their whole review log.
CREATE INDEX review_log_feedback ON review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL;
CREATE INDEX de_review_log_feedback ON de_review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL;
CREATE INDEX en_review_log_feedback ON en_review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL;
