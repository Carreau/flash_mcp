import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FIELD_MAX } from "./db/core";
import { EN_ASK_MODES, EN_BASIC_DIRECTIONS, EN_DIRECTIONS, EN_WORD_DIRECTIONS, type StoreEn } from "./db/store-en";
import { ENGLISH_RULES } from "./lang/en";
import {
  DEFAULT_TZ,
  SERVER_DATE,
  RECENT_LESSONS_NOTE,
  basicContentFields,
  lessonFields,
  nudgeItem,
  runSessionEnd,
  sessionEndFlags,
  hashToolDefs,
  listToolDefs,
  registerLessonHistoryTool,
  registerTeachingTool,
  registerStaleWordsTool,
  SEEN_NOTE,
  registerNudgeTool,
  registerRegradeTool,
  registerNewCardSettingsTool,
  NEW_BUDGET_NOTE,
  EASY_SIBLINGS_NOTE,
  PROGRESS_NOTE,
  scheduleSchema,
  tzSchema,
  wrap,
} from "./mcp";

// English connector (/mcp/en) for a French-speaking learner: the English store (en_* tables)
// with English-shaped tools. Meanings are French. Own INSTRUCTIONS and tools_hash.

const text = () => z.string().max(FIELD_MAX);
const short = () => z.string().max(200);
const tags = () => z.array(short()).max(50);
const extra = () =>
  z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= 4000, "extra must be at most 4000 characters as JSON")
    .nullish();
const direction = z.enum(EN_DIRECTIONS);
const wordDirection = z.enum(EN_WORD_DIRECTIONS);
const rating = z.enum(["again", "hard", "good", "easy"]);
const source = z.enum(["chat", "lesson", "self", "ui"]);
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
const parts = z
  .object({ word: z.boolean().optional(), past: z.boolean().optional(), participle: z.boolean().optional() })
  .nullish()
  .describe("Per-part result of an irregular verb answer, e.g. {past: false} (base right, past wrong → rating hard)");
const onConflict = z
  .enum(["skip", "update", "merge"])
  .optional()
  .describe(
    "Existing word (same word+pos; no pos given → the single note with that word): skip (default); update (meaning and given fields set, extra/tags merged); merge (switch on directions, merge tags, fill empty fields). Schedules are kept.",
  );
const askMode = z
  .enum(EN_ASK_MODES)
  .optional()
  .describe("grouped (default): all due faces for the shown face at once; single: one card per prompt");
const trap = text()
  .nullish()
  .describe("Short pitfall shown AFTER the answer, e.g. 'actually = en fait, pas actuellement'");
const feedback = text().nullish().describe("Short feedback for the learner on this answer");
const enNudge = nudgeItem(
  { word: short().optional().describe("Word, matched like a session_end review"), pos },
  direction,
);
const reviewFlags = {
  verified: z.boolean().optional().describe("false = judged correct but couldn't be checked. Default true"),
  early: z
    .boolean()
    .optional()
    .describe("true = volunteered answer for a card that wasn't asked: kept in history, schedule NOT changed"),
};

