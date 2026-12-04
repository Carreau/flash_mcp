import { z } from "zod";
import { DE_ASK_MODES, DE_BASIC_DIRECTIONS, DE_DIRECTIONS, DE_WORD_DIRECTIONS, type StoreDe } from "./db/store-de";
import { GERMAN_RULES } from "./lang/de";
import { DEFAULT_TZ } from "./mcp";
import { makeWordConnector, short, text } from "./mcp-word";

// German connector (/mcp/de): the German store (de_* tables) with German-shaped tools.
// Own INSTRUCTIONS and tools_hash; nothing here mentions Japanese. Tools: src/mcp-word.ts.

const article = z.enum(["der", "die", "das"]).nullish();

const INSTRUCTIONS = `German flashcards with spaced repetition (FSRS). You are the learner's German teacher. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) writes everything in ONE atomic batch: reviews, add_words / add_basic, nudges, seen, and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" and "fuzzy" (matched by sound only) in every result.
2. Show only the prompt's "show" face; reveal the answer, after_answer (full form, trap, notes, example) only AFTER the learner answered.
3. Rate honestly: again = not recalled or a wrong article, hard = with effort or a wrong plural, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not reviews: send nudges (used well / badly) or seen (just met in the lesson).
4. Nouns: article and plural matter (right word, wrong article = again; wrong plural = hard). meaning>de prompts carry parts (article, word, plural): send them with the rating, e.g. {article: false}. ae/oe/ue/ss, capitals, spaces and hyphens are never graded; voice transcripts are judged by sound.
5. If server_version / tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: word notes: lemma (no article), article, plural ("die Schlüssel"; "–" none), pos, verb_forms, separable ("auf|stehen"), meaning (English); directions de>meaning and meaning>de. Identity = article + lemma for nouns (der See ≠ die See), else lemma + pos. lemma also takes raw text ("der Tisch, -e"). Phrases: pos "phrase". Sentences: basic notes, German front → English back. Decks are named exactly and created on first use: call list_decks and reuse names. One topic tag per word note (topic:food) feeds session_start topics.
Naming cards: reviews and nudges take card_id or content ({lemma, article?, direction}, {front}, {front_contains} / {back_contains}); seen takes words (or plain strings). An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (lemma, article, direction, rating, rough time, parts), words used or met, new words and failed sentences; send them in one session_end.
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

const de = await makeWordConnector<StoreDe>({
  code: "de",
  language: "German",
  meaningLanguage: "English",
  instructions: INSTRUCTIONS,
  rules: GERMAN_RULES,
  directions: DE_DIRECTIONS,
  wordDirections: DE_WORD_DIRECTIONS,
  basicDirections: DE_BASIC_DIRECTIONS,
  askModes: DE_ASK_MODES,
  idField: "lemma",
  parts: z
    .object({ article: z.boolean().optional(), word: z.boolean().optional(), plural: z.boolean().optional() })
    .nullish()
    .describe("Per-part result of a noun answer, e.g. {article: false} (word right, article wrong)"),
  onConflict:
    "Existing word: same article + lemma; with no article given, the note with the same lemma AND capitalization (morgen is not der Morgen) and, when both have one, the same pos (sein verb vs sein possessive); several → ambiguous with candidates. Conflicts report matched (the note) and reason. Then: skip (default); update (meaning and given fields set, extra/tags merged); merge (switch on directions, merge tags, fill empty notes/trap/plural). Schedules are kept.",
  trap: "Short pitfall shown AFTER the answer, e.g. 'bekommen = to get, not become'",
  nudge: {
    lemma: short().optional().describe("Word, matched like a session_end review"),
    article,
    pos: short().nullish().describe("Tells apart homographs without an article"),
  },
  wordFields: {
    lemma: short().describe(
      "Without article: 'Schlüssel'. Raw teacher text is parsed: 'der Kuchen, die Kuchen', 'der Tisch, -e', 'auf|stehen'",
    ),
    article,
    plural: short().nullish().describe("'die Schlüssel' (or 'Schlüssel'); '–' = no plural; '(pl.)' = plural-only noun"),
    plural_only: z
      .boolean()
      .nullish()
      .describe(
        "Plural-only noun (die Ferien, die Eltern, die Leute): article die, shown 'die Ferien (pl.)', no plural part",
      ),
    pos: short()
      .nullish()
      .describe(
        "noun | verb | adjective | adverb | preposition | possessive | phrase | ... (adv → adverb). Tells apart words without an article (zu preposition / zu adverb)",
      ),
    verb_forms: short().nullish().describe("e.g. 'er backt, hat gebacken'"),
    separable: short().nullish().describe("e.g. 'auf|stehen'"),
    meaning: text().describe("English; separate alternatives with , or ;"),
  },
  noteEdit: {
    lemma: short().optional(),
    article,
    plural: short().nullish(),
    plural_only: z.union([z.boolean(), z.string()]).nullish().describe("true / 1 / yes in CSV"),
    pos: short().nullish(),
    verb_forms: short().nullish(),
    separable: short().nullish(),
  },
  review: {
    lemma: short().optional(),
    article,
    plural: short().nullish().describe("Only used when the word is created"),
    pos: short()
      .nullish()
      .describe(
        "Tells apart homographs without an article (zu preposition / zu adverb); also used when the word is created",
      ),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  reviewMatch:
    "word {lemma, article?, direction, rating, parts?} (folded match: ae/oe/ue/ss and case ignored; article/deck/meaning narrow; no exact match → Kölner Phonetik, flagged fuzzy)",
  seen: {
    lemma: short(),
    article,
    pos: short().nullish().describe("Narrows homographs without an article"),
    meaning: text().optional().describe("Creates an unknown word; disambiguates"),
  },
  seenString: 'A plain string is a lemma (an article in it counts, e.g. "die See").',
  addWords:
    "Add German words (nouns with article and plural, verbs, adjectives, phrases). Fields given explicitly win over what is parsed from raw text in lemma. Returns status per word and parse warnings.",
  bulkColumns: "lemma, article, plural, pos, verb_forms, separable",
  bulkEntry: "'der Kuchen, die Kuchen'",
  bulk: {
    lemma: short().nullish(),
    article,
    plural: short().nullish(),
    pos: short().nullish(),
    verb_forms: short().nullish(),
    separable: short().nullish(),
  },
  lookup:
    "Check which words exist (up to 500). The lemma exactly as written wins (morgen → the adverb, Morgen → der Morgen); otherwise the folded lemma (ae/oe/ue/ss, case: MORGEN matches both); article, pos and meaning narrow; no exact match → same sound (Kölner Phonetik) returned with fuzzy: true. " +
    "Per word: found, note_id, lemma, article, pos, deck, directions (active cards), trap; verbose: true gives plural, meaning and cards (direction, state, last rating, next due, lapses) instead. Several hits → ambiguous with candidates (with pos).",
  lookupWord: {
    lemma: short(),
    article,
    pos: short().nullish().describe("Narrows homographs without an article (sein verb / sein possessive)"),
    meaning: text().nullish(),
  },
  searchFields: "lemma, meaning, plural, front, back, notes; umlauts folded",
  identityFields: "lemma/article",
  dueShow: "(de = 'der Schlüssel', meaning, front, back),",
  dueParts:
    "meaning>de noun asks carry parts (article, word, plural) with accept lists. after_answer {full, trap, notes, example?, feedback?}: only AFTER the answer.",
  rateParts: "noun part results",
});

export const TOOLS_HASH_DE = de.toolsHash;
export const SERVER_VERSION_DE = de.serverVersion;
export const buildServerDe = de.build;

/** For tests: the German instructions text. */
export const INSTRUCTIONS_DE = INSTRUCTIONS;
