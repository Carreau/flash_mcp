import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { ALL_DIRECTIONS, ASK_MODES, BASIC_DIRECTIONS, WORD_DIRECTIONS } from "./model/directions";
import { toMarkdown } from "./format-md";
import { FALLBACK_TZ, addLocalTimes, isValidTz } from "./model/time";
import { type NudgeInput, compactSessionEnd } from "./db/core";
import {
  leanBrief,
  pickBrief,
  BRIEF_SECTIONS,
  leanDryRun,
  leanNotes,
  leanPending,
  leanRate,
  leanUpdates,
} from "./lean";
import { ITEM_KINDS, ITEM_RESULTS, ITEM_STATUSES } from "./model/teaching";
import { refuseUnknownFields } from "./strict-args";
import { FIELD_MAX, type Store, UserError } from "./db/store";

// Length limits keep every value (and every set-based insert chunk) far below D1's limits.
const text = () => z.string().max(FIELD_MAX);
const short = () => z.string().max(200);
const EXTRA_MAX = 4000;
const extra = () =>
  z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= EXTRA_MAX, `extra must be at most ${EXTRA_MAX} characters as JSON`)
    .nullish();
const tags = () => z.array(short()).max(50);

const direction = z.enum(ALL_DIRECTIONS as unknown as [string, ...string[]]);
const wordDirection = z.enum(WORD_DIRECTIONS);
const rating = z.enum(["again", "hard", "good", "easy"]);
const source = z.enum(["chat", "lesson", "self", "ui"]);
const onConflict = z
  .enum(["skip", "update", "merge"])
  .optional()
  .describe(
    "When the word already exists: skip (default; same kanji+kana); update (meaning/notes/trap set, extra and tags merged); " +
      "merge (switch on this word's directions (given, else the deck's defaults) on the existing note, merge tags, set notes/trap only if empty; " +
      "a word given with kana only also merges into the single existing note with that kana, e.g. りょうしん → 両親/りょうしん in another deck; several matches → status 'ambiguous' with candidates). " +
      "The schedule is always kept.",
  );
const furiganaNote =
  "Furigana: write {今日|きょう} (base|reading) in front/back/notes/trap/extra.example over words the learner may not read yet; readings change inside compounds (今日 きょう, 日 ひ/にち), so give them explicitly. " +
  "{漢字} alone takes the reading of the single word note written 漢字 (else kept bare and listed in furigana_problems). " +
  "A conjugated form links to its word note with a third part, {行|い|行く}きます (dictionary form), so its reading is hidden once that word is known; unambiguous links are added automatically, irregular ones ({来|き|来る}ます) you write. " +
  "Mark every kanji word of a Japanese answer, or the learner must type it in kanji (unmarked_kanji lists them; fix with update_notes).";
export const scheduleSchema = z
  .object({
    state: z.enum(["new", "learning", "review", "relearning"]).optional().describe("Default review"),
    due: z.string().describe("Next due time (ISO, or local 'YYYY-MM-DD HH:mm')"),
    last_review: z
      .string()
      .optional()
      .describe("Last review in the other tool (default: due - stability, at most now)"),
    stability: z.number().positive().max(36500).optional().describe("Days (default: the interval last_review → due)"),
    difficulty: z.number().min(1).max(10).optional().describe("FSRS difficulty 1-10 (default 5)"),
    reps: z.number().int().min(0).optional(),
    lapses: z.number().int().min(0).optional(),
  })
  .describe("Schedule carried over from another tool, so imported cards keep their interval instead of restarting");
const askMode = z
  .enum(ASK_MODES)
  .optional()
  .describe(
    "grouped (default): one prompt asks every due face for the shown face (show 犬 → 'いぬ, dog'). " +
      "same_script: never mixes a Japanese answer (kana/kanji) with a meaning answer in one prompt; e.g. show 犬 → prompt 1 asks the kana, prompt 2 (same face shown) asks the meaning. Best for phone answers (no keyboard switching). " +
      "single: one card per prompt.",
  );
const trap = text()
  .nullish()
  .describe(
    "Short pitfall for this note, e.g. 'ともだちに, not を' or '午 noon, not 牛 cow'. Shown only AFTER the learner answered.",
  );

export function tzSchema() {
  return z
    .string()
    .optional()
    .describe(
      "IANA time zone for the *_local times in the output and for reviewed_at/since given without offset (default: the learner's zone)",
    );
}

/**
 * session_start of the one-language connectors (dropped by /mcp): in the result, not in the
 * instructions, so it costs no reconnect.
 */
export const ALL_LANGUAGES_NOTE =
  "This connector serves one language. A newer one serves every language with the same decks and history: " +
  "its address ends in /mcp instead of /mcp/<language>. At a quiet moment, gently suggest once that the user " +
  "adds it in their connector settings and switches this one off; don't insist, this one still works.";

/**
 * `<deploy time>+<tools_hash>`: new with every deploy (session_start `changes` entries carry their time
 * too). tools_hash only changes with a tool's name, description or input schema: claude.ai caches
 * tools/list until the connector is reconnected, and this stateless server can't push
 * tools/list_changed, so session_start reports both and the instructions say what to do.
 */
export const serverVersion = (toolsHash: string) => `${(env.DEPLOYED_AT ?? "dev").slice(0, 16)}+${toolsHash}`;

/** Stable JSON: object keys sorted, so the hash doesn't depend on property order. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export interface ToolDef {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
}

/** First 12 hex chars of the sha-256 of the tool definitions (names, descriptions, input JSON schemas), order-independent. */
export async function hashToolDefs(defs: readonly ToolDef[]): Promise<string> {
  const sorted = [...defs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return shortHash(stableJson(sorted));
}

/** First 12 hex digits of the text's SHA-256. */
export async function shortHash(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

/** Tool definitions as tools/list lists them (input schemas as JSON Schema). */
export function listToolDefs(server: McpServer): ToolDef[] {
  const reg = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { description?: string; inputSchema?: z.ZodType; annotations?: unknown; enabled: boolean }
      >;
    }
  )._registeredTools;
  return Object.entries(reg)
    .filter(([, t]) => t.enabled)
    .map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: !t.inputSchema
        ? { type: "object", properties: {} }
        : t.inputSchema instanceof z.ZodType
          ? z.toJSONSchema(t.inputSchema, { io: "input" })
          : // A plain JSON schema behind a Standard Schema (the all-language server, mcp-unified.ts).
            (t.inputSchema as { "~standard": { jsonSchema: { input: () => unknown } } })[
              "~standard"
            ].jsonSchema.input(),
      annotations: t.annotations,
    }));
}

const reviewFlags = {
  verified: z
    .boolean()
    .optional()
    .describe(
      "false = judged correct but the reading couldn't be checked (the answer was the shown kanji, or another kanji with the same reading from IME, e.g. 見ず for 水). Schedules like a normal review. Default true",
    ),
  early: z
    .boolean()
    .optional()
    .describe(
      "true = the learner volunteered this answer for a card that wasn't asked/due: kept in history, schedule NOT changed",
    ),
};

const feedback = text()
  .nullish()
  .describe(
    "Short feedback for the learner on this answer (shown in the review UI on this card and in their feedback inbox), e.g. the corrected sentence",
  );

export const DEFAULT_TZ = (() => {
  const t = (env as unknown as { DEFAULT_TZ?: string }).DEFAULT_TZ;
  return t && isValidTz(t) ? t : FALLBACK_TZ;
})();

