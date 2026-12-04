-- Nudges as events: a card's schedule is rebuilt from its reviews and nudges together, in time order,
-- instead of a nudge replacing the card's starting point (initial_state), which hid reviews saved late.
-- event: JSON {type: later | sooner | due | reset, at, weight?, due?}. NULL: not replayed (suspend and
--   unsuspend, undone sibling pushes, nudges before a set_schedule, and nudges older than this
--   migration, which are already part of the card's initial_state).
-- The undo column (0016) is no longer used.
ALTER TABLE card_nudges ADD COLUMN event TEXT;
