export * from "./types";
export { foldDe, matchKeyDe, formKeyDe, normPosDe, sameCaseDe } from "./fold";
export { koelnerPhonetik } from "./phonetic";
export { parseGermanEntry, umlautLast } from "./parse";
export { acceptedAnswersDe, answerPartsDe, checkAnswerDe, PLURAL_ONLY, isPluralOnly } from "./answers";

/** Grading rules in the German MCP INSTRUCTIONS (src/mcp-de.ts). */
export const GERMAN_RULES = `Voice lessons: judge by what was heard. Transcript spelling, capital letters and umlauts don't matter; ae/oe/ue/ss are fine for ä/ö/ü/ß, and "Kühlschrank"/"Kühl Schrank" are the same word. Near-miss spellings from speech-to-text are fine when the sound is right.
Article and plural do matter for nouns: a wrong word or a wrong article is "again" (the article is part of the word); only the plural wrong is "hard". Show the trap and notes after the answer, and give the full noun as "der Schlüssel, die Schlüssel".`;
