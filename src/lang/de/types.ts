export type DeArticle = "der" | "die" | "das";

export interface DeNote {
  lemma: string;
  article?: DeArticle | null;
  /** "die Schlüssel"; "–" when the word has no plural. */
  plural?: string | null;
  /** noun | verb | adj | adv | phrase | … */
  pos?: string | null;
  /** "er backt, hat gebacken" */
  verb_forms?: string | null;
  /** "auf|stehen" */
  separable?: string | null;
  /** English gloss; "," / ";" separate alternatives, (…) are explanations. */
  meaning: string;
  extra?: { alt_meanings?: string[]; example?: string };
}

export interface ParsedEntryDe {
  lemma: string;
  article?: DeArticle;
  plural?: string;
  pos?: string;
  verb_forms?: string;
  separable?: string;
  extra_meaning_hint?: string;
  example?: string;
  /** Further entries found after a ";" (e.g. a phrase using the word). Never nested further. */
  related: ParsedEntryDe[];
  /** Everything that was guessed or dropped. Only set on the top-level entry. */
  warnings: string[];
}

export interface AnswerPartDe {
  name: "article" | "word" | "plural";
  accept: string[];
}

export interface VerdictDe {
  correct: boolean;
  /** Not right, but only the article/plural was off, or a near-miss spelling under strict. */
  close: boolean;
  warnings: string[];
  /** Per-part result for noun answers (only the parts that were asked). */
  parts?: { article?: boolean; word?: boolean; plural?: boolean };
}
