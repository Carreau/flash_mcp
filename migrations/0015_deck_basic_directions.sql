-- Directions new basic (sentence) notes in a deck get: JSON array of "front>back" / "back>front";
-- NULL = front>back only. A note's own directions or reversible: true override it.
ALTER TABLE decks ADD COLUMN basic_directions TEXT;
ALTER TABLE de_decks ADD COLUMN basic_directions TEXT;
ALTER TABLE en_decks ADD COLUMN basic_directions TEXT;
