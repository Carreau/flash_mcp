// Folding German text for comparison: case, spacing and umlaut spelling don't matter.

const ARTICLE = /^(der|die|das)\s+/;

export function foldDe(s: string): string {
  return s
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/[ßẞ]/g, "ss");
}

/** foldDe without a leading article: "Der Schlüssel" → "schluessel". */
export function matchKeyDe(lemma: string): string {
  return foldDe(lemma).replace(ARTICLE, "");
}

/** Keeps "der See" / "die See" and "das Essen" / "essen" apart. */
export function formKeyDe(article: string | null | undefined, lemma: string): string {
  return `${article ?? ""}|${foldDe(lemma)}`;
}
