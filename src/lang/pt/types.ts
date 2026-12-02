export type PtArticle = "o" | "a" | "os" | "as";

export interface PtNote {
  /** Without article: "gato", "mão", "sentar-se". */
  lemma: string;
  /** Gender article: o / a; os / as for plural-only nouns (os óculos). */
  article?: PtArticle | null;
  /** "os gatos"; "–" when the word has no plural; null when not given. */
  plural?: string | null;
  pos?: string | null;
  /** Irregular verbs: "eu faço, ele fez, feito". */
  verb_forms?: string | null;
  /** French gloss; "," / ";" / "/" separate alternatives, (…) are explanations. */
  meaning: string;
  extra?: { alt_meanings?: string[]; example?: string } | null;
}

export interface ParsedEntryPt {
  lemma: string;
  article?: PtArticle;
  plural?: string;
  pos?: string;
  verb_forms?: string;
  example?: string;
  /** Further entries found after a ";" (never nested further). */
  related: ParsedEntryPt[];
  /** Everything that was guessed or dropped. Only set on the top-level entry. */
  warnings: string[];
}

export interface AnswerPartPt {
  name: "article" | "word" | "plural";
  accept: string[];
}

export interface VerdictPt {
  correct: boolean;
  /** Not right, but only the article/plural was off, or a near-miss spelling under strict. */
  close: boolean;
  warnings: string[];
  parts?: { article?: boolean; word?: boolean; plural?: boolean };
}

export type CheckOptsPt = { spelling: "strict" | "lenient"; parts?: AnswerPartPt[] };
