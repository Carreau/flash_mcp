// Folding Brazilian Portuguese text for comparison. Case and spacing never matter. Accents:
// - lookup and typed answers ignore them ("voce" finds "você");
// - nouns: the identity is article + accent-free lemma ("o pao" is "o pão"; accent-only pairs
//   differ by article: o avô / a avó, os pais / o país);
// - other words keep accents in the identity (esta / está, e / é, por / pôr are different words).

const ARTICLE = /^(o|a|os|as|um|uma|uns|umas)\s+/;

/** Lowercase, NFC, single spaces, straight apostrophes. Accents kept. */
export function foldPt(s: string): string {
  return s
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/[‘’‛ʼ]/g, "'");
}

/** Without accents or cedilla: "Ação" → "acao". */
export function stripAccentsPt(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").normalize("NFC");
}

/** foldPt without accents and without a leading article: "A Mão" → "mao". */
export function matchKeyPt(lemma: string): string {
  return stripAccentsPt(foldPt(lemma)).replace(ARTICLE, "");
}

/**
 * Identity of a Portuguese word: article + accent-free lemma for nouns ("o capital" / "a capital"),
 * else "|pos|lemma" with accents (esta / está) so homographs with another part of speech stay apart.
 */
export function formKeyPt(article: string | null | undefined, lemma: string, pos?: string | null): string {
  return article ? `${article}|${stripAccentsPt(foldPt(lemma))}` : `|${pos ?? ""}|${foldPt(lemma)}`;
}

/**
 * Same written shape for identity without an article: the same accents, or a given form typed
 * without any accent (voice transcripts, "voce" for "você"). "está" is never "esta".
 */
export function sameShapePt(stored: string, given: string): boolean {
  const g = foldPt(given);
  return g === stripAccentsPt(g) || foldPt(stored) === g;
}

const POS_PT: Record<string, string> = {
  n: "noun",
  noun: "noun",
  s: "noun",
  subst: "noun",
  substantivo: "noun",
  nom: "noun",
  nome: "noun",
  v: "verb",
  verb: "verb",
  verbo: "verb",
  verbe: "verb",
  adj: "adjective",
  adjective: "adjective",
  adjetivo: "adjective",
  adjectif: "adjective",
  adv: "adverb",
  adverb: "adverb",
  advérbio: "adverb",
  adverbio: "adverb",
  adverbe: "adverb",
  prep: "preposition",
  preposition: "preposition",
  preposição: "preposition",
  conj: "conjunction",
  conjunction: "conjunction",
  conjunção: "conjunction",
  pron: "pronoun",
  pronoun: "pronoun",
  pronome: "pronoun",
  interj: "interjection",
  interjection: "interjection",
  num: "numeral",
  numeral: "numeral",
  det: "determiner",
  determiner: "determiner",
  art: "article",
  article: "article",
  phr: "phrase",
  phrase: "phrase",
  expr: "phrase",
  expression: "phrase",
  expressão: "phrase",
};
/** "adj." / "Adjetivo" → "adjective"; unknown values lowercased (dots and spaces trimmed). */
export function normPosPt(p: string | null | undefined): string | null {
  const v = (p ?? "").normalize("NFC").toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  if (!v) return null;
  return POS_PT[v] ?? v;
}

/**
 * Compact Brazilian Portuguese phonetic key: ç/ss/sc(e,i)/c(e,i)/z → s, qu/c/q → k, gu(e,i) → g,
 * g(e,i)/j → j, ch/x → 1, lh → 2, nh → 3, rr → 4, silent h, w → v, y → i; vowels dropped after
 * the first letter, repeats collapsed. Only used with a small edit distance.
 */
export function phoneticPt(s: string): string {
  let w = s.normalize("NFC").toLowerCase().replace(/ç/g, "s");
  w = stripAccentsPt(w).replace(/[^a-z]/g, "");
  if (!w) return "";
  w = w
    .replace(/rr/g, "4")
    .replace(/ch/g, "1")
    .replace(/lh/g, "2")
    .replace(/nh/g, "3")
    .replace(/x/g, "1")
    .replace(/[sx]c(?=[ei])/g, "s")
    .replace(/qu(?=[ei])/g, "k")
    .replace(/gu(?=[ei])/g, "g")
    .replace(/c(?=[ei])/g, "s")
    .replace(/[cq]/g, "k")
    .replace(/g(?=[ei])/g, "j")
    .replace(/z/g, "s")
    .replace(/h/g, "")
    .replace(/w/g, "v")
    .replace(/y/g, "i");
  if (!w) return "";
  const head = /^[aeiou]/.test(w) ? "A" : w[0]!;
  const tail = w.slice(1).replace(/[aeiou]/g, "");
  return (head + tail).replace(/(.)\1+/g, "$1").toUpperCase();
}
