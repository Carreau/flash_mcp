-- Kana-only words created before 2026-11-20 kept kanji>kana / kanji>meaning (and other kanji
-- directions) in enabled_directions as a stored intent, so adding a kanji face later created
-- reading cards. Newer kana-only words don't, and the teacher wants that behaviour everywhere:
-- adding a kanji face shows it and accepts it in answers; reading cards are switched on
-- explicitly with set_directions. These notes have no kanji cards, so no card or review changes.
UPDATE notes SET enabled_directions = (
    SELECT json_group_array(value) FROM json_each(notes.enabled_directions)
    WHERE value NOT LIKE 'kanji>%' AND value NOT LIKE '%>kanji'
  ) -- allow-destructive: drops kanji directions stored on notes without a kanji face (no cards exist for them)
  WHERE type = 'word' AND kanji IS NULL AND enabled_directions LIKE '%kanji%';
