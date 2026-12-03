import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { promptKey } from "../src/db/teaching";
import { makeUser, testClock } from "./helpers";

// Exercises (teacher, 3 Dec): the lesson log, searchable so a prompt is never reused.

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

type EndReport = {
  teaching?: {
    exercises_saved?: number;
    reused_prompts?: { index: number; times_before: number }[];
    results_saved?: number;
    problems?: { field: string }[];
  };
};

const lesson = async (s: Store | StoreDe, body: Record<string, unknown>) => {
  const { session_id } = await s.sessionStart({ include_due: false });
  time.now += 60_000;
  return { session_id, res: (await s.sessionEnd(session_id, body)) as unknown as EndReport };
};

describe("exercises", () => {
  it("prompt keys ignore furigana, spaces, punctuation and width", () => {
    expect(promptKey("{昨日|きのう}、何を　しましたか？")).toBe(promptKey("昨日何をしましたか"));
    expect(promptKey("Wo ist der Bahnhof?")).toBe("woistderbahnhof");
  });

  it("are saved, give item results, and a reused prompt is reported", async () => {
    await ja.teachingItems({ upsert: [{ id: "past", kind: "grammar", title: "past tense" }] });
    const first = await lesson(ja, {
      exercises: [
        {
          prompt: "{昨日|きのう}、何をしましたか。",
          prompt_en: "What did you do yesterday?",
          answer: "ねました",
          result: "right",
          item_ids: ["past"],
        },
        { prompt: "パンを食べますか。", result: "wrong", by_ear: false, item_ids: ["nope"] },
      ],
    });
    expect(first.res.teaching).toMatchObject({ exercises_saved: 2, results_saved: 1 });
    expect(first.res.teaching!.problems).toEqual([expect.objectContaining({ field: "exercises[1].item_ids" })]);
    expect(first.res.teaching!.reused_prompts).toBeUndefined();

    time.now += 86_400_000;
    const second = await lesson(ja, {
      exercises: [{ prompt: "昨日 何を しましたか?", result: "right_after_hint", hint_step: 2 }],
    });
    expect(second.res.teaching!.reused_prompts).toEqual([
      expect.objectContaining({ index: 0, times_before: 1, first_used_at: "2026-12-03T09:01:00.000Z" }),
    ]);

    // Search: by prompt (furigana ignored), by English, by lesson, by item.
    expect((await ja.searchExercises({ query: "昨日何を" })).total).toBe(2);
    expect((await ja.searchExercises({ query: "yesterday" })).exercises[0]).toMatchObject({
      prompt_en: "What did you do yesterday?",
      answer: "ねました",
      result: "right",
      item_ids: ["past"],
    });
    expect((await ja.searchExercises({ session_id: first.session_id })).total).toBe(2);
    expect((await ja.searchExercises({ item_id: "past" })).total).toBe(1);
    // Newest first.
    expect((await ja.searchExercises({})).exercises[0]).toMatchObject({ result: "right_after_hint", hint_step: 2 });
    // The item got its result from the exercise.
    const items = (await ja.teachingItems({ ids: ["past"] })).items as unknown as { results: { result: string }[] }[];
    expect(items[0]!.results.map((r) => r.result)).toEqual(["right"]);
  });

  it("a lesson with only exercises counts as a lesson; languages are kept apart", async () => {
    await lesson(de, { exercises: [{ prompt: "Wo ist der Bahnhof?", result: "right" }] });
    expect((await de.lessonHistory({ limit: 5 })).lessons).toHaveLength(1);
    expect((await ja.searchExercises({})).total).toBe(0);
    expect((await de.searchExercises({ query: "bahnhof" })).total).toBe(1);
  });

  it("LIKE wildcards in the query are literal", async () => {
    await lesson(de, {
      exercises: [
        { prompt: "eins", prompt_en: "a_b", result: "right" },
        { prompt: "zwei", prompt_en: "axb", result: "right" },
      ],
    });
    expect((await de.searchExercises({ query: "a_b" })).exercises.map((e) => e.prompt)).toEqual(["eins"]);
  });
});
