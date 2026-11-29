-- Easy pushes siblings forward: a scheduling review rated Easy moves the note's other cards
-- forward with a 'later' nudge (reason "sibling rated easy (<direction>)").
-- review_id: the <lang>review_log row of the Easy review behind a sibling push (or, for an
--   'undo' row, of the review that replaced it when it was regraded away from Easy).
-- undo: JSON {before, initial_state, after} of a sibling push; regrading the Easy review away
--   restores `before` / `initial_state` when the card still has the `after` schedule.
ALTER TABLE card_nudges ADD COLUMN review_id TEXT;
ALTER TABLE card_nudges ADD COLUMN undo TEXT;
CREATE INDEX card_nudges_review ON card_nudges(review_id) WHERE review_id IS NOT NULL;
