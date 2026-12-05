import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FIELD_MAX } from "./db/core";
import type { AskMode, BulkRowBase, NoteUpdateBase, ReviewInputBase, WordInputBase, WordStore } from "./db/store-word";
import type { BaseNoteFieldUpdate, BaseNoteInsert } from "./db/writes";
import { leanBrief, pickBrief, BRIEF_SECTIONS, leanNotes, leanPending, leanRate, leanUpdates } from "./lean";
import {
  ALL_LANGUAGES_NOTE,
  serverVersion,
  RECENT_LESSONS_NOTE,
  basicContentFields,
  lessonFields,
  nudgeItem,
  runSessionEnd,
  sessionEndFlags,
  verboseFlag,
  formatField,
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
  stageDays,
} from "./mcp";
import { refuseUnknownFields } from "./strict-args";

// Shared tool surface of the word-language connectors (/mcp/de, /mcp/en, /mcp/pt, /mcp/ar): the same
// 24 tools in the same order; each language's src/mcp-xx.ts only gives a WordConnectorConfig (texts,
// directions, word-field shapes, parts). The Japanese connector (src/mcp.ts) is separate.
// Tool descriptions and schemas are pinned by test/__snapshots__/tools-*.json: any change here changes
// every word connector's tools_hash.

export const text = () => z.string().max(FIELD_MAX);
export const short = () => z.string().max(200);
const tags = () => z.array(short()).max(50);
const extra = () =>
  z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= 4000, "extra must be at most 4000 characters as JSON")
    .nullish();
const rating = z.enum(["again", "hard", "good", "easy"]);
const source = z.enum(["chat", "lesson", "self", "ui"]);
const reviewFlags = {
  verified: z.boolean().optional().describe("false = judged correct but couldn't be checked. Default true"),
  early: z
    .boolean()
    .optional()
    .describe("true = volunteered answer for a card that wasn't asked: kept in history, schedule NOT changed"),
};

type Dirs = readonly [string, ...string[]];

/** What differs between word connectors. Shapes are spliced into the shared schemas at fixed places. */
export interface WordConnectorConfig {
  /** Language code: server name flash-mcp-<code>, direction names (<code>>meaning, meaning><code>). */
  code: string;
  /** Language name in descriptions ("German"): list_decks, add_basic, basic front. */
  language: string;
  /** Meaning language ("English", "French"): add_basic, basic back. */
  meaningLanguage: string;
  instructions: string;
  /** Grading rules prepended to get_due and rate. */
  rules: string;
  directions: Dirs;
  wordDirections: Dirs;
  basicDirections: Dirs;
  askModes: readonly [AskMode, ...AskMode[]];
  /** The word's key field ("lemma" / "word"). */
  idField: string;
  parts: z.ZodType;
  /** on_conflict description. */
  onConflict: string;
  /** trap description. */
  trap: string;
  /** feedback description (default: with "(shown in the UI and feedback inbox)"). */
  feedback?: string;
  /** Content fields of a nudge item. */
  nudge: z.ZodRawShape;
  /** add_words / session_end add_words fields up to and including meaning. */
  wordFields: z.ZodRawShape;
  /** update_note(s) word fields between deck and meaning. */
  noteEdit: z.ZodRawShape;
  /** session_end review fields between deck and front (word key ... meaning). */
  review: z.ZodRawShape;
  /** "A review names its card by content: word {…} (…)" part of the session_end description. */
  reviewMatch: string;
  /** session_end seen object fields before deck (word key ... meaning). */
  seen: z.ZodRawShape;
  /** Suffix of the seen description after SEEN_NOTE. */
  seenString: string;
  /** add_words description. */
  addWords: string;
  /** bulk_import word columns (CSV header list) and a raw entry example. */
  bulkColumns: string;
  bulkEntry: string;
  /** bulk_import row fields between entry and meaning. */
  bulk: z.ZodRawShape;
  /** lookup description and its word object. */
  lookup: string;
  lookupWord: z.ZodRawShape;
  /** search_notes text fields ("lemma, meaning, plural, front, back, notes"). */
  searchFields: string;
  /** update_note: fields whose change changes the identity ("lemma/article"). */
  identityFields: string;
  /** get_due: text between "show the `show` face " and " ask the `ask` faces". */
  dueShow: string;
  /** get_due: the sentence about parts. */
  dueParts: string;
  /** rate: "parts: <rateParts>." */
  rateParts: string;
}

