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

/**
 * Identity of a German word: article + folded lemma for nouns ("der See" / "die See"), else
 * "|pos|lemma" so homographs with another part of speech stay apart (sein verb / sein possessive).
 */
export function formKeyDe(article: string | null | undefined, lemma: string, pos?: string | null): string {
  return article ? `${article}|${foldDe(lemma)}` : `|${pos ?? ""}|${foldDe(lemma)}`;
}

const POS_DE: Record<string, string> = {
  n: "noun",
  noun: "noun",
  substantiv: "noun",
  nomen: "noun",
  v: "verb",
  verb: "verb",
  adj: "adjective",
  adjective: "adjective",
  adjektiv: "adjective",
  adv: "adverb",
  adverb: "adverb",
  prep: "preposition",
  preposition: "preposition",
  präp: "preposition",
  präposition: "preposition",
  conj: "conjunction",
  conjunction: "conjunction",
  konj: "conjunction",
  konjunktion: "conjunction",
  pron: "pronoun",
  pronoun: "pronoun",
  pronomen: "pronoun",
  poss: "possessive",
  possessive: "possessive",
  interj: "interjection",
  interjection: "interjection",
  num: "numeral",
  numeral: "numeral",
  part: "particle",
  particle: "particle",
  partikel: "particle",
  det: "determiner",
  determiner: "determiner",
  art: "article",
  article: "article",
  phr: "phrase",
  phrase: "phrase",
  expr: "phrase",
  expression: "phrase",
  wendung: "phrase",
};
/** "adv" / "Adverb" / "adv." → "adverb"; unknown values lowercased (dots and spaces trimmed). */
export function normPosDe(p: string | null | undefined): string | null {
  const v = (p ?? "").toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  if (!v) return null;
  return POS_DE[v] ?? v;
}

/** German writes nouns with a capital: "morgen" (adverb) is not "Morgen" (noun). */
export function sameCaseDe(a: string, b: string): boolean {
  const cap = (s: string) => {
    const c = s.trim().charAt(0);
    return c !== c.toLowerCase();
  };
  return cap(a) === cap(b);
}
