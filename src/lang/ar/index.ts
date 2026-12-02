export * from "./types";
export {
  matchKeyAr,
  formKeyAr,
  normGenderAr,
  normPosAr,
  phoneticAr,
  sameShapeAr,
  stripHarakat,
  translitKey,
} from "./fold";
export { parseArabicEntry, normRootAr } from "./parse";
export { acceptedAnswersAr, answerPartsAr, checkAnswerAr } from "./answers";

/** Grading rules for the Arabic MCP INSTRUCTIONS (src/mcp-ar.ts). */
export const ARABIC_RULES = `The learner speaks English and is learning Modern Standard Arabic; meanings are in English. Harakat (vowel marks) are never required: an answer without them is right; wrong harakat on a right word are pointed out in the feedback, not graded (unless they make another word: عِلْم / عَلَم). Hamza seats (أ إ آ / ا), ة / ه, ى / ي, tatweel, Persian letter shapes (ی ک) and a leading ال are not graded either; mention them in the feedback. Plural (often broken: كِتَاب، كُتُب) and, for verbs, the present (كَتَبَ، يَكْتُبُ) are graded as parts when the note has them: right word with a wrong or missing plural / present is "hard", a wrong word is "again". An answer in Latin letters (transliteration, kitaab) shows the word but not the script: "hard" at best. English answers: leading "to" / "the" / "a" are ignored. Voice lessons: judge what was heard; pronunciation (ع / ء, emphatic letters, long vowels) goes in the feedback, never in the rating.`;