const wordFields = {
  word: short().describe(
    "Base form without 'to': 'go', 'give up'. Raw teacher text is parsed: 'go, went, gone', 'give up (phrasal)', 'colour (US color)', 'record (n.)'",
  ),
  pos,
  ipa: short().nullish().describe("e.g. '/ɡəʊ/'"),
  verb_forms: short().nullish().describe("Irregular verbs: 'went, gone' (past, past participle)"),
  particle: short().nullish().describe("Phrasal verbs: 'up' for 'give up'"),
  variants,
  meaning: text().describe("French; separate alternatives with , ; or /"),
  notes: text().nullish().describe("Explanation/usage; shown after the answer"),
  trap,
  tags: tags().optional(),
  directions: z.array(wordDirection).optional().describe("Override the deck's default directions for this new note"),
  extra: extra().describe("alt_meanings (array), example"),
};
const basicFields = {
  front: text().describe("English sentence"),
  back: text().describe("French translation"),
  accept: z.array(text()).max(20).optional().describe("Other correct translations"),
  reversible: z.boolean().optional().describe("Also create a back>front card"),
  directions: z
    .array(z.enum(EN_BASIC_DIRECTIONS))
    .min(1)
    .optional()
    .describe(
      "Directions for this new note, e.g. ['back>front'] = production only; overrides reversible and the deck's basic_directions",
    ),
  notes: text().nullish(),
  trap,
  tags: tags().optional(),
  extra: extra(),
};
const noteEdit = {
  deck: short().optional().describe("Move to this deck (created if needed)"),
  word: short().optional(),
  pos,
  ipa: short().nullish(),
  verb_forms: short().nullish(),
  particle: short().nullish(),
  variants,
  meaning: text().optional(),
  front: text().optional(),
  back: text().optional(),
  notes: text().nullish(),
  trap,
  extra: extra().describe("Replaces extra"),
  accept: z.array(text()).max(20).optional().describe("Basic notes: other correct backs"),
  tags: tags().optional().describe("Merged into existing tags (replace_tags: true replaces)"),
  replace_tags: z.boolean().optional(),
  remove_tags: tags().optional(),
};

