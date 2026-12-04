-- Staged directions: days a word's recognition must hold before its other directions open, per deck.
-- JSON {production?, kanji?}; NULL or a missing key: the default (STAGE_DAYS in src/db/schema.ts).
ALTER TABLE decks ADD COLUMN stage_days TEXT;
ALTER TABLE de_decks ADD COLUMN stage_days TEXT;
ALTER TABLE en_decks ADD COLUMN stage_days TEXT;
ALTER TABLE pt_decks ADD COLUMN stage_days TEXT;
ALTER TABLE ar_decks ADD COLUMN stage_days TEXT;
