// session_end as teachers see it on /mcp: one list of words, each with its result. It is turned into the
// languages' own session_end input (reviews, nudges, seen, add_words, add_basic), which is still accepted
// as it is: a teacher who hasn't reconnected since 4 Dec 2026 sends that.
import { z } from "zod";
import type { LangCode } from "./languages";
import { ITEM_RESULTS } from "./model/teaching";
import { unknownFieldsError } from "./strict-args";

const RESULTS = ["again", "hard", "good", "easy", "used_well", "used_badly", "seen", "new"] as const;
const text = () => z.string().max(2000).optional();
const short = () => z.string().max(200).optional();

const entry = z.object({
  card_id: short().describe("From session_start or get_due; else name the card with word or sentence"),
  word: short().describe("As written; a new word may carry its forms ('der Tisch, -e')"),
  reading: short().describe("Japanese: the kana of a word with kanji"),
  sentence: text().describe("A sentence card's front"),
  sentence_part: short().describe("Or a part of it that no other card has"),
  result: z.enum(RESULTS),
  direction: short().describe("The direction asked, e.g. meaning>kana; needed for a rated word without card_id"),
  answer: text().describe("What the learner said or typed"),
  feedback: text().describe("Shown to the learner with this card"),
  meaning: text().describe("Adds the word if it is unknown; also tells words that look the same apart"),
  back: text().describe("Adds the sentence if it is unknown"),
  pos: short().describe("Part of speech, when two words are written the same"),
  parts: z.record(z.string(), z.boolean()).optional().describe("Parts graded apart, e.g. {article: false}"),
  early: z.boolean().optional().describe("Answered without being asked: kept, schedule unchanged"),
  verified: z.boolean().optional().describe("false: right, but the reading couldn't be checked"),
  trap: text().describe("New note: short pitfall, shown after the answer"),
  notes: text().describe("New note: shown after the answer"),
  tags: z.array(z.string().max(200)).max(50).optional().describe("New note, e.g. topic:food"),
  deck: short(),
  at: short().describe("When: ISO or local 'YYYY-MM-DD HH:mm'"),
});
type Entry = z.infer<typeof entry>;

const schema = z.object({
  session_id: z.string(),
  words: z.array(entry).max(300).optional().describe("Every word or sentence of the lesson, in order"),
  lesson_note: z.string().max(4000).optional().describe("For the next teacher: what was covered, what went wrong, why"),
  next_steps: z.string().max(4000).optional().describe("What the next lesson should do"),
  exercises: z
    .array(
      z.object({
        prompt: z.string().max(1000).describe("As asked, in the language studied"),
        prompt_en: z.string().max(1000).optional(),
        answer: z.string().max(1000).optional(),
        expected: z.string().max(1000).optional(),
        result: z.enum(ITEM_RESULTS),
        hint_step: z.number().int().min(0).max(4).optional(),
        by_ear: z.boolean().optional().describe("Default true"),
        first_try: z.boolean().optional(),
        item_ids: z.array(z.string().max(64)).max(10).optional().describe("Teaching items it tested"),
        note: z.string().max(500).optional(),
        at: z.string().optional(),
      }),
    )
    .max(200)
    .optional()
    .describe("Prompts you asked and how they went; reused ones are reported"),
  items: z
    .array(z.record(z.string(), z.unknown()))
    .max(200)
    .optional()
    .describe("Teaching items to create or edit: same fields as teaching_items upsert"),
  plan: z.record(z.string(), z.unknown()).optional().describe("Next lesson's plan: same as teaching_items plan"),
  accept_status_proposals: z.boolean().optional().describe("Apply the item status changes this lesson suggests"),
  deck: short().describe("For new notes"),
  ended_at: short().describe("When the lesson ended, if not now"),
  append: z.boolean().optional().describe("Add to a lesson already closed"),
  dry_run: z.boolean().optional().describe("Show how each entry would match, write nothing"),
  verbose: z.boolean().optional(),
  tz: z.string().max(64).optional(),
});

export const sessionEndTool = {
  description:
    "Close the lesson and save everything in one call: each word or sentence with its result, and your notes for the next teacher. " +
    "result: again | hard | good | easy for a card you asked; used_well | used_badly for a word used in conversation (its next review moves later / sooner); seen: it only came up; new: just add it. " +
    "Entries that match no card, or several, are skipped and listed in problems (index = place in words): fix them with rate. Errors save nothing. Sending the same call twice is safe. " +
    "Returns progress: tell the learner.",
  inputSchema: z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>,
};

const LISTS = ["reviews", "nudges", "seen", "add_words", "add_basic"] as const;
type List = (typeof LISTS)[number];
/** Per list of the languages' input: the place in `words` each entry came from. */
type Origin = Record<List, number[]>;
type Json = Record<string, unknown>;

