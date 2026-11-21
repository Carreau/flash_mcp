export * from "./types";
export { foldEn, matchKeyEn, formKeyEn } from "./fold";
export { spellingVariantsEn } from "./variants";
export { parseEnglishEntry } from "./parse";
export { meaningPartsFr, normalizeMeaningFr, foldFr } from "./fr";
export { acceptedAnswersEn, answerPartsEn, checkAnswerEn } from "./answers";

/** Grading rules for the English MCP INSTRUCTIONS. */
export const ENGLISH_RULES = `The learner is French and learning English; meanings are in French. Spelling matters in typed answers, but UK and US spellings (colour/color, organise/organize) are both right. Capital letters are ignored, except that "I" and proper nouns are not graded. Irregular verbs are graded as parts (base, past, past participle): right base with a wrong or missing past or participle is "hard", a wrong base is "again". Phrasal verbs: the particle matters ("give up" is not "give in"), and "give it up" is fine. French answers: missing accents are fine, and leading articles (le, la, un) are ignored. Voice lessons: judge what was heard; transcript spelling and capitals don't matter. Pronunciation remarks go in the feedback, never in the rating.`;