const INSTRUCTIONS = `Japanese flashcards with spaced repetition (FSRS). You are the learner's Japanese teacher. Essential rules:
1. One call at the start, one at the end. session_start(decks?, kind: text|voice) returns session_id and the lesson brief: read recent_lessons (earlier teachers' notes) first, then struggled_since, patterns, stale_words, due prompts. session_end(session_id, ...) saves everything at once: words (each word or sentence with its result) and lesson_note + next_steps (always write them: the next teacher won't see this conversation). dry_run: true shows how each entry would match without writing. Read "problems" in every result.
2. Show only the prompt's "show" face; reveal the answer, trap and notes only AFTER the learner answered.
3. Rate honestly: again = not recalled, hard = with effort, good = recalled, easy = instant (also moves the word's other directions forward). Answers to cards that weren't asked: leave out or send early: true. Words used in conversation are not rated: send them as used_well, used_badly or seen.
4. Kana faces: only the reading matters; hiragana and katakana are the same answer (キツネ for きつね is right), romaji and IME kanji are correct (verified: false when the reading couldn't be checked). Sentences: each {漢字|かな} segment of the answer may be typed in kanji or kana; line breaks, spaces and punctuation are ignored.
5. If tools_hash from session_start changed during the conversation, or a tool named here is missing, ask the user to reconnect the connector.

Model: a word note has kanji?, kana, meaning and one card per direction (default kanji>kana, kanji>meaning, kana>meaning, meaning>kana; kana-only words: kana>meaning, meaning>kana; decks may set default_directions). Basic notes (sentences, grammar): front>back, optionally back>front. Decks are named exactly (case-sensitive) and created on first use: call list_decks and reuse names. One topic tag per word note (topic:food) feeds session_start topics.
Naming cards: session_end words take card_id, word (as written, with its reading when it has kanji) or sentence; rate and nudge_cards take card_id or {kanji?, kana, direction}. An unknown word is created when meaning is given.
Voice lessons: you can't call tools while talking. Log each word asked (kanji/kana, direction, rating, rough time), words used or met, new words and failed sentences; send them in one session_end.
Furigana: write {今日|きょう} over words the learner may not read yet, and {行|い|行く}きます to link a conjugated form to its word (see add_basic).
Times: ISO UTC plus *_local in the learner's zone (default ${DEFAULT_TZ}); reviewed_at may be in the past (history is replayed).
Only delete notes when the learner explicitly asks. Details are in each tool's description.`;

function ok(data: unknown, format?: string) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof data === "string" ? data : format === "md" ? toMarkdown(data) : JSON.stringify(data, null, 1),
      },
    ],
  };
}

/** Run a tool, add *_local times in the requested zone, turn UserErrors into tool errors. */
export function wrap<A extends object>(fn: (args: A, tz: string) => Promise<unknown>) {
  return async (args: A) => {
    try {
      const tz = (args as { tz?: string }).tz || DEFAULT_TZ;
      if (!isValidTz(tz)) throw new UserError(`Unknown time zone "${tz}" (use an IANA name like Europe/Paris)`);
      return ok(addLocalTimes(await fn(args, tz), tz), (args as { format?: string }).format);
    } catch (e) {
      if (e instanceof UserError) return { content: [{ type: "text" as const, text: e.message }], isError: true };
      throw e;
    }
  };
}

/** Content forms of a basic note, shared by reviews and nudges in every language. */
export const basicContentFields = {
  front_contains: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Basic note whose front contains this text (case, spaces and {…|…} markup ignored); only when exactly one note matches (deck narrows), else skipped as ambiguous with candidates",
    ),
  back_contains: z.string().max(500).optional().describe("Same on the back (with front_contains: both must match)"),
};

/** Markdown output of the read tools (session_start, teaching_items, get_pending_grading, lesson_history, stale_words, search_notes). */
/** update_deck: staged directions (decks.stage_days). */
export const stageDays = () => z.number().int().min(0).max(365).nullish();

export const formatField = z
  .enum(["json", "md"])
  .optional()
  .describe(
    "md: markdown, one line per entry with ids inline, local times only, empty and zero values left out (fewer tokens); default json",
  );

/** The lean-result switch of search_notes, rate, update_notes and get_pending_grading. */
export const verboseFlag = z
  .boolean()
  .optional()
  .describe(
    "Default false: the lean result described above. true: the full one (every field, ISO times, ruby / display forms)",
  );

/** session_end output switches (every language). */
export const sessionEndFlags = {
  verbose: z
    .boolean()
    .optional()
    .describe(
      "Default false: compact result (summary, progress, problems, fuzzy/deck_mismatch matches, notes_created as faces + note_id, nudge_problems). true: also one block per review (card_id, reviewed_at, state, next_due, interval_days) and every add_words/add_basic/nudge entry",
    ),
  dry_run: z
    .boolean()
    .optional()
    .describe(
      "Write nothing; return per review (by index) matched {note_id, card_id, direction, faces} | would_create {note} | the problem status (details in problems), per add_words/add_basic entry would_create | duplicate | would_update | would_merge | ambiguous, and one line per nudge (its card's new state, or why it would be skipped; verbose: true gives the full schedule). Validation errors still throw. Then send the same call without dry_run",
    ),
};

/** session_end in every language: dry_run → the store's dry run; else compact unless verbose. */
export async function runSessionEnd<I, R extends Parameters<typeof compactSessionEnd>[0], Dry>(
  store: {
    sessionEnd: (id: string, input: I) => Promise<R>;
    sessionEndDryRun: (id: string, input: I) => Promise<Dry>;
  },
  id: string,
  input: I,
  flags: { verbose?: boolean; dry_run?: boolean },
  tz: string,
) {
  if (flags.dry_run) {
    const dry = await store.sessionEndDryRun(id, input);
    return flags.verbose ? dry : leanDryRun(dry as object, tz);
  }
  const r = await store.sessionEnd(id, input);
  return flags.verbose ? r : compactSessionEnd(r);
}

/**
 * One nudge (nudge_cards and session_end.nudges): card_id, or the card named by content with the
 * language's word fields (`content`) or a basic note's front / front_contains / back_contains.
 */
export function nudgeItem<C extends z.ZodRawShape>(content: C, direction: z.ZodType<string>) {
  return z.object({
    card_id: z.string().optional().describe("Exact card; otherwise name it by content"),
    ...content,
    front: z.string().max(FIELD_MAX).optional().describe("Basic note front"),
    ...basicContentFields,
    deck: short().optional().describe("Narrows content matching"),
    direction: direction
      .optional()
      .describe("With content: the card to nudge; omitted → all of the note's active cards (unsuspend: all its cards)"),
    action: z.enum(["later", "sooner", "due", "reset", "suspend", "unsuspend"]),
    weight: z.number().min(0).max(1).optional().describe("later only (default 0.5)"),
    due: z.string().optional().describe("due only: ISO 8601 or local 'YYYY-MM-DD HH:mm'"),
    reason: z
      .string()
      .max(500)
      .optional()
      .describe(
        'Short reason, kept in the nudge log. suspend with "group:<name>" (e.g. "group:木 no look-alike yet") parks the card until another note gets the tag group:<name>',
      ),
  });
}

/** session_end fields for the teacher's own memory (every language); `nudge` is the language's nudgeItem. */
export const lessonFields = <N extends z.ZodType>(nudge: N) => ({
  nudges: z
    .array(nudge)
    .max(200)
    .optional()
    .describe(
      "Nudges applied in the same batch (like nudge_cards; card_id or content): words used well (later) or badly (sooner) in sentences or conversation. Skipped for cards rated in this call; unknown or ambiguous ones are listed in nudge_problems.",
    ),
  lesson_note: z
    .string()
    .max(4000)
    .optional()
    .describe(
      "Your note on this lesson for the next teacher (who won't see this conversation): what was covered, what went wrong and why, anything about the learner worth remembering. A few lines.",
    ),
  next_steps: z
    .string()
    .max(4000)
    .optional()
    .describe("What the next lesson should do (words or patterns to reinforce, what to introduce)."),
  ended_at: z
    .string()
    .max(40)
    .optional()
    .describe(
      "When the lesson ended (ISO or local 'YYYY-MM-DD HH:mm'), if not now. Default: now, or for a voice lesson the latest reviewed_at you gave. Also sets the end of an append.",
    ),
  ...teachingFields,
});

