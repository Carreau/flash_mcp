import { z } from "zod";
import { AR_ASK_MODES, AR_BASIC_DIRECTIONS, AR_DIRECTIONS, AR_WORD_DIRECTIONS, type StoreAr } from "./db/store-ar";
import { ARABIC_RULES } from "./lang/ar";
import { DEFAULT_TZ } from "./mcp";
import { makeWordConnector, short, text } from "./mcp-word";

// Modern Standard Arabic connector (/mcp/ar) for an English-speaking learner: the Arabic store
// (ar_* tables) with tools shaped like the Portuguese connector's (no article: pos, gender, plural,
// present, root, transliteration). Meanings are English.
// Own INSTRUCTIONS and tools_hash. Tools: src/mcp-word.ts.

const gender = z.enum(["m", "f"]).nullish().describe("Nouns (and adjectives): grammatical gender");
const created = "Only used when the word is created";

const INSTRUCTIONS = `Modern Standard Arabic flashcards with spaced repetition (FSRS). The learner speaks English; you are their Arabic teacher. Meanings are stored and answered in English. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) writes everything in ONE atomic batch: reviews, add_words / add_basic, nudges, seen, and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" and "fuzzy" (matched by sound only) in every result.
2. Show only the prompt's "show" face; reveal the answer, after_answer (full form, translit, root, trap, notes, example) only AFTER the learner answered.
3. Rate honestly: again = not recalled, hard = with effort, a wrong plural / present, or only a transliteration, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not reviews: send nudges (used well / badly) or seen (just met in the lesson).
4. Harakat are never required (كتاب = كِتَاب); point out wrong ones in feedback. Hamza seats, ة / ه, ى / ي, tatweel and a leading ال are not graded. meaning>ar prompts of nouns with a plural or verbs with a present carry parts (word, plural / present): send them with the rating, e.g. {plural: false}. accept lists end with the transliteration (Latin letters): such an answer is "hard" at best. English answers: leading to / the / a are ignored. Voice: judge what was heard; pronunciation goes in feedback, never in the rating.
5. If server_version / tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: word notes: lemma (Arabic script without ال, harakat optional but recommended), pos, gender (m / f), plural ("كُتُب"; "–" none), present (verbs: "يَكْتُبُ"), root ("ك ت ب"), translit ("kitāb"), meaning (English); directions ar>meaning and meaning>ar. Identity = lemma + pos, harakat optional (كتاب is كِتَاب; عِلْم ≠ عَلَم). lemma also takes raw text ("كِتَاب ج كُتُب", "كَتَبَ، يَكْتُبُ (ك ت ب)", "بَيْت (bayt, m)"). Phrases: pos "phrase". Sentences: basic notes, Arabic front → English back. Decks are named exactly and created on first use: call list_decks and reuse names. One topic tag per word note (topic:food) feeds session_start topics.
Naming cards: reviews and nudges take card_id or content ({lemma, pos?, direction}, {front}, {front_contains} / {back_contains}); seen takes words (or plain strings). An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (lemma, direction, rating, rough time, parts), words used or met, new words and failed sentences; send them in one session_end.
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

const ar = await makeWordConnector<StoreAr>({
  code: "ar",
  language: "Arabic",
  meaningLanguage: "English",
  instructions: INSTRUCTIONS,
  rules: ARABIC_RULES,
  directions: AR_DIRECTIONS,
  wordDirections: AR_WORD_DIRECTIONS,
  basicDirections: AR_BASIC_DIRECTIONS,
  askModes: AR_ASK_MODES,
  idField: "lemma",
  parts: z
    .object({ word: z.boolean().optional(), plural: z.boolean().optional(), present: z.boolean().optional() })
    .nullish()
    .describe("Per-part result of an answer, e.g. {plural: false} (word right, plural wrong → rating hard)"),
  onConflict:
    "Existing word: same letters (harakat optional: كتاب is كِتَاب; contradicting harakat are another word: عِلْم / عَلَم) and, when both have one, the same pos (كتب verb / كتب noun); several → ambiguous with candidates. Conflicts report matched (the note) and reason. Then: skip (default); update (meaning and given fields set, extra/tags merged); merge (switch on directions, merge tags, fill empty notes/trap/gender/plural/present/root/translit). Schedules are kept.",
  trap: "Short pitfall shown AFTER the answer, e.g. 'كَتَبَ (he wrote) vs كُتُب (books)'",
  nudge: {
    lemma: short().optional().describe("Word, matched like a session_end review"),
    pos: short().nullish().describe("Tells apart words with the same letters"),
  },
  wordFields: {
    lemma: short().describe(
      "Arabic script, without ال, harakat optional (give them for beginners): 'كِتَاب'. Raw teacher text is parsed: 'كِتَاب ج كُتُب', 'كَتَبَ، يَكْتُبُ (ك ت ب)', 'بَيْت (bayt, m)'",
    ),
    pos: short()
      .nullish()
      .describe(
        "noun | verb | adjective | adverb | preposition | pronoun | particle | phrase | ... (adj → adjective). Part of the identity: tells apart words with the same letters (كتب verb / كتب noun)",
      ),
    gender,
    plural: short()
      .nullish()
      .describe("'كُتُب' (broken plurals are worth giving); '–' = no plural. When given, meaning>ar also asks it"),
    present: short()
      .nullish()
      .describe("Verbs: the present (imperfect) form 'يَكْتُبُ'; when given, meaning>ar also asks it"),
    root: short().nullish().describe("Root letters 'ك ت ب'"),
    translit: short().nullish().describe("Latin transliteration 'kitāb' (shown after the answer)"),
    meaning: text().describe("English; separate alternatives with , ; or /"),
  },
  noteEdit: {
    lemma: short().optional(),
    pos: short().nullish(),
    gender,
    plural: short().nullish(),
    present: short().nullish(),
    root: short().nullish(),
    translit: short().nullish(),
  },
  review: {
    lemma: short().optional(),
    pos: short()
      .nullish()
      .describe("Tells apart words with the same letters (كتب verb / noun); also used when the word is created"),
    gender: gender.describe(created),
    plural: short().nullish().describe(created),
    present: short().nullish().describe(created),
    translit: short().nullish().describe(created),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  reviewMatch:
    "word {lemma, pos?, direction, rating, parts?} (folded match: harakat, hamza seats, ة / ه, ى / ي and a leading ال ignored; pos/deck/meaning narrow; no exact match → same sound, flagged fuzzy)",
  seen: {
    lemma: short(),
    pos: short().nullish().describe("Narrows words with the same letters"),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  seenString: "A plain string is a lemma.",
  addWords:
    "Add Arabic words (nouns with gender and plural, verbs with present and root, adjectives, phrases). Fields given explicitly win over what is parsed from raw text in lemma. Returns status per word and parse warnings.",
  bulkColumns: "lemma, pos, gender, plural, present, root, translit",
  bulkEntry: "'كِتَاب ج كُتُب'",
  bulk: {
    lemma: short().nullish(),
    pos: short().nullish(),
    gender,
    plural: short().nullish(),
    present: short().nullish(),
    root: short().nullish(),
    translit: short().nullish(),
  },
  lookup:
    "Check which words exist (up to 500). Matched on the folded lemma (harakat, hamza seats, ة / ه, ى / ي ignored; الكتاب finds كتاب); pos and meaning narrow; no exact match → same sound returned with fuzzy: true. " +
    "Per word: found, note_id, lemma, pos, deck, directions (active cards), trap; verbose: true gives gender, plural, present, translit, meaning and cards (direction, state, last rating, next due, lapses) instead. Several hits → ambiguous with candidates (with pos).",
  lookupWord: {
    lemma: short(),
    pos: short().nullish().describe("Narrows words with the same letters (كتب verb / noun)"),
    meaning: text().nullish(),
  },
  searchFields: "lemma with or without harakat, meaning, plural, present, root, translit, front, back, notes",
  identityFields: "lemma/pos",
  dueShow: "(ar = 'كِتَاب', meaning, front, back); Arabic is written right to left,",
  dueParts:
    "meaning>ar asks of nouns with a plural / verbs with a present carry parts (word, plural / present) with accept lists. after_answer {full, translit?, root?, trap, notes, example?, feedback?}: only AFTER the answer.",
  rateParts: "word / plural / present results",
});

export const TOOLS_HASH_AR = ar.toolsHash;
export const SERVER_VERSION_AR = ar.serverVersion;
export const buildServerAr = ar.build;

/** For tests: the Arabic instructions text. */
export const INSTRUCTIONS_AR = INSTRUCTIONS;
