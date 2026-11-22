-- Teacher nudges: schedule changes that are not reviews (a word used well or badly in a
-- sentence, a card to bring forward, suspend or reset). Shared by every language; card_id
-- points into that language's cards table, so there is no foreign key on it.
-- Additive only.
CREATE TABLE card_nudges (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language    TEXT NOT NULL,
  card_id     TEXT NOT NULL,
  action      TEXT NOT NULL,   -- later | sooner | due | suspend | unsuspend | reset
  weight      REAL,            -- later: share of a "good" review's gain (0..1)
  reason      TEXT,
  before      TEXT,            -- JSON: due, stability, state, suspended before the nudge
  after       TEXT,            -- JSON: the same after it
  created_at  INTEGER NOT NULL
);
CREATE INDEX card_nudges_card ON card_nudges(user_id, card_id, created_at);