/** Any word-language store (StoreDe, StoreEn, ...), loosely typed: the tools only pass validated input through. */
type AnyWordStore = WordStore<
  string,
  BaseNoteInsert,
  BaseNoteFieldUpdate,
  WordInputBase<string>,
  ReviewInputBase<string>,
  BulkRowBase,
  NoteUpdateBase,
  { meaning?: string | null }
>;

interface Ids {
  serverVersion: string;
  toolsHash: string;
}

function registerWordTools(server: McpServer, store: AnyWordStore, cfg: WordConnectorConfig, ids: Ids): void {
  const ro = { readOnlyHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  const [recognition, production] = cfg.wordDirections;

  const direction = z.enum(cfg.directions);
  const wordDirection = z.enum(cfg.wordDirections);
  const parts = cfg.parts;
  const onConflict = z.enum(["skip", "update", "merge"]).optional().describe(cfg.onConflict);
  const askMode = z
    .enum(cfg.askModes)
    .optional()
    .describe("grouped (default): all due faces for the shown face at once; single: one card per prompt");
  const trap = text().nullish().describe(cfg.trap);
  const nudge = nudgeItem(cfg.nudge, direction);
  const feedback = text()
    .nullish()
    .describe(cfg.feedback ?? "Short feedback for the learner on this answer (shown in the UI and feedback inbox)");

  const wordFields = {
    ...cfg.wordFields,
    notes: text().nullish().describe("Explanation/usage; shown after the answer"),
    trap,
    tags: tags().optional(),
    directions: z.array(wordDirection).optional().describe("Override the deck's default directions for this new note"),
    extra: extra().describe("alt_meanings (array), example"),
  };
  const basicFields = {
    front: text().describe(`${cfg.language} sentence`),
    back: text().describe(`${cfg.meaningLanguage} translation`),
    accept: z.array(text()).max(20).optional().describe("Other correct translations"),
    reversible: z.boolean().optional().describe("Also create a back>front card"),
    directions: z
      .array(z.enum(cfg.basicDirections))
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
    ...cfg.noteEdit,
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
  const basicDirections = () =>
    z
      .array(z.enum(cfg.basicDirections))
      .min(1)
      .optional()
      .describe("Directions new basic (sentence) notes get; default front>back. ['back>front'] = production only");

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
        include: z
          .array(z.enum(BRIEF_SECTIONS))
          .optional()
          .describe("Only these parts of the brief (default: all); the session, versions and counts always come"),
        list_limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("At most this many entries per list; the teaching block (queue, red thread, plan) stays whole"),
        changes_days: z
          .number()
          .int()
          .min(1)
          .max(31)
          .optional()
          .describe("List what changed in this connector in the last N days (default: since the last lesson)"),
        known_rules: z
          .string()
          .optional()
          .describe("language_rules_hash of the language_rules you already have: left out when unchanged"),
        ask_mode: askMode,
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => ({
      server_version: ids.serverVersion,
      tools_hash: ids.toolsHash,
      all_languages_connector: ALL_LANGUAGES_NOTE,
      ...pickBrief(leanBrief(await store.sessionStart({ ...a, tz }), tz), a),
    })),
  );

  server.registerTool(
    "session_end",
    {
      description:
        `${PROGRESS_NOTE} ` +
        "Close a study session and write everything in ONE atomic batch: add_words/add_basic, then reviews, then the end time. " +
        `A review names its card by card_id or by content: ${cfg.reviewMatch} or basic {front, direction?}. ` +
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
              ...cfg.review,
              front: text().optional().describe(`Basic note front (instead of ${cfg.idField})`),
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
        ...lessonFields(nudge),
        append: z.boolean().optional(),
        seen: z
          .array(
            z.union([
              short(),
              z.object({
                ...cfg.seen,
                deck: short().optional(),
                at: z.string().optional().describe("ISO with offset, or local 'YYYY-MM-DD HH:mm'"),
              }),
            ]),
          )
          .max(300)
          .optional()
          .describe(`${SEEN_NOTE} ${cfg.seenString}`),
        ...sessionEndFlags,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async ({ session_id, verbose, dry_run, ...a }, tz) =>
      runSessionEnd(store, session_id, { ...a, tz } as never, { verbose, dry_run }, tz),
    ),
  );

  server.registerTool(
    "list_decks",
    {
      description: `List ${cfg.language} decks with note, card and due counts and default directions.`,
      inputSchema: z.object({ tz: tzSchema() }),
      annotations: ro,
    },
    wrap(async () => store.listDecks()),
  );

  server.registerTool(
    "create_deck",
    {
      description: `Create a deck (also created on first add). default_directions for new word notes: default ${recognition} + ${production}; ['${recognition}'] = recognition only.`,
      inputSchema: z.object({
        name: short(),
        description: text().optional(),
        default_directions: z.array(wordDirection).min(1).optional(),
        basic_directions: basicDirections(),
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
        basic_directions: basicDirections(),
        description: text().nullish(),
        apply_to_existing: z.boolean().optional(),
        new_order: z
          .enum(["oldest", "newest", "random"])
          .nullish()
          .describe(
            "Order of the deck's new notes in get_due and the UI (after due reviews, within the daily new budget): oldest / newest note first, or random (a fixed shuffle). null: back to the default (by card creation, oldest first)",
          ),
        production_after_days: stageDays().describe(
          "Days a new word's recognition must hold (FSRS stability) before its production opens; default 7, null: back to it",
        ),
      }),
      annotations: rw,
    },
    wrap(async ({ name, ...a }) => store.updateDeck(name, a)),
  );

  server.registerTool(
    "add_words",
    {
      description: cfg.addWords,
      inputSchema: z.object({
        deck: short(),
        words: z.array(z.object(wordFields)).min(1).max(100),
        on_conflict: onConflict,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addWords(a.deck, a.words as never, { on_conflict: a.on_conflict, tz })),
  );

  server.registerTool(
    "add_basic",
    {
      description: `Add sentences or other front/back notes (${cfg.language} front → ${cfg.meaningLanguage} back). Same front+back (folded) is not duplicated. extra.retire_after_good: N suspends a card after N good / easy reviews in a row (session_start lists it under retired_cards so you can write a replacement).`,
      inputSchema: z.object({ deck: short(), cards: z.array(z.object(basicFields)).min(1).max(100), tz: tzSchema() }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addBasic(a.deck, a.cards, { tz })),
  );

  server.registerTool(
    "bulk_import",
    {
      description:
        `Import up to 1000 rows: JSON rows or csv (header line; columns deck, entry, ${cfg.bulkColumns}, meaning, notes, tags, trap, directions, schedule, alt_meanings, example, external_id; basic: front, back, accept; lists separated by ; or |). ` +
        `entry = a raw teacher line (${cfg.bulkEntry}). schedule (another tool's; CSV: JSON) applies to the recognition card only; ${production} starts new. Bad rows are reported in errors, the rest imported.`,
      inputSchema: z.object({
        deck: short().optional().describe("Default deck"),
        rows: z
          .array(
            z.object({
              deck: short().optional(),
              entry: short().nullish(),
              ...cfg.bulk,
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
      description: cfg.lookup,
      inputSchema: z.object({
        deck: short().optional(),
        deck_only: z.boolean().optional(),
        words: z.array(z.object(cfg.lookupWord)).min(1).max(500),
        verbose: z.boolean().optional().describe("Per-card schedules (default false: active directions only)"),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, ...a }) => store.lookup(a as never)),
  );

  server.registerTool(
    "search_notes",
    {
      description:
        `Find notes by text (${cfg.searchFields}), deck, tag or type. ` +
        "Returns per note note_id, deck, faces, tags and cards: one line per direction, 'state, due <local time>, suspended (card_id)'.",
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
        verbose: verboseFlag,
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, verbose, ...a }, tz) => {
      const notes = await store.searchNotes(a);
      return verbose ? notes : leanNotes(notes, tz);
    }),
  );

  server.registerTool(
    "update_note",
    {
      description: `Edit a note (fields, deck, tags). Changing ${cfg.identityFields} changes the word's identity. tags merge unless replace_tags.`,
      inputSchema: z.object({ note_id: z.string(), ...noteEdit, tz: tzSchema() }),
      annotations: rw,
    },
    wrap(async ({ note_id, tz: _, ...f }) => store.updateNote(note_id, f as never)),
  );

  server.registerTool(
    "update_notes",
    {
      description:
        "Edit one or several notes in one atomic call. Returns per note note_id and the fields the update named (as stored now).",
      inputSchema: z.object({
        updates: z
          .array(z.object({ note_id: z.string(), ...noteEdit }))
          .min(1)
          .max(100),
        verbose: verboseFlag,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a) => {
      const res = await store.updateNotes(a.updates);
      return a.verbose ? res : leanUpdates(res, a.updates);
    }),
  );

  server.registerTool(
    "set_directions",
    {
      description: `Switch directions on/off for a note (off = suspended, history kept). Word: ${cfg.wordDirections.join(", ")}. Basic: ${cfg.basicDirections.join(", ")}.`,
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
        `Due cards grouped per note into prompts: show the \`show\` face ${cfg.dueShow} ask the \`ask\` faces, grade each card_id. ` +
        `${cfg.dueParts} ` +
        "Other directions of a note are held back for sibling_gap_hours after a review. include_not_due: practice ahead. due_review_cards + held_back.due_review_cards = all due reviews. " +
        NEW_BUDGET_NOTE,
      inputSchema: z.object({
        deck: short().optional(),
        decks: z.array(short()).max(50).optional(),
        tag: z.string().optional(),
        directions: z.array(direction).optional().describe(`e.g. ['${production}'] to drill production`),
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
        `Record review results by card_id (content-addressed ratings: session_end). reviewed_at may be in the past (history replayed). parts: ${cfg.rateParts}. ` +
        "Returns per review card_id, rating and next_due (local time); verbose: true adds direction, state, ISO times and interval_days (next due − reviewed_at). " +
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
        verbose: verboseFlag,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => {
      const res = await store.rate(a.reviews as never, { tz });
      return a.verbose ? res : leanRate(res, tz);
    }),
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
        "Answers typed in the phone UI with 'Grade later', oldest first: card_id, direction, shown_text (the face shown), full form, accept, parts, trap, notes, the learner's answer, answered_at (local). verbose: true adds note_id, deck, all faces, extra. Grade with rate.",
      inputSchema: z.object({
        deck: short().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        verbose: verboseFlag,
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: ro,
    },
    wrap(async ({ verbose, tz: _, ...a }, tz) => {
      const res = await store.pendingGrading(a);
      return verbose ? res : leanPending(res, tz);
    }),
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

  registerNudgeTool(server, store, nudge as never);
  registerLessonHistoryTool(server, store);
  registerTeachingTool(server, store);
  registerStaleWordsTool(server, store);
  registerRegradeTool(server, store);
  registerNewCardSettingsTool(server, store);
}

/**
 * A word-language connector from its config: tools_hash and server_version (hashed from a probe
 * registration, like the Japanese connector) and the per-request server builder.
 */
export async function makeWordConnector<S extends object>(cfg: WordConnectorConfig) {
  const name = `flash-mcp-${cfg.code}`;
  const ids: Ids = { serverVersion: "", toolsHash: "" };
  const probe = new McpServer({ name, version: "probe" });
  registerWordTools(probe, undefined as unknown as AnyWordStore, cfg, ids);
  ids.toolsHash = await hashToolDefs(listToolDefs(probe));
  ids.serverVersion = serverVersion(ids.toolsHash);
  return {
    toolsHash: ids.toolsHash,
    serverVersion: ids.serverVersion,
    build: (store: S): McpServer => {
      const server = new McpServer(
        { name, version: ids.serverVersion },
        { instructions: `${cfg.instructions}\n\nGrading (get_due, rate, session_end):\n${cfg.rules}` },
      );
      registerWordTools(server, store as unknown as AnyWordStore, cfg, ids);
      refuseUnknownFields(server);
      return server;
    },
  };
}
