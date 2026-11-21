export type EnNote = {
  word: string;
  pos?: string | null;
  ipa?: string | null;
  /** "went, gone" (past, past participle) */
  verb_forms?: string | null;
  /** Phrasal verbs: "up" for "give up". */
  particle?: string | null;
  /** Other accepted spellings, e.g. ["color"]. */
  variants?: string[] | null;
  /** French gloss; "," / ";" / "/" separate alternatives, (…) are explanations. */
  meaning: string;
  extra?: { alt_meanings?: string[]; example?: string } | null;
};

export type ParsedEntryEn = {
  word: string;
  pos?: string;
  verb_forms?: string;
  particle?: string;
  variants?: string[];
  example?: string;
  /** Further entries found after a ";" (never nested further). */
  related: ParsedEntryEn[];
  /** Everything that was guessed or dropped. Only set on the top-level entry. */
  warnings: string[];
};

export type AnswerPartEn = { name: "word" | "past" | "participle"; accept: string[] };

export type VerdictEn = {
  correct: boolean;
  /** Not right, but only past/participle was off, or a near-miss spelling under strict. */
  close: boolean;
  warnings: string[];
  /** Per-part result for verb answers (only the parts that were asked). */
  parts?: Record<string, boolean>;
};

export type CheckOptsEn = { spelling: "strict" | "lenient"; parts?: AnswerPartEn[] };
