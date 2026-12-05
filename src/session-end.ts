// session_end as teachers see it on /mcp: one list of words, each with its result. It is turned into the
// languages' own session_end input (reviews, nudges, seen, add_words, add_basic), which is still accepted
// as it is: a teacher who hasn't reconnected since 4 Dec 2026 sends that.
import { z } from "zod";
import type { LangCode } from "./languages";
import { ITEM_RESULTS } from "./model/teaching";
import { unknownFieldsError } from "./strict-args";

const RESULTS = ["again", "hard", "good", "easy", "used_well", "used_badly", "seen", "new", "suspend"] as const;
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
  accept: z.array(z.string().max(500)).max(20).optional().describe("New sentence: other accepted answers"),
  extra: z.record(z.string(), z.unknown()).optional().describe("New note: extra fields, e.g. {kana_hint: true}"),
  directions: z.array(z.string().max(40)).max(10).optional().describe("New note: its directions, else the deck's"),
  reason: short().describe("suspend: why, e.g. retired"),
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
    "result: again | hard | good | easy for a card you asked; used_well | used_badly for a word used in conversation (its next review moves later / sooner); seen: it only came up; new: just add it; suspend: retire it (reason). accept, extra and directions shape a note the entry creates. " +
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
function expand(lang: LangCode, e: Entry): [List, Json | string][] | string {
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
  const { accept, extra, directions } = e;
  if (accept && !e.sentence) return "accept is for sentences: give sentence";
  // A new note with more than the review creates: added first (session_end adds before it rates).
  const add = (): [List, Json] | string => {
    if (e.word)
      return meaning
        ? ["add_words", { ...name, meaning, deck, trap, notes, tags, extra, directions }]
        : "new needs meaning";
    return e.sentence && back
      ? ["add_basic", { front: e.sentence, back, deck, trap, notes, tags, accept, extra, directions }]
      : "new needs word and meaning, or sentence and back";
  };
  const first = (): [List, Json][] | string => {
    if (!(accept || extra || directions)) return [];
    if (!(meaning || back)) return "accept, extra and directions are for a new note: give meaning (or back) too";
    const a = add();
    return typeof a === "string" ? a : [a];
  };
  if (result === "new") {
    const a = add();
    return typeof a === "string" ? a : [a];
  }
  if (result === "suspend")
    return e.sentence && !e.card_id
      ? "suspend a sentence by card_id"
      : [["nudges", { ...name, deck, direction, action: "suspend", reason: e.reason }]];
  const pre = first();
  if (typeof pre === "string") return pre;
  if (result === "seen") {
    if (!e.word) return "seen is for words: give word";
    // Kanji without its reading: matched on the kanji alone.
    if (lang === "ja" && name.kanji && !name.kana && !meaning && !deck && !at) return [...pre, ["seen", e.word]];
    return [...pre, ["seen", { ...name, meaning, deck, at }]];
  }
  if (result === "used_well" || result === "used_badly")
    return [...pre, ["nudges", { ...name, deck, direction, action: result === "used_well" ? "later" : "sooner" }]];
  const { answer, feedback, parts, early, verified } = e;
  const created = { meaning: e.word ? meaning : undefined, back, trap, notes, tags };
  const review = { deck, direction, rating: result, reviewed_at: at, answer, feedback, parts, early, verified };
  return [...pre, ["reviews", { ...name, ...created, ...review }]];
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
    for (const [list, input] of r) {
      (lists[list] ??= []).push(
        typeof input === "string"
          ? input
          : Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
      );
      origin[list].push(i);
    }
  });
  if (errors.length) return { error: `Nothing was written:\n${errors.join("\n")}` };
  return { args: { ...rest, ...lists }, origin };
}

const AS: Record<List, string> = {
  reviews: "rated",
  nudges: "nudged",
  seen: "seen",
  add_words: "added",
  add_basic: "added",
};

/** An error naming the languages' lists (add_words[2]), as places in `words`. */
export function wordErrorText(text: string, origin: Origin): string {
  return text.replace(/\b(reviews|nudges|seen|add_words|add_basic)\[(\d+)\]/g, (m, list: List, n: string) => {
    const i = origin[list][Number(n)];
    return i === undefined ? m : `words[${i}]`;
  });
}

/** The result's indexes, as places in `words`; a dry run lists every entry once, in order. */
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
  const out: Json = {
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
  if (!result.dry_run) return out;
  const words: Json[] = [];
  for (const list of LISTS) {
    const v = out[list];
    if (!Array.isArray(v)) continue;
    for (const x of v as unknown[]) {
      if (x && typeof x === "object") words.push({ ...(x as Json), as: AS[list] });
      else words.push({ index: Number(/^#(\d+)/.exec(String(x))?.[1] ?? 0), as: AS[list], entry: x });
    }
    delete out[list];
  }
  words.sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  return { ...out, words };
}