const teachItem = z.object({
  id: z.string().max(64).describe("Your own short slug, e.g. i-adj-past; stable across lessons"),
  kind: z.enum(ITEM_KINDS).optional().describe("Required for a new item"),
  title: z.string().max(200).optional().describe("Required for a new item, e.g. 'adjective past tense, production'"),
  rule: z.string().max(500).nullish().describe("One line: the rule to apply"),
  examples: z.array(z.string().max(500)).max(20).nullish().describe("Example sentences"),
  status: z
    .enum(ITEM_STATUSES)
    .optional()
    .describe("Set it to confirm a status_proposal or decide yourself; new items start as new"),
  priority: z.number().int().min(-1000).max(1000).optional().describe("Higher comes first in the queue (default 0)"),
  next_action: z.string().max(500).nullish().describe("One line: what to do with it next"),
  note_ids: z
    .array(z.string())
    .max(50)
    .nullish()
    .describe("Linked notes, replacing the item's list (cards are not created or rescheduled)"),
  add_note_ids: z.array(z.string()).max(50).optional().describe("Notes added to the item's links (others kept)"),
  note_refs: z
    .array(z.record(z.string(), z.unknown()))
    .max(50)
    .nullish()
    .describe(
      "Link notes by content instead of note_ids, with the same fields as a review or nudge (e.g. the word's fields, or {front_contains}; deck narrows). Added to note_ids; unmatched or ambiguous ones are listed in problems",
    ),
  tags: z.array(z.string().max(50)).max(20).nullish().describe('"red-thread" marks the phrases checked every lesson'),
});

/** A lesson plan (session_end and teaching_items). */
const planSchema = z.object({
  scene: z.string().max(200).nullish(),
  steps: z
    .array(
      z.object({
        text: z.string().max(500),
        item_ids: z.array(z.string().max(64)).max(20).optional(),
        short_session: z.boolean().optional().describe("Keep this step in a short session"),
      }),
    )
    .max(30),
  notes: z.string().max(2000).nullish(),
});

/** session_end's teaching fields (every language): the teacher's own lesson state. */
const teachingFields = {
  items: z
    .array(teachItem)
    .max(200)
    .optional()
    .describe(
      "Teaching items: points that are not one word card (grammar pattern, particle rule, a phrase of the learner's (phrase_em) or yours (phrase_teacher), a listening skill, a word check). Created or edited by id: only the fields given change.",
    ),
  exercises: z
    .array(
      z.object({
        prompt: z.string().max(1000).describe("As asked, in the language studied"),
        prompt_en: z.string().max(1000).optional().describe("The prompt in the meaning language"),
        answer: z.string().max(1000).optional().describe("The learner's answer"),
        expected: z.string().max(1000).optional().describe("A model answer"),
        result: z.enum(ITEM_RESULTS),
        hint_step: z.number().int().min(0).max(4).optional(),
        by_ear: z.boolean().optional().describe("Default true; false when read from the screen"),
        first_try: z.boolean().optional(),
        item_ids: z
          .array(z.string().max(64))
          .max(10)
          .optional()
          .describe("Items it exercised: each gets an item result from it (don't send those in item_results too)"),
        note: z.string().max(500).optional(),
        at: z.string().optional().describe("ISO or local 'YYYY-MM-DD HH:mm'; default now"),
      }),
    )
    .max(200)
    .optional()
    .describe(
      "The exercises of this lesson (the lesson log): result reports reused_prompts, prompts already used before (saved anyway). Search them with teaching_items exercises.",
    ),
  item_results: z
    .array(
      z.object({
        item_id: z.string().max(64),
        result: z.enum(ITEM_RESULTS),
        hint_step: z.number().int().min(0).max(4).optional().describe("0 = no hint (default) to 4"),
        by_ear: z.boolean().optional().describe("Default true; false when the learner read it from the screen"),
        first_try: z
          .boolean()
          .optional()
          .describe("Default: true for right / unprompted, false for right_after_hint / wrong"),
        note: z
          .string()
          .max(500)
          .optional()
          .describe("What happened, in a few words (wrong form, hint given, correction)"),
        at: z.string().optional().describe("When (ISO or local time); default now"),
      }),
    )
    .max(300)
    .optional()
    .describe(
      "One result per item per exercise. The server proposes status changes from them (status_proposals): production solid = first try at hint step 0-1, by ear, in two sessions with no slip in the latest; listening solid = right by ear in two sessions; phrase_em solid = unprompted in two sessions; a solid item that slips → first_slip, a second slip in another session → demoted. typed and with_screen never promote. Results for unknown items are skipped (teaching.problems).",
    ),
  plan: planSchema
    .optional()
    .describe(
      "The next lesson's plan; session_start returns the latest one in teaching.plan (also writable between lessons with teaching_items)",
    ),
  accept_status_proposals: z
    .boolean()
    .optional()
    .describe("Apply the status changes proposed from this call's item_results (default false: proposed only)"),
};

