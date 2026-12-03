import { z } from "zod";
import { EN_ASK_MODES, EN_BASIC_DIRECTIONS, EN_DIRECTIONS, EN_WORD_DIRECTIONS, type StoreEn } from "./db/store-en";
import { ENGLISH_RULES } from "./lang/en";
import { DEFAULT_TZ } from "./mcp";
import { makeWordConnector, short, text } from "./mcp-word";

// English connector (/mcp/en) for a French-speaking learner: the English store (en_* tables)
// with English-shaped tools. Meanings are French. Own INSTRUCTIONS and tools_hash. Tools: src/mcp-word.ts.

const pos = short()
  .nullish()
  .describe(
    "noun | verb | adjective | adverb | phrasal verb | phrase | ... (n., v., adj. accepted). Part of the identity: record (noun) ≠ record (verb)",
  );
const variants = z
  .array(short())
  .max(10)
  .nullish()
  .describe("Other accepted spellings; UK/US pairs (colour/color) are accepted automatically");

const INSTRUCTIONS = `English flashcards with spaced repetition (FSRS). The learner is a French native; you are their English teacher and may speak French. Meanings are stored and answered in French. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) writes everything in ONE atomic batch: reviews, add_words / add_basic, nudges, seen, and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" and "fuzzy" (matched by sound only) in every result.
2. Show only the prompt's "show" face; reveal the answer, after_answer (full form, trap, notes, example) only AFTER the learner answered.
3. Rate honestly: again = not recalled, hard = with effort or a wrong past / participle, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not reviews: send nudges (used well / badly) or seen (just met in the lesson).
4. Spelling matters in typed answers (UK and US both right; capitals ignored). Irregular verbs are graded as parts (word, past, participle): ask all three ("go, went, gone") and send parts with the rating, e.g. {past: false}. Phrasal verbs: the particle matters. French answers: accents and leading articles are ignored. Voice: judge what was heard; pronunciation goes in feedback, never in the rating.
5. If server_version / tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: word notes: word (base form), pos, ipa, verb_forms ("went, gone"), particle, variants, meaning (French); directions en>meaning and meaning>en. Identity = word + pos (record noun ≠ record verb). word also takes raw text ("go, went, gone", "give up (phrasal)"). Expressions: pos "phrase". Sentences: basic notes, English front → French back. Decks are named exactly and created on first use: call list_decks and reuse names. One topic tag per word note (topic:food) feeds session_start topics.
Naming cards: reviews and nudges take card_id or content ({word, pos?, direction}, {front}, {front_contains} / {back_contains}); seen takes words (or plain strings). An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (word, direction, rating, rough time, parts), words used or met, new words and failed sentences; send them in one session_end.
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

const en = await makeWordConnector<StoreEn>({
  code: "en",
  language: "English",
  meaningLanguage: "French",
  instructions: INSTRUCTIONS,
  rules: ENGLISH_RULES,
  directions: EN_DIRECTIONS,
  wordDirections: EN_WORD_DIRECTIONS,
  basicDirections: EN_BASIC_DIRECTIONS,
  askModes: EN_ASK_MODES,
  idField: "word",
  parts: z
    .object({ word: z.boolean().optional(), past: z.boolean().optional(), participle: z.boolean().optional() })
    .nullish()
    .describe("Per-part result of an irregular verb answer, e.g. {past: false} (base right, past wrong → rating hard)"),
  onConflict:
    "Existing word (same word+pos; no pos given → the single note with that word): skip (default); update (meaning and given fields set, extra/tags merged); merge (switch on directions, merge tags, fill empty fields). Schedules are kept.",
  trap: "Short pitfall shown AFTER the answer, e.g. 'actually = en fait, pas actuellement'",
  feedback: "Short feedback for the learner on this answer",
  nudge: { word: short().optional().describe("Word, matched like a session_end review"), pos },
  wordFields: {
    word: short().describe(
      "Base form without 'to': 'go', 'give up'. Raw teacher text is parsed: 'go, went, gone', 'give up (phrasal)', 'colour (US color)', 'record (n.)'",
    ),
    pos,
    ipa: short().nullish().describe("e.g. '/ɡəʊ/'"),
    verb_forms: short().nullish().describe("Irregular verbs: 'went, gone' (past, past participle)"),
    particle: short().nullish().describe("Phrasal verbs: 'up' for 'give up'"),
    variants,
    meaning: text().describe("French; separate alternatives with , ; or /"),
  },
  noteEdit: {
    word: short().optional(),
    pos,
    ipa: short().nullish(),
    verb_forms: short().nullish(),
    particle: short().nullish(),
    variants,
  },
  review: {
    word: short().optional(),
    pos,
    verb_forms: short().nullish().describe("Only used when the word is created"),
    meaning: text().optional().describe("French; creates an unknown word; disambiguates"),
  },
  reviewMatch:
    "word {word, pos?, direction, rating, parts?} (case, a leading 'to' and UK/US spelling ignored; pos/deck/meaning narrow; no exact match → same sound, flagged fuzzy)",
  seen: {
    word: short(),
    pos,
    meaning: text().optional().describe("Creates an unknown word (French); disambiguates"),
  },
  seenString: "A plain string is the word.",
  addWords:
    "Add English words (irregular verbs with their forms, phrasal verbs, nouns, adjectives, expressions) with French meanings. Fields given explicitly win over what is parsed from raw text in word. Returns status per word and parse warnings.",
  bulkColumns: "word, pos, ipa, verb_forms, particle, variants",
  bulkEntry: "'go, went, gone'",
  bulk: {
    word: short().nullish(),
    pos,
    ipa: short().nullish(),
    verb_forms: short().nullish(),
    particle: short().nullish(),
    variants: z.union([z.array(short()).max(10), short()]).nullish(),
  },
  lookup:
    "Check which words exist (up to 500). Match on the folded word (case, leading 'to', UK/US spelling, stored variants); pos ('record (n.)' works too) and meaning narrow; no exact match → same sound returned with fuzzy: true. " +
    "Per word: found, note_id, word, pos, deck, directions (active cards), trap; verbose: true gives meaning, ipa, verb_forms and cards (direction, state, last rating, next due, lapses) instead. Several hits → ambiguous with candidates.",
  lookupWord: { word: short(), pos, meaning: text().nullish() },
  searchFields: "word, meaning, verb forms, variants, front, back, notes",
  identityFields: "word/pos",
  dueShow: "(en, meaning = French, front, back),",
  dueParts:
    "meaning>en asks of irregular verbs carry parts (word, past, participle) with accept lists. after_answer {full, ipa?, verb_forms?, trap, notes, example?, feedback?}: only AFTER the answer.",
  rateParts: "irregular verb part results",
});

export const TOOLS_HASH_EN = en.toolsHash;
export const SERVER_VERSION_EN = en.serverVersion;
export const buildServerEn = en.build;

/** For tests: the English instructions text. */
export const INSTRUCTIONS_EN = INSTRUCTIONS;
