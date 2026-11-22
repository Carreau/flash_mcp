-- German identity (2026-11-22): words without an article are told apart by pos, so
-- "sein" (verb) and "sein" (possessive) can both exist. Normalise pos like normPosDe
-- (src/lang/de/fold.ts) and rebuild form_key for article-less words as "|pos|folded lemma"
-- (it was "|folded lemma", so the folded lemma is form_key without its first character).
-- Only key columns change; no row is removed.
UPDATE de_notes SET pos = NULLIF(CASE lower(trim(replace(pos, '.', '')))
      WHEN 'n' THEN 'noun'
      WHEN 'noun' THEN 'noun'
      WHEN 'substantiv' THEN 'noun'
      WHEN 'nomen' THEN 'noun'
      WHEN 'v' THEN 'verb'
      WHEN 'verb' THEN 'verb'
      WHEN 'adj' THEN 'adjective'
      WHEN 'adjective' THEN 'adjective'
      WHEN 'adjektiv' THEN 'adjective'
      WHEN 'adv' THEN 'adverb'
      WHEN 'adverb' THEN 'adverb'
      WHEN 'prep' THEN 'preposition'
      WHEN 'preposition' THEN 'preposition'
      WHEN 'präp' THEN 'preposition'
      WHEN 'präposition' THEN 'preposition'
      WHEN 'conj' THEN 'conjunction'
      WHEN 'conjunction' THEN 'conjunction'
      WHEN 'konj' THEN 'conjunction'
      WHEN 'konjunktion' THEN 'conjunction'
      WHEN 'pron' THEN 'pronoun'
      WHEN 'pronoun' THEN 'pronoun'
      WHEN 'pronomen' THEN 'pronoun'
      WHEN 'poss' THEN 'possessive'
      WHEN 'possessive' THEN 'possessive'
      WHEN 'interj' THEN 'interjection'
      WHEN 'interjection' THEN 'interjection'
      WHEN 'num' THEN 'numeral'
      WHEN 'numeral' THEN 'numeral'
      WHEN 'part' THEN 'particle'
      WHEN 'particle' THEN 'particle'
      WHEN 'partikel' THEN 'particle'
      WHEN 'det' THEN 'determiner'
      WHEN 'determiner' THEN 'determiner'
      WHEN 'art' THEN 'article'
      WHEN 'article' THEN 'article'
      WHEN 'phr' THEN 'phrase'
      WHEN 'phrase' THEN 'phrase'
      WHEN 'expr' THEN 'phrase'
      WHEN 'expression' THEN 'phrase'
      WHEN 'wendung' THEN 'phrase'
      ELSE lower(trim(replace(pos, '.', ''))) END, '') -- allow-destructive: normalises pos values in place (adv -> adverb), no data lost
  WHERE pos IS NOT NULL;
UPDATE de_notes SET form_key = '|' || COALESCE(pos, '') || '|' || substr(form_key, 2) -- allow-destructive: rebuilds the identity key of article-less words from columns kept in the row
  WHERE type = 'word' AND article IS NULL AND form_key LIKE '|%';
