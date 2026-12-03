import { z } from "zod";
import { PT_ASK_MODES, PT_BASIC_DIRECTIONS, PT_DIRECTIONS, PT_WORD_DIRECTIONS, type StorePt } from "./db/store-pt";
import { PORTUGUESE_RULES } from "./lang/pt";
import { DEFAULT_TZ } from "./mcp";
import { makeWordConnector, short, text } from "./mcp-word";

// Brazilian Portuguese connector (/mcp/pt) for a French-speaking learner: the Portuguese store
// (pt_* tables) with tools shaped like the German connector's (gender article + plural). Meanings are French.
// Own INSTRUCTIONS and tools_hash. Tools: src/mcp-word.ts.

const article = z
  .enum(["o", "a", "os", "as"])
  .nullish()
  .describe("Gender article: o / a; os / as only for plural-only nouns (os óculos)");

const INSTRUCTIONS = `Brazilian Portuguese flashcards with spaced repetition (FSRS). The learner is a French native; you are their Portuguese teacher and may speak French. Meanings are stored and answered in French. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) writes everything in ONE atomic batch: reviews, add_words / add_basic, nudges, seen, and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" and "fuzzy" (matched by sound only) in every result.
2. Show only the prompt's "show" face; reveal the answer, after_answer (full form, trap, notes, example) only AFTER the learner answered.
3. Rate honestly: again = not recalled, hard = with effort or a wrong article / plural, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not reviews: send nudges (used well / badly) or seen (just met in the lesson).
4. Nouns: the gender article matters (o / a; right word, wrong article = hard), and the plural when the note has one. meaning>pt prompts carry parts (article, word, plural?): send them with the rating, e.g. {article: false}. Accents and ç, capitals, spaces and hyphens are never graded (point out an accent that changes the word: avô / avó). Brazilian forms are the target. French answers: accents and leading articles are ignored. Voice: judge what was heard; pronunciation goes in feedback, never in the rating.
5. If server_version / tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: word notes: lemma (no article), article (o / a; os / as for plural-only nouns), plural ("os pães"; "–" none; give it for irregular plurals), pos, verb_forms (irregular verbs), meaning (French); directions pt>meaning and meaning>pt. Identity = article + lemma for nouns (o capital ≠ a capital), else lemma + pos. lemma also takes raw text ("o pão, os pães", "o ônibus, inv.", "o gato, -s"). Phrases: pos "phrase" (needed for ones starting with o / a, e.g. "a partir de"). Sentences: basic notes, Portuguese front → French back. Decks are named exactly and created on first use: call list_decks and reuse names. One topic tag per word note (topic:food) feeds session_start topics.
Naming cards: reviews and nudges take card_id or content ({lemma, article?, direction}, {front}, {front_contains} / {back_contains}); seen takes words (or plain strings). An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (lemma, article, direction, rating, rough time, parts), words used or met, new words and failed sentences; send them in one session_end.
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

const pt = await makeWordConnector<StorePt>({
  code: "pt",
  language: "Portuguese",
  meaningLanguage: "French",
  instructions: INSTRUCTIONS,
  rules: PORTUGUESE_RULES,
  directions: PT_DIRECTIONS,
  wordDirections: PT_WORD_DIRECTIONS,
  basicDirections: PT_BASIC_DIRECTIONS,
  askModes: PT_ASK_MODES,
  idField: "lemma",
  parts: z
    .object({ article: z.boolean().optional(), word: z.boolean().optional(), plural: z.boolean().optional() })
    .nullish()
    .describe("Per-part result of a noun answer, e.g. {article: false} (word right, article wrong → rating hard)"),
  onConflict:
    "Existing word: same article + lemma; with no article given, the note with the same lemma (accents count when given: está is not esta; an accentless form matches either, so give pos for short words like esta / está, e / é, por / pôr) and, when both have one, the same pos (canto noun vs canto verb); several → ambiguous with candidates. Conflicts report matched (the note) and reason. Then: skip (default); update (meaning and given fields set, extra/tags merged); merge (switch on directions, merge tags, fill empty notes/trap/plural/verb_forms). Schedules are kept.",
  trap: "Short pitfall shown AFTER the answer, e.g. 'esquisito = bizarre, pas exquis'",
  nudge: {
    lemma: short().optional().describe("Word, matched like a session_end review"),
    article,
    pos: short().nullish().describe("Tells apart homographs without an article"),
  },
  wordFields: {
    lemma: short().describe(
      "Without article: 'gato'. Raw teacher text is parsed: 'o pão, os pães', 'o gato, -s', 'uma mesa', 'fazer (fiz, feito)'",
    ),
    article,
    plural: short()
      .nullish()
      .describe(
        "'os pães' (or 'pães'); '–' = no plural. Give it for irregular plurals (-ão, -l, -m…); when given, meaning>pt also asks it",
      ),
    pos: short()
      .nullish()
      .describe(
        "noun | verb | adjective | adverb | preposition | possessive | phrase | ... (adv → adverb). Tells apart words without an article (como verb / como adverb)",
      ),
    verb_forms: short().nullish().describe("Irregular verbs, free text, e.g. 'eu faço, ele fez, feito'"),
    meaning: text().describe("French; separate alternatives with , ; or /"),
  },
  noteEdit: {
    lemma: short().optional(),
    article,
    plural: short().nullish(),
    pos: short().nullish(),
    verb_forms: short().nullish(),
  },
  review: {
    lemma: short().optional(),
    article,
    plural: short().nullish().describe("Only used when the word is created"),
    pos: short()
      .nullish()
      .describe(
        "Tells apart homographs without an article (como verb / como adverb); also used when the word is created",
      ),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  reviewMatch:
    "word {lemma, article?, direction, rating, parts?} (folded match: accents, ç and case ignored; article/deck/meaning narrow; no exact match → same sound, flagged fuzzy)",
  seen: {
    lemma: short(),
    article,
    pos: short().nullish().describe("Narrows homographs without an article"),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  seenString: 'A plain string is a lemma (an article in it counts, e.g. "a capital").',
  addWords:
    "Add Portuguese words (nouns with gender article and plural, verbs, adjectives, phrases). Fields given explicitly win over what is parsed from raw text in lemma. Returns status per word and parse warnings.",
  bulkColumns: "lemma, article, plural, pos, verb_forms",
  bulkEntry: "'o pão, os pães'",
  bulk: {
    lemma: short().nullish(),
    article,
    plural: short().nullish(),
    pos: short().nullish(),
    verb_forms: short().nullish(),
  },
  lookup:
    "Check which words exist (up to 500). Matched on the folded lemma (accents, ç and case ignored: voce finds você); article, pos and meaning narrow; no exact match → same sound returned with fuzzy: true. " +
    "Per word: found, note_id, lemma, article, pos, deck, directions (active cards), trap; verbose: true gives plural, meaning and cards (direction, state, last rating, next due, lapses) instead. Several hits → ambiguous with candidates (with pos).",
  lookupWord: {
    lemma: short(),
    article,
    pos: short().nullish().describe("Narrows homographs without an article (como verb / como adverb)"),
    meaning: text().nullish(),
  },
  searchFields: "lemma, meaning, plural, front, back, notes",
  identityFields: "lemma/article",
  dueShow: "(pt = 'o gato', meaning, front, back),",
  dueParts:
    "meaning>pt noun asks carry parts (article, word, plural) with accept lists. after_answer {full, trap, notes, example?, feedback?}: only AFTER the answer.",
  rateParts: "noun part results",
});

export const TOOLS_HASH_PT = pt.toolsHash;
export const SERVER_VERSION_PT = pt.serverVersion;
export const buildServerPt = pt.build;

/** For tests: the Portuguese instructions text. */
export const INSTRUCTIONS_PT = INSTRUCTIONS;
