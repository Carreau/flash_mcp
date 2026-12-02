export type ArGender = "m" | "f";

export interface ArNote {
  /** The word as the teacher wrote it, with or without harakat: "كِتَاب", "كَتَبَ". */
  lemma: string;
  /** noun | verb | adjective | ... */
  pos?: string | null;
  /** Nouns (and adjectives): grammatical gender. */
  gender?: ArGender | null;
  /** "كُتُب" (often a broken plural); "–" when the word has no plural; null when not given. */
  plural?: string | null;
  /** Verbs: the present (imperfect) form, "يَكْتُبُ". */
  present?: string | null;
  /** Root letters, "ك ت ب". */
  root?: string | null;
  /** Latin transliteration, "kitāb". */
  translit?: string | null;
  /** English gloss; "," / ";" separate alternatives, (…) are explanations. */
  meaning: string;
  extra?: { alt_meanings?: string[]; example?: string } | null;
}

export interface ParsedEntryAr {
  lemma: string;
  pos?: string;
  gender?: ArGender;
  plural?: string;
  present?: string;
  root?: string;
  translit?: string;
  example?: string;
  /** Further entries found after a ";" (never nested further). */
  related: ParsedEntryAr[];
  /** Everything that was guessed or dropped. Only set on the top-level entry. */
  warnings: string[];
}

export interface AnswerPartAr {
  name: "word" | "plural" | "present";
  accept: string[];
}

export interface VerdictAr {
  correct: boolean;
  /** Not right, but only the plural / present was off, a near miss, or a transliterated answer. */
  close: boolean;
  warnings: string[];
  parts?: { word?: boolean; plural?: boolean; present?: boolean };
}
