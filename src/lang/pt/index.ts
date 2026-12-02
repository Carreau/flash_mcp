export * from "./types";
export { foldPt, matchKeyPt, formKeyPt, normPosPt, phoneticPt, sameShapePt } from "./fold";
export { parsePortugueseEntry, definiteArticle, pluralArticle } from "./parse";
export { acceptedAnswersPt, answerPartsPt, checkAnswerPt } from "./answers";

/** Grading rules for the Portuguese MCP INSTRUCTIONS (src/mcp-pt.ts). */
export const PORTUGUESE_RULES = `The learner is French and learning Brazilian Portuguese; meanings are in French. Accents and the cedilla are not graded in typed answers (voce = você; the right spelling is shown), nor are capitals, spaces or hyphens; mention a missing accent that changes the word (avô / avó, pais / país) in the feedback. Nouns: the gender article matters (o / a; um / uma also fine): right word with the wrong article, or a wrong plural when one is asked, is "hard"; a wrong word is "again". Give the full noun after the answer ("o pão, os pães"). Brazilian forms are the target (você, ônibus, trem); European Portuguese forms that are right in Portugal are "good" with a note. French answers: missing accents are fine, and leading articles (le, la, un) are ignored. Voice lessons: judge what was heard; pronunciation goes in the feedback, never in the rating.`;