const INSTRUCTIONS = `English flashcards with spaced repetition (FSRS). The learner is a French native; you are their English teacher and may speak French. Meanings are stored and answered in French. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) writes everything in ONE atomic batch: reviews, add_words / add_basic, nudges, seen, and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" and "fuzzy" (matched by sound only) in every result.
2. Show only the prompt's "show" face; reveal the answer, after_answer (full form, trap, notes, example) only AFTER the learner answered.
3. Rate honestly: again = not recalled, hard = with effort or a wrong past / participle, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not reviews: send nudges (used well / badly) or seen (just met in the lesson).
4. Spelling matters in typed answers (UK and US both right; capitals ignored). Irregular verbs are graded as parts (word, past, participle): ask all three ("go, went, gone") and send parts with the rating, e.g. {past: false}. Phrasal verbs: the particle matters. French answers: accents and leading articles are ignored. Voice: judge what was heard; pronunciation goes in feedback, never in the rating.
5. If server_version / tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: word notes: word (base form), pos, ipa, verb_forms ("went, gone"), particle, variants, meaning (French); directions en>meaning and meaning>en. Identity = word + pos (record noun ≠ record verb). word also takes raw text ("go, went, gone", "give up (phrasal)"). Expressions: pos "phrase". Sentences: basic notes, English front → French back. Decks are named exactly and created on first use: call list_decks and reuse names.
Naming cards: reviews and nudges take card_id or content ({word, pos?, direction}, {front}, {front_contains} / {back_contains}); seen takes words (or plain strings). An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (word, direction, rating, rough time, parts), words used or met, new words and failed sentences; send them in one session_end.
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

function registerTools(server: McpServer, store: StoreEn): void {
  const ro = { readOnlyHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "session_start",
    {
      description:
        `${RECENT_LESSONS_NOTE} ` +
        "Open a study session (once per lesson). Returns session_id, per deck: due counts per direction (due_reviews = available_now + held_back), cards rated again/hard since `since` (struggled_since), hardest notes, reviews by source, pending_grading, " +
        "plus open_sessions (<12 h, never closed), server_version/tools_hash, new_today (today's new-note budget, see get_due) and the first due prompts (like get_due).",
      inputSchema: z.object({
        decks: z.array(short()).max(50).optional().describe("Deck names; all when omitted"),
        kind: z.enum(["text", "voice"]).optional().describe("voice: reviews default to source 'lesson'"),
        since: z.string().optional().describe("Override the window start (ISO or local 'YYYY-MM-DD HH:mm')"),
        include_due: z.boolean().optional().describe("Default true"),
        compact: z
          .boolean()
          .optional()
          .describe(
            "Only counts, struggled_since (with failed answers), pending_grading, patterns and recent_lessons; no prompts (e.g. the start of a voice lesson)",
          ),
        include_held_cards: z.boolean().optional().describe("List the held-back cards (default: counts only)"),
        due_limit: z.number().int().min(1).max(100).optional().describe("Default 20 notes"),
        ask_mode: askMode,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => ({
      server_version: SERVER_VERSION_EN,
      tools_hash: TOOLS_HASH_EN,
      ...(await store.sessionStart({ ...a, tz })),
    })),
  );

  server.registerTool(
    "session_end",
    {
      description:
        `${PROGRESS_NOTE} ` +
        "Close a study session and write everything in ONE atomic batch: add_words/add_basic, then reviews, then the end time. " +
        "A review names its card by card_id or by content: word {word, pos?, direction, rating, parts?} (case, a leading 'to' and UK/US spelling ignored; pos/deck/meaning narrow; no exact match → same sound, flagged fuzzy) or basic {front, direction?}. " +
        "Unknown words are created when meaning is given, unknown basic notes when back is given. Ambiguous/unmatched entries are skipped and listed in problems. " +
        "The exact same call again returns duplicate_request; a closed session is refused unless append: true. " +
        "Voice sessions: reviews without reviewed_at are spread evenly, in order, between the session's start and its end. " +
        "Returns summary, progress, problems, fuzzy, notes created; verbose: true adds per review next due and interval_days (null for early). dry_run: true checks the batch without writing. " +
        EASY_SIBLINGS_NOTE,
      inputSchema: z.object({
        session_id: z.string(),
        reviews: z
          .array(
            z.object({
              card_id: z.string().optional(),
              deck: short().optional().describe("Narrows matching; deck for a created word"),
              word: short().optional(),
              pos,
              verb_forms: short().nullish().describe("Only used when the word is created"),
              meaning: text().optional().describe("French; creates an unknown word; disambiguates"),
              front: text().optional().describe("Basic note front (instead of word)"),
              ...basicContentFields,
              back: text().optional().describe("Creates an unknown basic note"),
              direction: direction.optional().describe("Required for words; basic defaults to front>back"),
              rating,
              parts,
              reviewed_at: z.string().optional().describe("ISO with offset, or local 'YYYY-MM-DD HH:mm'. Default now"),
              answer: text().nullish().describe("What the learner said/typed"),
              source: source.optional(),
              notes: text().nullish().describe("Only used when the note is created"),
              trap,
              tags: tags().optional().describe("Only used when the note is created"),
              feedback,
              ...reviewFlags,
            }),
          )
          .max(300)
          .optional(),
        add_words: z
          .array(z.object({ deck: short().optional(), ...wordFields }))
          .max(200)
          .optional(),
        add_basic: z
          .array(z.object({ deck: short().optional(), ...basicFields }))
          .max(200)
          .optional(),
        deck: short()
          .optional()
          .describe("Default deck for created notes (else the session's single deck, else your only deck)"),
        on_conflict: onConflict,
        source: source.optional(),
        ...lessonFields(enNudge),
        append: z.boolean().optional(),
        seen: z
          .array(
            z.union([
              short(),
              z.object({
                word: short(),
                pos,
                meaning: text().optional().describe("Creates an unknown word (French); disambiguates"),
                deck: short().optional(),
                at: z.string().optional().describe("ISO with offset, or local 'YYYY-MM-DD HH:mm'"),
              }),
            ]),
          )
          .max(300)
          .optional()
          .describe(`${SEEN_NOTE} A plain string is the word.`),
        ...sessionEndFlags,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async ({ session_id, verbose, dry_run, ...a }, tz) =>
      runSessionEnd(store, session_id, { ...a, tz }, { verbose, dry_run }),
    ),
  );

  server.registerTool(
    "list_decks",
    {
      description: "List English decks with note, card and due counts and default directions.",
      inputSchema: z.object({ tz: tzSchema() }),
      annotations: ro,
    },
    wrap(async () => store.listDecks()),
  );

  server.registerTool(
    "create_deck",
    {
      description:
        "Create a deck (also created on first add). default_directions for new word notes: default en>meaning + meaning>en; ['en>meaning'] = recognition only.",
      inputSchema: z.object({
        name: short(),
        description: text().optional(),
        default_directions: z.array(wordDirection).min(1).optional(),
        basic_directions: z
          .array(z.enum(EN_BASIC_DIRECTIONS))
          .min(1)
          .optional()
          .describe("Directions new basic (sentence) notes get; default front>back. ['back>front'] = production only"),
      }),
      annotations: rw,
    },
    wrap(async (a) => store.createDeck(a.name, a.description, a.default_directions, a.basic_directions)),
  );

  server.registerTool(
    "update_deck",
    {
      description:
        "Change a deck's description, default_directions (word notes) or basic_directions (sentence notes). apply_to_existing: also switch every word note in the deck (switched-off cards are suspended, never deleted).",
      inputSchema: z.object({
        name: short(),
        default_directions: z.array(wordDirection).min(1).optional(),
        basic_directions: z
          .array(z.enum(EN_BASIC_DIRECTIONS))
          .min(1)
          .optional()
          .describe("Directions new basic (sentence) notes get; default front>back. ['back>front'] = production only"),
        description: text().nullish(),
        apply_to_existing: z.boolean().optional(),
        new_order: z
          .enum(["oldest", "newest", "random"])
          .nullish()
          .describe(
            "Order of the deck's new notes in get_due and the UI (after due reviews, within the daily new budget): oldest / newest note first, or random (a fixed shuffle). null: back to the default (by card creation, oldest first)",
          ),
      }),
      annotations: rw,
    },
    wrap(async ({ name, ...a }) => store.updateDeck(name, a)),
  );

  server.registerTool(
    "add_words",
    {
      description:
        "Add English words (irregular verbs with their forms, phrasal verbs, nouns, adjectives, expressions) with French meanings. Fields given explicitly win over what is parsed from raw text in word. Returns status per word and parse warnings.",
      inputSchema: z.object({
        deck: short(),
        words: z.array(z.object(wordFields)).min(1).max(100),
        on_conflict: onConflict,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addWords(a.deck, a.words, { on_conflict: a.on_conflict, tz })),
  );

  server.registerTool(
    "add_basic",
    {
      description:
        "Add sentences or other front/back notes (English front → French back). Same front+back (folded) is not duplicated.",
      inputSchema: z.object({ deck: short(), cards: z.array(z.object(basicFields)).min(1).max(100), tz: tzSchema() }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addBasic(a.deck, a.cards, { tz })),
  );

  server.registerTool(
    "bulk_import",
    {
      description:
        "Import up to 1000 rows: JSON rows or csv (header line; columns deck, entry, word, pos, ipa, verb_forms, particle, variants, meaning, notes, tags, trap, directions, schedule, alt_meanings, example, external_id; basic: front, back, accept; lists separated by ; or |). " +
        "entry = a raw teacher line ('go, went, gone'). schedule (another tool's; CSV: JSON) applies to the recognition card only; meaning>en starts new. Bad rows are reported in errors, the rest imported.",
      inputSchema: z.object({
        deck: short().optional().describe("Default deck"),
        rows: z
          .array(
            z.object({
              deck: short().optional(),
              entry: short().nullish(),
              word: short().nullish(),
              pos,
              ipa: short().nullish(),
              verb_forms: short().nullish(),
              particle: short().nullish(),
              variants: z.union([z.array(short()).max(10), short()]).nullish(),
              meaning: text().nullish(),
              notes: text().nullish(),
              tags: z.union([tags(), text()]).optional(),
              trap: text().nullish(),
              front: text().nullish(),
              back: text().nullish(),
              accept: z.array(text()).max(20).optional(),
              alt_meanings: z.array(text()).max(20).optional(),
              example: text().nullish(),
              directions: z.array(direction).max(4).optional(),
              external_id: short().nullish(),
              schedule: scheduleSchema.optional(),
            }),
          )
          .max(1000)
          .optional(),
        csv: z.string().max(1_500_000).optional(),
        on_conflict: onConflict,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.bulkImport({ ...a, tz })),
  );

  server.registerTool(
    "lookup",
    {
      description:
        "Check which words exist (up to 500). Match on the folded word (case, leading 'to', UK/US spelling, stored variants); pos ('record (n.)' works too) and meaning narrow; no exact match → same sound returned with fuzzy: true. " +
        "Per word: found, note_id, word, pos, deck, directions (active cards), trap; verbose: true gives meaning, ipa, verb_forms and cards (direction, state, last rating, next due, lapses) instead. Several hits → ambiguous with candidates.",
      inputSchema: z.object({
        deck: short().optional(),
        deck_only: z.boolean().optional(),
        words: z
          .array(z.object({ word: short(), pos, meaning: text().nullish() }))
          .min(1)
          .max(500),
        verbose: z.boolean().optional().describe("Per-card schedules (default false: active directions only)"),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, ...a }) => store.lookup(a)),
  );

  server.registerTool(
    "search_notes",
    {
      description:
        "Find notes by text (word, meaning, verb forms, variants, front, back, notes), deck, tag or type. Returns cards with their schedule.",
      inputSchema: z.object({
        query: z.string().optional(),
        deck: short().optional(),
        tag: z.string().optional(),
        type: z.enum(["word", "basic"]).optional(),
        suspended: z
          .boolean()
          .optional()
          .describe("true: only notes with a suspended (retired) card; false: only notes with none suspended"),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, ...a }) => store.searchNotes(a)),
  );

  server.registerTool(
    "update_note",
    {
      description:
        "Edit a note (fields, deck, tags). Changing word/pos changes the word's identity. tags merge unless replace_tags.",
      inputSchema: z.object({ note_id: z.string(), ...noteEdit, tz: tzSchema() }),
      annotations: rw,
    },
    wrap(async ({ note_id, tz: _, ...f }) => store.updateNote(note_id, f)),
  );

  server.registerTool(
    "update_notes",
    {
      description: "Edit several notes in one atomic call (same fields as update_note).",
      inputSchema: z.object({
        updates: z
          .array(z.object({ note_id: z.string(), ...noteEdit }))
          .min(1)
          .max(100),
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a) => store.updateNotes(a.updates)),
  );

  server.registerTool(
    "set_directions",
    {
      description: `Switch directions on/off for a note (off = suspended, history kept). Word: ${EN_WORD_DIRECTIONS.join(", ")}. Basic: ${EN_BASIC_DIRECTIONS.join(", ")}.`,
      inputSchema: z.object({
        note_id: z.string(),
        enable: z.array(direction).optional(),
        disable: z.array(direction).optional(),
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a) => store.setDirections(a.note_id, a.enable, a.disable)),
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete notes with their cards and history. ONLY when the learner explicitly asks; requires confirm: true.",
      inputSchema: z.object({ note_ids: z.array(z.string()).min(1).max(100), confirm: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    wrap(async (a) => store.deleteNotes(a.note_ids, { confirm: a.confirm })),
  );

  server.registerTool(
    "get_due",
    {
      description:
        `Grading: ${ENGLISH_RULES} ` +
        "Due cards grouped per note into prompts: show the `show` face (en, meaning = French, front, back), ask the `ask` faces, grade each card_id. " +
        "meaning>en asks of irregular verbs carry parts (word, past, participle) with accept lists. after_answer {full, ipa?, verb_forms?, trap, notes, example?, feedback?}: only AFTER the answer. " +
        "Other directions of a note are held back for sibling_gap_hours after a review. include_not_due: practice ahead. due_review_cards + held_back.due_review_cards = all due reviews. " +
        NEW_BUDGET_NOTE,
      inputSchema: z.object({
        deck: short().optional(),
        decks: z.array(short()).max(50).optional(),
        tag: z.string().optional(),
        directions: z.array(direction).optional().describe("e.g. ['meaning>en'] to drill production"),
        ask_mode: askMode,
        limit: z.number().int().min(1).max(200).optional().describe("Max notes (default 20)"),
        include_new: z.boolean().optional(),
        new_limit: z
          .number()
          .int()
          .min(0)
          .max(200)
          .optional()
          .describe("Max new notes in this call (default: today's budget)"),
        sibling_gap_hours: z.number().min(0).max(72).optional().describe("Default 6"),
        all_prompts: z.boolean().optional().describe("Every due prompt per note (answers may leak)"),
        include_not_due: z.boolean().optional(),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async (a, tz) => store.getDue({ ...a, tz })),
  );

  server.registerTool(
    "rate",
    {
      description:
        `Grading: ${ENGLISH_RULES} ` +
        "Record review results by card_id (content-addressed ratings: session_end). reviewed_at may be in the past (history replayed). parts: irregular verb part results. interval_days = next due − reviewed_at. " +
        EASY_SIBLINGS_NOTE,
      inputSchema: z.object({
        reviews: z
          .array(
            z.object({
              card_id: z.string(),
              rating,
              parts,
              reviewed_at: z.string().optional(),
              source: source.optional(),
              answer: text().nullish(),
              session_id: z.string().nullish(),
              feedback,
              ...reviewFlags,
            }),
          )
          .min(1)
          .max(100),
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.rate(a.reviews as never, { tz })),
  );

  server.registerTool(
    "stats",
    {
      description:
        "Progress per direction (due, new, learning, review, lapses, retention), reviews by source, hardest notes.",
      inputSchema: z.object({
        deck: short().optional(),
        days: z.number().int().min(1).max(3650).optional(),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, ...a }) => store.stats(a)),
  );

  server.registerTool(
    "note_history",
    {
      description: "A note with its cards and full review history (with parts).",
      inputSchema: z.object({ note_id: z.string(), tz: tzSchema() }),
      annotations: ro,
    },
    wrap(async (a) => store.noteHistory(a.note_id)),
  );

  server.registerTool(
    "get_pending_grading",
    {
      description:
        "Answers typed in the phone UI with 'Grade later', oldest first, with faces, accept, parts, trap and the learner's answer. Grade with rate.",
      inputSchema: z.object({
        deck: short().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async (a) => store.pendingGrading(a)),
  );

  server.registerTool(
    "set_schedule",
    {
      description:
        "Set existing cards' schedules from another tool (migration). Reviews logged after its last_review are applied on top unless discard_existing_reviews.",
      inputSchema: z.object({
        cards: z
          .array(
            z.object({
              card_id: z.string(),
              schedule: scheduleSchema,
              discard_existing_reviews: z.boolean().optional(),
            }),
          )
          .min(1)
          .max(500),
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.setSchedule(a.cards as never, { tz })),
  );

  registerNudgeTool(server, store, enNudge);
  registerLessonHistoryTool(server, store);
  registerTeachingTool(server, store);
  registerStaleWordsTool(server, store);
  registerRegradeTool(server, store);
  registerNewCardSettingsTool(server, store);
}

export const TOOLS_HASH_EN = await hashToolDefs(
  (() => {
    const probe = new McpServer({ name: "flash-mcp-en", version: "probe" });
    registerTools(probe, undefined as unknown as StoreEn);
    return listToolDefs(probe);
  })(),
);
export const SERVER_VERSION_EN = `${SERVER_DATE}+${TOOLS_HASH_EN}`;

export function buildServerEn(store: StoreEn): McpServer {
  const server = new McpServer({ name: "flash-mcp-en", version: SERVER_VERSION_EN }, { instructions: INSTRUCTIONS });
  registerTools(server, store);
  return server;
}

/** For tests: the English instructions text. */
export const INSTRUCTIONS_EN = INSTRUCTIONS;