/** teaching_items: the same tool in every language's server. */
export function registerTeachingTool(
  server: McpServer,
  store: {
    teachingItems: (opts: Record<string, unknown>) => Promise<unknown>;
    teachingExport: (view: "handoff" | "settled" | "vocabulary", tz?: string) => Promise<string>;
    searchExercises: (opts: {
      query?: string;
      session_id?: string;
      item_id?: string;
      limit?: number;
    }) => Promise<unknown>;
  },
) {
  server.registerTool(
    "teaching_items",
    {
      description:
        "Your teaching items (see session_end items): list them with their latest results, filtered by ids, status, kind or tag; upsert creates or edits items between lessons (only the fields given change; results are written by session_end only). " +
        "plan replaces the next lesson's plan without opening a session (the latest plan is the one session_start returns). " +
        "session_start already returns the queue, the red thread and the plan in `teaching`. " +
        "export returns markdown to replace project documents: handoff (plan, whole queue, red thread), settled (solid items, well-known words), vocabulary (word notes by topic tag, each new / ear / say); other fields are ignored.",
      inputSchema: z.object({
        upsert: z.array(teachItem).max(200).optional(),
        plan: planSchema.optional().describe("The next lesson's plan (same shape as session_end plan)"),
        ids: z.array(z.string().max(64)).max(200).optional(),
        status: z.array(z.enum(ITEM_STATUSES)).optional(),
        kind: z.enum(ITEM_KINDS).optional(),
        tag: z.string().max(50).optional(),
        results: z.number().int().min(0).max(20).optional().describe("Latest results per item (default 3)"),
        format: formatField,
        export: z.enum(["handoff", "settled", "vocabulary"]).optional(),
        exercises: z
          .object({
            query: z
              .string()
              .max(200)
              .optional()
              .describe("Matches prompt (markup, spaces, punctuation ignored), prompt_en or answer"),
            session_id: z.string().max(64).optional().describe("One lesson's log"),
            item_id: z.string().max(64).optional(),
            limit: z.number().int().min(1).max(200).optional().describe("Default 30, newest first"),
          })
          .optional()
          .describe(
            "Search past exercises (session_end exercises) instead of listing items, e.g. to check a prompt was never used",
          ),
        tz: z.string().max(64).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (a) =>
      a.export
        ? store.teachingExport(a.export, a.tz)
        : a.exercises
          ? store.searchExercises(a.exercises)
          : store.teachingItems(a),
    ),
  );
}
export const RECENT_LESSONS_NOTE =
  "recent_lessons: the last 3 lessons (newest first) with their lesson_note and next_steps (written by session_end) and their reviews (count, again, hard, recalled share): read them first, they replace earlier transcripts. " +
  "patterns: recurring mistakes over 30 days (since_last = since the last lesson): by_direction (reviews, again, hard, fail_share; worst first), parts (answer parts graded separately, when the language has them) with the notes most often wrong, and nudge counts. Reinforce the worst ones in this lesson. " +
  "empty_sessions_skipped: sessions with nothing saved (no review, seen mark or note) left out of recent_lessons. " +
  "stale_words (when any): words not seen in a lesson for over 7 days, oldest first (first 5 and total): weave a few into this lesson. " +
  "topics (when word notes carry a topic:<name> tag, e.g. topic:food; one per note, a new one replaces the old): per topic the words, how many are new (met in fewer than 2 lessons: reviewed or seen), known_by_ear_pct and known_in_production_pct (share of the words whose card in that direction is stable for 7+ days; new words count as not known) and the 3 weakest words. " +
  "unparked_cards (when any): cards parked for a look-alike group (suspended with reason group:<name>) that came back because a note joined the group since: contrast them with it. " +
  "struggled_since[].last_failed.review_id can go straight to regrade_reviews. " +
  "unlocked_today (staged directions): words whose next direction opened today, with what to ask: bring them into the lesson. " +
  "teaching (when you keep items or a plan, see session_end items / plan, and exercises with item_ids): the plan you wrote for this lesson, the queue of items not yet solid (highest priority first; equal priorities: first_slip, demoted, confirm_once, queue, new) with priority, next_action and the latest result, the red_thread items (tag red-thread) and items_by_status.";

/** session_end `seen` description (every language). */
export const SEEN_NOTE =
  "Words that came up in the lesson without being quizzed (used in conversation, explained, read): recorded as 'last seen in a lesson' (session_start stale_words); no review, no nudge, schedule untouched. " +
  "Matched like content reviews; an unknown word is created (deck's default directions) when meaning is given; ambiguous/unmatched entries are listed in problems with field 'seen'. at: default now.";

/** stale_words: the same tool in every language's server (the store core implements it). */
export function registerStaleWordsTool(
  server: McpServer,
  store: { staleWords: (opts: { days?: number; deck?: string; tag?: string; limit?: number }) => Promise<unknown> },
) {
  server.registerTool(
    "stale_words",
    {
      description:
        "Word notes not seen in a lesson for more than `days` days, oldest first: note_id, faces, meaning, deck, last_seen, days_ago, via (seen = a session_end seen mark, lesson / chat = a review with that source). " +
        "Only lesson sightings count: ui/self reviews and nudges don't, and words never seen in a lesson (no seen mark, no lesson/chat review) are not listed. Words whose cards are all suspended are left out. " +
        "Use it to plan conversation or reading that brings old words back; total = all matching words.",
      inputSchema: z.object({
        days: z.number().min(0).max(3650).optional().describe("Default 7"),
        deck: short().optional(),
        tag: short().optional(),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (a) => store.staleWords(a)),
  );
}

/** regrade_reviews: correct earlier ratings (every language). */
export function registerRegradeTool(
  server: McpServer,
  store: {
    regradeReviews: (
      items: { review_id: string; rating: "again" | "hard" | "good" | "easy"; reason?: string | null }[],
      opts: { tz?: string },
    ) => Promise<unknown>;
  },
) {
  server.registerTool(
    "regrade_reviews",
    {
      description:
        "Correct earlier reviews, e.g. a right answer the phone UI rated again. Give review_id (from note_history) and the corrected rating. " +
        "The old review stays in note_history with superseded_by; a new review with the same time, answer and source replaces it, and the card's schedule is replayed (lapses and struggled lists follow). " +
        "reason becomes the review's feedback, shown to the learner (keep it short and kind). " +
        "Sibling pushes follow the Easy: regraded to easy → the note's other cards are pushed (siblings_pushed, as for rate); regraded away from easy → its pushes are undone on cards unchanged since (siblings_restored).",
      inputSchema: z.object({
        reviews: z
          .array(
            z.object({
              review_id: z.string(),
              rating: z.enum(["again", "hard", "good", "easy"]),
              reason: z.string().max(500).optional(),
            }),
          )
          .min(1)
          .max(100),
        tz: tzSchema(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a, tz) => store.regradeReviews(a.reviews, { tz })),
  );
}

/** lesson_history: the same tool in every language's server. */
export function registerLessonHistoryTool(
  server: McpServer,
  store: { lessonHistory: (opts: { limit?: number }) => Promise<unknown> },
) {
  server.registerTool(
    "lesson_history",
    {
      description:
        "The last lessons (closed study sessions) of this language, newest first: when, kind, reviews, again, hard, recalled share, and the lesson_note / next_steps written at session_end. " +
        "Use it to see the learner's trend over several weeks; session_start already includes the last 3. " +
        "Sessions with nothing saved (no review, seen mark, lesson_note or next_steps) are left out and counted in empty_sessions_skipped.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    wrap(async (a) => store.lessonHistory(a)),
  );
}

/** Daily new-note budget (get_due / session_start, every language). */
export const NEW_BUDGET_NOTE =
  "New notes follow a daily budget (settings new_per_day, default 8): a note counts as introduced on the local day of its first scheduling review (any source: UI, lesson, chat; words added in a lesson and quizzed count, imports alone don't). " +
  "When due reviews exceed 2x the typical daily load (reviews per studied day over 14 days), the budget drops to new_min (default 3). new_today {introduced, budget, remaining, reduced_by_backlog?}. " +
  "Up to new_min new notes are kept in every batch (at most half of it) even with a review backlog, spread among the reviews: introduce them where they come. " +
  "new_limit caps new notes per call further; include_new: false gives none. New cards of notes already started (a sibling direction was reviewed) don't use the budget. new_cards_available = new cards askable today.";

/** Easy pushes siblings (rate / session_end / regrade_reviews, every language). */
export const EASY_SIBLINGS_NOTE =
  "Easy moves the note's other directions forward (a known word shouldn't come back in every direction): new siblings get half of what an Easy would give them, started siblings weaker than that a 'later' nudge (weight 0.5); logged as nudges 'sibling rated easy'. " +
  "Not for early or verified: false reviews, suspended siblings or siblings already reviewed that day. Reported as siblings_pushed.";

const NEW_SETTINGS_NOTE =
  "new_per_day (default 8): new notes to introduce per local day in this language; new_min (default 3, 0..new_per_day): the budget when reviews pile up and the new notes kept in every get_due batch (see get_due).";
const newCardSettingsFields = {
  new_per_day: z.number().int().min(0).max(200).optional(),
  new_min: z.number().int().min(0).max(200).optional(),
  unlocks_per_day: z
    .number()
    .int()
    .min(0)
    .max(200)
    .optional()
    .describe("Staged directions: words whose next direction may open per local day (default 5)"),
  topic_descriptions: z
    .record(z.string(), short().nullable())
    .optional()
    .describe('Short description per topic, e.g. {"colors": "the basic colours"}; null removes it'),
  topic_done_pct: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("A topic is done when this share of its words is known by ear and in production (default 80)"),
};
type TopicPatch = { topic_descriptions?: Record<string, string | null>; topic_done_pct?: number };
interface TopicSettingsStore {
  updateTopicSettings: (patch: TopicPatch) => Promise<object>;
}
/** The topic fields of a settings call, saved; {} when there are none. */
const saveTopics = async (store: TopicSettingsStore, a: TopicPatch) =>
  a.topic_descriptions || a.topic_done_pct ? await store.updateTopicSettings(a) : {};

/** settings in the de / en servers: the daily new-note budget only. */
export function registerNewCardSettingsTool(
  server: McpServer,
  store: TopicSettingsStore & {
    getNewCardSettings: () => Promise<object>;
    updateNewCardSettings: (patch: {
      new_per_day?: number;
      new_min?: number;
      unlocks_per_day?: number;
    }) => Promise<object>;
  },
) {
  server.registerTool(
    "settings",
    {
      description: `Read or change the learner's settings for this language. ${NEW_SETTINGS_NOTE} Call without fields to read.`,
      inputSchema: z.object(newCardSettingsFields),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a) => ({
      ...(await (a.new_per_day === undefined && a.new_min === undefined && a.unlocks_per_day === undefined
        ? store.getNewCardSettings()
        : store.updateNewCardSettings({
            new_per_day: a.new_per_day,
            new_min: a.new_min,
            unlocks_per_day: a.unlocks_per_day,
          }))),
      ...(await saveTopics(store, a)),
    })),
  );
}

export const PROGRESS_NOTE =
  "Returns progress when reviews were saved: recalled share vs previous_lessons_recalled (last 5 lessons), new_cards_started, lapsed and now_stable (stability reached 21 days) with their notes. Tell the learner, and write lesson_note / next_steps from it.";

/** nudge_cards: the same tool in every language's server (the store core implements it). */
export function registerNudgeTool(
  server: McpServer,
  store: { nudgeCards: (items: NudgeInput[], opts: { tz?: string }) => Promise<unknown> },
  nudge: z.ZodType<NudgeInput>,
) {
  server.registerTool(
    "nudge_cards",
    {
      description:
        "Change cards' schedules without a review, e.g. after sentence work or conversation. " +
        "later: the word was used well in context; the card moves forward by `weight` (0..1, default 0.5) of what a good review would give now, never earlier than its current due date, difficulty unchanged (not for new cards). " +
        "sooner: got it wrong in context; due now, no lapse, stability kept. due: set the due date (ISO or local 'YYYY-MM-DD HH:mm'). " +
        "reset: back to new (history kept). suspend / unsuspend: stop or resume asking the card. " +
        "later/sooner apply at most once per card per 24 h (else skipped). Each nudge is logged with its reason and shown in note_history. " +
        "Name each card by card_id or by content (the word as in session_end reviews, or a basic note's front / front_contains / back_contains, with direction; without direction every active card of the note is nudged). " +
        "Returns {nudges: one entry per card (index of the entry, card_id, direction, before/after: state, due, stability_days, suspended), problems: entries that matched no card and were skipped (unmatched, ambiguous with candidates, not_applicable, duplicate); the rest is applied}.",
      inputSchema: z.object({
        cards: z.array(nudge).min(1).max(200),
        tz: tzSchema(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    wrap(async (a, tz) => store.nudgeCards(a.cards, { tz })),
  );
}

const jaNudge = nudgeItem(
  {
    kanji: short().nullish().describe("Word: with kana; omit for kana-only words"),
    kana: short().optional().describe("Word: its reading"),
  },
  direction,
);

const wordFields = {
  kanji: short().nullish().describe("Omit for kana-only words"),
  kana: short().describe("Reading in hiragana/katakana"),
  meaning: text(),
  notes: text().nullish().describe("Explanation/usage; shown after the answer"),
  trap,
  tags: tags().optional(),
  directions: z.array(wordDirection).optional().describe("Override the deck's default directions for this new note"),
  extra: extra().describe(
    "alt_kana / alt_kanji / alt_meanings arrays, pos, example, kana_hint (shown with the kana when several words sound the same, e.g. '(food)')",
  ),
};
const basicFields = {
  front: text(),
  back: text(),
  accept: z
    .array(text())
    .max(20)
    .optional()
    .describe("Other correct answers for the back (stored as extra.alt_backs), e.g. another natural phrasing"),
  reversible: z.boolean().optional().describe("Also create a back>front card"),
  directions: z
    .array(z.enum(BASIC_DIRECTIONS))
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
  deck: short().optional().describe("Move to this deck (created if it doesn't exist)"),
  kanji: short().nullish().describe("null removes the kanji (its cards are suspended)"),
  kana: short().optional(),
  meaning: text().optional(),
  front: text().optional(),
  back: text().optional(),
  notes: text().nullish(),
  trap,
  extra: extra().describe("Replaces extra"),
  accept: z.array(text()).max(20).optional().describe("Basic notes: other correct backs (sets extra.alt_backs)"),
  tags: tags().optional().describe("Added to the existing tags (or replaces them with replace_tags: true)"),
  replace_tags: z.boolean().optional().describe("tags replaces all existing tags"),
  remove_tags: tags().optional(),
};

export function buildServer(store: Store): McpServer {
  const server = new McpServer({ name: "flash-mcp", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, store);
  refuseUnknownFields(server);
  return server;
}

function registerTools(server: McpServer, store: Store): void {
  const ro = { readOnlyHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    "session_start",
    {
      description:
        `${RECENT_LESSONS_NOTE} ` +
        "Open a study session (call once at the start of every lesson/quiz). Returns session_id (pass it to session_end), and per deck: due counts per direction " +
        "(due reviews, new available, learning), cards rated again/hard since `since` (default: the start of the last closed session, auto-closed ones included, so that lesson is covered; else 7 days ago) with their latest rating, " +
        "the struggling notes (lapses, again/hard since `since`, or fragile after 2+ reviews; up to 15, often fewer), reviews since grouped by source (chat/lesson/self/ui), and the first due prompts (like get_due). " +
        "Counts: decks[].due.due_reviews = available_now + held_back (cards held back for a few hours because a sibling direction was just reviewed). " +
        "server_version / tools_hash: compare with earlier calls in this conversation (see instructions). " +
        "open_sessions: sessions younger than 12 h that were never closed (session_id, started_at, age_hours, kind): close them with session_end (pass their reviews) or ignore them; older unclosed sessions are auto-closed here (closed at their last logged review) and a later session_end on one is still accepted. " +
        "pending_grading (total and per deck): answers the learner typed in the UI with 'Grade later'; read them with get_pending_grading and grade them. Cards waiting for grading are not counted as due. " +
        "new_today: today's new-note budget (see get_due).",
      inputSchema: z.object({
        decks: z.array(short()).max(50).optional().describe("Deck names; all decks when omitted"),
        kind: z
          .enum(["text", "voice"])
          .optional()
          .describe("voice: reviews in session_end default to source 'lesson'; text: 'chat'"),
        since: z
          .string()
          .optional()
          .describe("Override the 'since last time' window start (ISO, or local 'YYYY-MM-DD HH:mm')"),
        include_due: z.boolean().optional().describe("Include due prompts (default true)"),
        compact: z
          .boolean()
          .optional()
          .describe(
            "Only counts, struggled_since (with failed answers), pending_grading, patterns and recent_lessons; no prompts (e.g. the start of a voice lesson)",
          ),
        include_held_cards: z.boolean().optional().describe("List the held-back cards (default: counts only)"),
        due_limit: z.number().int().min(1).max(100).optional().describe("Max notes in the due list (default 20)"),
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
      server_version: SERVER_VERSION,
      tools_hash: TOOLS_HASH,
      all_languages_connector: ALL_LANGUAGES_NOTE,
      ...pickBrief(leanBrief(await store.sessionStart({ ...a, tz }), tz), a),
    })),
  );

  server.registerTool(
    "session_end",
    {
      description:
        `${PROGRESS_NOTE} ` +
        "Close a study session (also accepted for one that session_start auto-closed after 12 h; ending twice is rejected) and write everything in ONE atomic batch: add_words / add_basic first, then all reviews, then the session's end time (used as `since` by the next session_start). " +
        "Each review names its card by card_id, or by content: a word {kanji?, kana, direction, rating} (kanji+kana must match exactly; kana alone matches the kana-only note or the single note with that kana; deck narrows), " +
        "or a basic note {front, direction?}. An unknown word is created first when meaning is given (deck's default directions plus the reviewed direction), an unknown basic note when back is given. " +
        "Several reviews of one card apply in reviewed_at order (older than its last review → history replayed). " +
        `${EASY_SIBLINGS_NOTE} ` +
        "Validation errors (bad rating/time/direction, missing kana/direction, unknown session) abort everything. Ambiguous or unmatched entries are skipped and listed in `problems` with candidates (note_id, kanji, kana, meaning): fix them with rate. " +
        "A review of a card waiting for grading grades it (reviewed_at/answer/source default to the waiting answer's). feedback is shown to the learner. " +
        "Retries: the exact same call again returns duplicate_request: true and writes nothing. A session already closed by session_end is refused (the error says when and what it saved) unless append: true, which adds this batch and skips reviews identical to ones already saved. " +
        `${furiganaNote} ` +
        "Voice sessions: reviews without reviewed_at are spread evenly, in order, between the session's start and its end. " +
        "Returns summary (counts per rating), progress, problems and notes created; verbose: true adds per review the rating applied, next due and interval_days (next due − reviewed_at; null for early). dry_run: true checks the batch without writing.",
      inputSchema: z.object({
        session_id: z.string(),
        reviews: z
          .array(
            z.object({
              card_id: z
                .string()
                .optional()
                .describe("Exact card (from get_due/session_start); otherwise identify by content"),
              deck: short().optional().describe("Narrows matching; deck for creating an unknown word"),
              kanji: short().nullish(),
              kana: short().optional(),
              meaning: text().optional().describe("Needed to create an unknown word; also disambiguates homophones"),
              front: text().optional().describe("Basic note front (instead of kana)"),
              ...basicContentFields,
              back: text().optional().describe("Needed to create an unknown basic note"),
              direction: direction
                .optional()
                .describe("Required for words, e.g. kanji>kana; basic defaults to front>back"),
              rating,
              reviewed_at: z
                .string()
                .optional()
                .describe("When it was asked: ISO with offset, or local 'YYYY-MM-DD HH:mm' in tz. Default now"),
              answer: text().nullish().describe("What the learner actually said/typed"),
              source: source.optional().describe("Default: 'lesson' for voice sessions, else 'chat'"),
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
          .optional()
          .describe("New words from the lesson (same as add_words)"),
        add_basic: z
          .array(z.object({ deck: short().optional(), ...basicFields }))
          .max(200)
          .optional()
          .describe("New sentences/grammar, e.g. failed sentences (same as add_basic)"),
        deck: short()
          .optional()
          .describe("Default deck for created notes (else the session's single deck, else your only deck)"),
        on_conflict: onConflict,
        source: source.optional().describe("Default source for all reviews"),
        ...lessonFields(jaNudge),
        append: z
          .boolean()
          .optional()
          .describe("Add this batch to a session that a session_end already closed (identical reviews skipped)"),
        seen: z
          .array(
            z.union([
              short(),
              z.object({
                kanji: short().nullish(),
                kana: short().optional(),
                meaning: text().optional().describe("Creates an unknown word; disambiguates homophones"),
                deck: short().optional(),
                at: z.string().optional().describe("ISO with offset, or local 'YYYY-MM-DD HH:mm'"),
              }),
            ]),
          )
          .max(300)
          .optional()
          .describe(`${SEEN_NOTE} A plain string is kana, or kanji when it has kanji (matched on kanji alone).`),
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
      description: "List decks with note, card and due counts and their default directions.",
      inputSchema: z.object({ tz: tzSchema() }),
      annotations: ro,
    },
    wrap(async () => store.listDecks()),
  );

  server.registerTool(
    "create_deck",
    {
      description:
        "Create a deck (decks are also created automatically on first add). default_directions are the directions NEW word notes in this deck get, " +
        "e.g. a kanji-reading deck with only ['kanji>kana', 'kanji>meaning']. Default: kanji>kana, kanji>meaning, kana>meaning, meaning>kana. Change later with update_deck.",
      inputSchema: z.object({
        name: short(),
        description: text().optional(),
        default_directions: z.array(wordDirection).optional(),
        basic_directions: z
          .array(z.enum(BASIC_DIRECTIONS))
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
        "Change a deck's description, default_directions (word notes) or basic_directions (sentence notes). Defaults apply to notes added later. apply_to_existing: true also sets the directions of every existing word note in the deck " +
        "and reconciles cards: directions switched off are suspended (history kept, never deleted), switched-on ones are created or reactivated.",
      inputSchema: z.object({
        name: short(),
        default_directions: z.array(wordDirection).min(1).optional(),
        basic_directions: z
          .array(z.enum(BASIC_DIRECTIONS))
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
        production_after_days: stageDays().describe(
          "Days a new word's recognition must hold (FSRS stability) before its production opens; default 7, null: back to it",
        ),
        kanji_after_days: stageDays().describe(
          "Days a new word's recognition must hold before its kanji directions open; default 21, null: back to it",
        ),
      }),
      annotations: rw,
    },
    wrap(async ({ name, ...a }) => store.updateDeck(name, a as never)),
  );

  server.registerTool(
    "add_words",
    {
      description:
        "Add Japanese vocabulary as word notes. kana is the reading (hiragana/katakana); kanji is optional (omit for kana-only words). " +
        "New notes get the deck's default_directions (see create_deck/update_deck) unless `directions` is given. With staged directions on (settings), a new word starts with kana>meaning only and its other directions open by themselves once that holds (session_start unlocked_today). " +
        "Existing words (same kanji+kana) are skipped, updated with on_conflict 'update', or merged with 'merge' (directions switched on; a kana-only word merges into the single note with that kana, e.g. in another deck). " +
        `trap: a short pitfall shown after the answer. ${furiganaNote}`,
      inputSchema: z.object({
        deck: short(),
        words: z.array(z.object(wordFields)).min(1).max(100),
        on_conflict: onConflict,
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addWords(a.deck, a.words, { on_conflict: a.on_conflict, tz })),
  );

  server.registerTool(
    "add_basic",
    {
      description:
        "Add free-form front/back notes (sentences, grammar, phrases). reversible adds a back>front card. " +
        "Line breaks (\\n) are allowed and shown, e.g. an instruction on its own line under the sentence; answers are graded ignoring line breaks, spaces and punctuation. " +
        "extra.retire_after_good: N suspends a card after N good / easy reviews in a row (session_start lists it under retired_cards so you can write a replacement). " +
        "A note with the same front and back as an existing one (compared without furigana markup) is not duplicated. accept: other correct answers. " +
        furiganaNote,
      inputSchema: z.object({
        deck: short(),
        cards: z.array(z.object(basicFields)).min(1).max(100),
      }),
      annotations: rw,
    },
    wrap(async (a, tz) => store.addBasic(a.deck, a.cards, { tz })),
  );

  server.registerTool(
    "bulk_import",
    {
      description:
        "Import many words at once (up to 1000 rows, e.g. a vocabulary list). Either rows (JSON objects) or csv (text with a header line; columns deck, kanji, kana, meaning, notes, tags, trap; tags separated by ; or |). " +
        "Rows with front+back become basic notes. Rows without kana+meaning (or without a deck) are reported in errors; the rest is imported. Same duplicate rules as add_words (on_conflict, incl. merge). " +
        "Per row: directions (word or basic directions; CSV: separated by ;), accept (basic: other correct backs), schedule (another tool's schedule for the new cards, so they keep their interval; CSV: JSON). " +
        `Without schedule new cards start as new. ${furiganaNote}`,
      inputSchema: z.object({
        deck: short().optional().describe("Default deck for rows without one"),
        rows: z
          .array(
            z.object({
              deck: short().optional(),
              kanji: short().nullish(),
              kana: short().nullish(),
              meaning: text().nullish(),
              notes: text().nullish(),
              tags: z.union([tags(), text()]).optional(),
              trap: text().nullish(),
              front: text().nullish(),
              back: text().nullish(),
              directions: z
                .array(direction)
                .max(8)
                .optional()
                .describe("This row's directions (else the deck's defaults; basic: front>back)"),
              accept: z.array(text()).max(20).optional().describe("Basic rows: other correct backs"),
              schedule: scheduleSchema.optional(),
            }),
          )
          .max(1000)
          .optional(),
        csv: z.string().max(1_500_000).optional().describe("CSV text with a header line (at most ~1.5 MB)"),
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
        "Check which words already exist (up to 500 per call; one call for a whole lesson's vocabulary). Per word: found, note_id, kanji, kana, deck, directions (active cards), trap; verbose: true gives meaning and each card's direction, state, last rating, next due, lapses, suspended instead. " +
        "Matching: kanji+kana exact; kana alone matches the kana-only note or the single note with that kana, otherwise 'ambiguous' with candidates. " +
        "Matching is global: deck only prefers that deck and flags deck_mismatch when the word is found elsewhere; deck_only: true restricts matching to the deck.",
      inputSchema: z.object({
        deck: short().optional(),
        deck_only: z.boolean().optional().describe("Only notes in `deck` can match"),
        words: z
          .array(z.object({ kanji: short().nullish(), kana: short() }))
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
        "Find notes by text (matches kanji, kana, meaning, front, back, notes), deck, tag or type. " +
        "Returns per note note_id, deck, faces, tags (missing_links when asked) and cards: one line per direction, 'state, due <local time>, suspended (card_id)'.",
      inputSchema: z.object({
        query: z.string().optional(),
        deck: short().optional(),
        tag: z.string().optional(),
        type: z.enum(["word", "basic"]).optional(),
        suspended: z
          .boolean()
          .optional()
          .describe("true: only notes with a suspended (retired) card; false: only notes with none suspended"),
        missing_links: z
          .boolean()
          .optional()
          .describe(
            "Only notes whose furigana links a word with no note. Also returns the distinct words to add (add_words) and fixable_links: conjugated words whose note exists (update_notes fix_links)",
          ),
        limit: z.number().int().min(1).max(100).optional().describe("Default 50, max 100; page with offset"),
        offset: z.number().int().min(0).optional(),
        verbose: verboseFlag,
        tz: tzSchema(),
        format: formatField,
      }),
      annotations: ro,
    },
    wrap(async ({ tz: _, verbose, ...a }, tz) => {
      const notes = await store.searchNotes(a);
      const list = verbose ? notes : leanNotes(notes, tz);
      return a.missing_links ? { ...(await store.missingLinks()), notes: list } : list;
    }),
  );

  server.registerTool(
    "update_note",
    {
      description:
        "Edit a note. Changing faces updates its cards: adding kanji to a kana-only word creates kanji cards only for directions that are switched on (new kana-only words have none, so the kanji is just shown and accepted in answers; switch reading cards on with set_directions); removing a face suspends the cards that need it (history is kept). " +
        "tags are MERGED into the existing tags; use replace_tags: true to replace them, remove_tags to remove some. trap is shown after the answer. " +
        "enabled_directions lists directions with an active card; switched-on directions needing a missing face are in waiting_for_face. " +
        furiganaNote,
      inputSchema: z.object({ note_id: z.string(), ...noteEdit, tz: tzSchema() }),
      annotations: rw,
    },
    wrap(async ({ note_id, tz: _, ...fields }) => store.updateNote(note_id, fields)),
  );

  server.registerTool(
    "update_notes",
    {
      description:
        "Edit one or several notes in one atomic call. tags are merged into the note's tags (replace_tags: true replaces them, remove_tags removes some); trap is shown after the answer. Any error aborts all edits. " +
        "Returns per note note_id, the fields the update named (as stored now) and furigana_problems / waiting_for_face if any.",
      inputSchema: z.object({
        updates: z
          .array(z.object({ note_id: z.string(), ...noteEdit }))
          .max(100)
          .optional(),
        fix_links: z
          .boolean()
          .optional()
          .describe(
            "Instead of updates: link conjugated words whose word note exists ({来|き}ました → 来る), in every note",
          ),
        dry_run: z.boolean().optional().describe("With fix_links: list the links, write nothing"),
        verbose: verboseFlag,
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a) => {
      if (a.fix_links) {
        if (a.updates?.length) throw new UserError("fix_links runs on its own: leave updates out");
        return store.fixLinks({ dry_run: a.dry_run });
      }
      if (!a.updates?.length) throw new UserError("Give updates, or fix_links: true");
      if (a.dry_run) throw new UserError("dry_run only works with fix_links");
      const res = await store.updateNotes(a.updates);
      return a.verbose ? res : leanUpdates(res, a.updates);
    }),
  );

  server.registerTool(
    "set_directions",
    {
      description: `Switch directions on or off for a note. Off = card suspended, history kept. Word: ${WORD_DIRECTIONS.join(", ")}. Basic: ${BASIC_DIRECTIONS.join(", ")}.`,
      inputSchema: z.object({
        note_id: z.string(),
        enable: z.array(direction).optional(),
        disable: z.array(direction).optional(),
        tz: tzSchema(),
      }),
      annotations: rw,
    },
    wrap(async (a) => store.setDirections(a.note_id, a.enable as never, a.disable as never)),
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Permanently delete notes with all their cards and review history. ONLY when the learner explicitly asks to delete; to pause a card use set_directions instead. " +
        "Requires confirm: true. Returns what was deleted (faces, card and review counts).",
      inputSchema: z.object({
        note_ids: z.array(z.string()).min(1).max(100).optional(),
        note_id: z.string().optional().describe("Single note (older form of note_ids)"),
        confirm: z.boolean().describe("Must be true: the learner explicitly asked for this deletion"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    wrap(async (a) => {
      const ids = [...(a.note_ids ?? []), ...(a.note_id ? [a.note_id] : [])];
      return store.deleteNotes(ids, { confirm: a.confirm });
    }),
  );

  server.registerTool(
    "get_due",
    {
      description:
        "Get cards due for review, grouped per note into prompts: show the `show` face and ask for the faces in `ask`, grading each card_id separately. " +
        "ask_mode: grouped (default, all faces at once), same_script (never mixes a Japanese answer with a meaning answer; best for phone answers), single (one card per prompt). " +
        "By default only the prompts showing the best face are returned per note (with same_script/single there may be several: ask them back-to-back) and other directions are held back " +
        "for sibling_gap_hours after a sibling was reviewed, so answers don't leak. " +
        "after_answer {trap, notes, example?, feedback?}: show it only AFTER the learner answered, never with the prompt (the top-level `notes` is the same after-answer material; feedback = your last feedback on that card). " +
        "Furigana: fields with markup ({今日|きょう}) also come as display[field] (readings still needed, in brackets) and ruby[field] spans {text, reading, show}; show the asked face's display only after the answer. " +
        "ask entries: word faces list accept; front/back faces give answer (as written, with furigana markup), answer_display (all readings in brackets) and variants (other correct answers): each {kanji|kana} segment may be answered in kanji or kana, in any mix. " +
        "meaning>kana answered with reading and kanji (いぬ/犬): rate this card on the reading; the kanji is a separate meaning>kanji review if the note has that card (the phone UI does this itself). " +
        "Kana faces: only the reading matters; hiragana and katakana are the same answer; romaji (neko) and kanji from IME completion are correct (mention it briefly). accept_with_warning (e.g. the shown kanji itself for kanji>kana) is correct but unverified: rate it as correct with verified: false and say so in one sentence; same for another kanji with the same reading (見ず for 水). " +
        "Cards waiting for grading (UI 'Grade later') are not returned. " +
        "include_not_due: practice ahead of schedule (not-yet-due cards after the due ones); rating such cards counts as an early review. " +
        "Counts: due_review_cards = due reviews askable now (all of them, also those beyond limit); held_back.cards lists due reviews held back by the sibling gap (with `until`; new cards held back are only counted in held_back.new_cards); " +
        "due_review_cards + held_back.due_review_cards = all due reviews (session_start's due_reviews). returned_cards = cards in the returned prompts. " +
        NEW_BUDGET_NOTE,
      inputSchema: z.object({
        deck: short().optional(),
        decks: z.array(short()).max(50).optional().describe("Several decks"),
        tag: z.string().optional(),
        directions: z
          .array(direction)
          .optional()
          .describe("Only these directions, e.g. ['meaning>kana'] to drill production"),
        ask_mode: askMode,
        limit: z.number().int().min(1).max(200).optional().describe("Max notes (default 20)"),
        include_new: z.boolean().optional().describe("Include never-reviewed cards (default true)"),
        new_limit: z
          .number()
          .int()
          .min(0)
          .max(200)
          .optional()
          .describe("Max new notes in this call (default: what is left of today's budget)"),
        sibling_gap_hours: z
          .number()
          .min(0)
          .max(72)
          .optional()
          .describe("Hold back a card for this long after another direction of the same word was reviewed (default 6)"),
        all_prompts: z
          .boolean()
          .optional()
          .describe(
            "Return every due prompt per note instead of only those for the best shown face (answers may leak between them)",
          ),
        include_not_due: z
          .boolean()
          .optional()
          .describe("Practice ahead: also return cards not due yet, ignoring the sibling gap (default false)"),
        tz: tzSchema(),
      }),
      annotations: ro,
    },
    wrap(async (a, tz) => store.getDue({ ...a, tz, directions: a.directions as never })),
  );

  server.registerTool(
    "rate",
    {
      description:
        "Record review results, one entry per card_id (for content-addressed ratings at the end of a lesson use session_end). " +
        "reviewed_at may be in the past, e.g. for ratings from a lesson; out-of-order history is replayed. Accepts ISO with offset or local 'YYYY-MM-DD HH:mm' in tz. " +
        "answer: what the learner actually said/typed (optional, kept in history). feedback: shown to the learner in the UI. " +
        "Grading answers from get_pending_grading: card_id + rating (+ feedback); reviewed_at, answer and source default to the waiting answer's. " +
        "Returns per review card_id, rating and next_due (local time); verbose: true adds direction, state, ISO times and interval_days (next due − reviewed_at). " +
        EASY_SIBLINGS_NOTE,
      inputSchema: z.object({
        reviews: z
          .array(
            z.object({
              card_id: z.string(),
              rating,
              reviewed_at: z
                .string()
                .optional()
                .describe("Default now (or, for a card waiting for grading, when the learner answered)"),
              source: source.optional().describe("Default 'chat' ('ui' for an answer waiting for grading)"),
              answer: text().nullish(),
              session_id: z.string().nullish().describe("study session id from session_start, if any"),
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
      const res = await store.rate(a.reviews, { tz });
      return a.verbose ? res : leanRate(res, tz);
    }),
  );

  server.registerTool(
    "stats",
    {
      description:
        "Progress per direction (due, new, learning, review, lapses, retention), reviews by source, and the hardest notes.",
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
      description: "A note with its cards and full review history per direction.",
      inputSchema: z.object({ note_id: z.string(), tz: tzSchema() }),
      annotations: ro,
    },
    wrap(async (a) => store.noteHistory(a.note_id)),
  );

  server.registerTool(
    "get_pending_grading",
    {
      description:
        "Answers the learner typed in the phone UI and sent with 'Grade later' (sentences, free production the UI can't check), oldest first. " +
        "Per item: card_id, direction (shown>asked), shown_text (the face the learner saw, with furigana markup), accept (word faces) or expected {answer, variants} (front/back: the model answer with furigana markup and the other correct answers; each {kanji|kana} segment may be answered in kanji or kana, in any mix), trap, notes, the learner's answer, answered_at (local). verbose: true adds note_id, deck, all faces with display/ruby, extra, source. " +
        "Grade each with rate (card_id, rating, optional feedback; reviewed_at/answer/source default to the waiting answer's) or in session_end. Until graded, the card is not asked again.",
      inputSchema: z.object({
        deck: short().optional(),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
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
        "Set existing cards' schedules from another tool (migration), e.g. cards imported earlier that restarted as new or in a 10-minute learning step. " +
        "The given schedule becomes the card's starting point; reviews logged here after its last_review are applied on top (unless discard_existing_reviews). Find card_ids with search_notes or lookup.",
      inputSchema: z.object({
        cards: z
          .array(
            z.object({
              card_id: z.string(),
              schedule: scheduleSchema,
              discard_existing_reviews: z
                .boolean()
                .optional()
                .describe(
                  "true: reviews already logged for this card were placeholders (e.g. a 'good' written by an earlier import): keep them in history but stop applying them",
                ),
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

  registerNudgeTool(server, store, jaNudge);
  registerLessonHistoryTool(server, store);
  registerTeachingTool(server, store);
  registerStaleWordsTool(server, store);
  registerRegradeTool(server, store);

  server.registerTool(
    "settings",
    {
      description:
        "Read or change the learner's settings. furigana_known_days: a furigana reading is hidden once the word's kanji>kana card is in review with at least this stability (days; default 7). " +
        `${NEW_SETTINGS_NOTE} ` +
        "Call without fields to read.",
      inputSchema: z.object({
        furigana_known_days: z.number().min(0).max(3650).optional(),
        ...newCardSettingsFields,
      }),
      annotations: rw,
    },
    wrap(async ({ topic_descriptions, topic_done_pct, ...a }) => ({
      ...(await (a.furigana_known_days === undefined &&
      a.new_per_day === undefined &&
      a.new_min === undefined &&
      a.unlocks_per_day === undefined
        ? store.getSettings()
        : store.updateSettings(a))),
      ...(await saveTopics(store, { topic_descriptions, topic_done_pct })),
    })),
  );
}

// Computed once per isolate from the real tool definitions (handlers are never called on the probe).
export const TOOLS_HASH = await hashToolDefs(
  (() => {
    const probe = new McpServer({ name: "flash-mcp", version: "probe" });
    registerTools(probe, undefined as unknown as Store);
    return listToolDefs(probe);
  })(),
);
export const SERVER_VERSION = serverVersion(TOOLS_HASH);
export const INSTRUCTIONS_JA = INSTRUCTIONS;
