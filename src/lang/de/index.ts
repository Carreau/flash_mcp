export * from "./types";
export { foldDe, matchKeyDe, formKeyDe } from "./fold";
export { koelnerPhonetik } from "./phonetic";
export { parseGermanEntry, umlautLast } from "./parse";
export { acceptedAnswersDe, answerPartsDe, checkAnswerDe } from "./answers";
export type { CheckOptsDe } from "./answers";

/** Appended to the MCP INSTRUCTIONS for German decks. */
export const GERMAN_RULES = `German decks: no kana, romaji or IME rules.
Voice lessons: judge by what was heard. Transcript spelling, capital letters and umlauts don't matter; ae/oe/ue/ss are fine for ä/ö/ü/ß, and "Kühlschrank"/"Kühl Schrank" are the same word. Near-miss spellings from speech-to-text are fine when the sound is right.
Article and plural do matter for nouns: right word with the wrong article (or plural) is "hard", not "again"; a wrong word is "again". Show the trap and notes after the answer, and give the full noun as "der Schlüssel, die Schlüssel".`;