/** The word's own fields in this language. */
function wordFields(lang: LangCode, e: Entry): Json {
  if (lang === "en") return { word: e.word, pos: e.pos };
  if (lang !== "ja") return { lemma: e.word, pos: e.pos };
  return /\p{Script=Han}/u.test(e.word!) ? { kanji: e.word, kana: e.reading } : { kana: e.word };
}

/** One entry as [list, input], or what is wrong with it. */
function expand(lang: LangCode, e: Entry): [List, Json | string] | string {
  const named = [e.card_id, e.word, e.sentence ?? e.sentence_part].filter((x) => x != null).length;
  if (!named) return "give card_id, word or sentence";
  if (named > 1) return "give only one of card_id, word and sentence";
  const { result, deck, at, trap, notes, tags, meaning, back, direction } = e;
  if (e.word && lang === "ja" && result !== "seen" && /\p{Script=Han}/u.test(e.word) && !e.reading)
    return `give the reading of ${e.word}`;
  const name: Json = e.card_id
    ? { card_id: e.card_id }
    : e.word
      ? wordFields(lang, e)
      : { front: e.sentence, front_contains: e.sentence_part };
  if (result === "new") {
    if (e.word) return meaning ? ["add_words", { ...name, meaning, deck, trap, notes, tags }] : "new needs meaning";
    return e.sentence && back
      ? ["add_basic", { front: e.sentence, back, deck, trap, notes, tags }]
      : "new needs word and meaning, or sentence and back";
  }
  if (result === "seen") {
    if (!e.word) return "seen is for words: give word";
    // Kanji without its reading: matched on the kanji alone.
    if (lang === "ja" && name.kanji && !name.kana && !meaning && !deck && !at) return ["seen", e.word];
    return ["seen", { ...name, meaning, deck, at }];
  }
  if (result === "used_well" || result === "used_badly")
    return ["nudges", { ...name, deck, direction, action: result === "used_well" ? "later" : "sooner" }];
  const { answer, feedback, parts, early, verified } = e;
  const created = { meaning: e.word ? meaning : undefined, back, trap, notes, tags };
  return [
    "reviews",
    { ...name, ...created, deck, direction, rating: result, reviewed_at: at, answer, feedback, parts, early, verified },
  ];
}

/**
 * A session_end call with `words` as the language's own input, and where each entry came from; the call
 * as it is when it has no `words`; or the error to return.
 */
export function expandSessionEnd(lang: LangCode, call: Json): { args: Json; origin?: Origin } | { error: string } {
  if (call.words === undefined) return { args: call };
  const unknown = unknownFieldsError(schema, call);
  if (unknown) return { error: unknown };
  const parsed = schema.safeParse(call);
  if (!parsed.success) return { error: `Nothing was written: ${z.prettifyError(parsed.error)}` };
  const { words = [], ...rest } = parsed.data;
  const origin: Origin = { reviews: [], nudges: [], seen: [], add_words: [], add_basic: [] };
  const lists: Partial<Record<List, unknown[]>> = {};
  const errors: string[] = [];
  words.forEach((e, i) => {
    const r = expand(lang, e);
    if (typeof r === "string") return void errors.push(`words[${i}]: ${r}`);
    const [list, input] = r;
    (lists[list] ??= []).push(
      typeof input === "string" ? input : Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
    );
    origin[list].push(i);
  });
  if (errors.length) return { error: `Nothing was written:\n${errors.join("\n")}` };
  return { args: { ...rest, ...lists }, origin };
}

/** The result's indexes, as places in `words`. */
export function wordIndexes(result: Json, origin: Origin): Json {
  const at = (list: List, i: unknown) => origin[list][i as number] ?? i;
  const fix = (key: string, list: (x: Json) => List) => {
    const v = result[key];
    if (!Array.isArray(v)) return {};
    return {
      [key]: v.map((x: unknown) => {
        if (typeof x === "string") return x.replace(/^#(\d+)/, (_, n) => `#${String(at(list({}), Number(n)))}`);
        const o = x as Json;
        return "index" in o ? { ...o, index: at(list(o), o.index) } : o;
      }),
    };
  };
  const field = (x: Json) => (LISTS.includes(x.field as List) ? (x.field as List) : "reviews");
  return {
    ...result,
    ...fix("problems", field),
    ...fix("reviews", () => "reviews"),
    ...fix("fuzzy", () => "reviews"),
    ...fix("deck_mismatch", () => "reviews"),
    ...fix("nudges", () => "nudges"),
    ...fix("nudge_problems", () => "nudges"),
    ...fix("seen", () => "seen"),
    ...fix("add_words", () => "add_words"),
    ...fix("add_basic", () => "add_basic"),
  };
}
