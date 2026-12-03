import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { makeUser, testClock } from "./helpers";

// teaching_items export (teacher, 3 Dec): markdown views that replace the project documents.

const time = testClock("2026-12-03T09:00:00Z");
let ja: Store;
let de: StoreDe;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

const setAll = (table: string, stability: number) =>
  env.DB.prepare(`UPDATE ${table} SET stability = ?, state = 2`).bind(stability).run();

describe("teaching export", () => {
  it("handoff: the plan, the whole queue and the red thread", async () => {
    await ja.teachingItems({
      upsert: [
        { id: "te", kind: "grammar", title: "te-form", priority: 2, next_action: "drill by ear" },
        { id: "ga", kind: "grammar", title: "が vs は", status: "solid", rule: "new info → が" },
        { id: "hi", kind: "phrase_em", title: "はじめまして", tags: ["red-thread"] },
      ],
      plan: { scene: "café", steps: [{ text: "warm up", item_ids: ["te"] }], notes: "keep it short" },
    });
    const md = await ja.teachingExport("handoff");
    expect(md).toContain("# Handoff (ja, 2026-12-03 10:00 (Europe/Paris))");
    expect(md).toContain("## Plan (written 2026-12-03)\nscene: café\n1. warm up [te]\nnotes: keep it short");
    expect(md).toContain(
      "## Queue (2)\n- **te-form** (grammar · new · p2 · te) — next: drill by ear\n- **はじめまして**",
    );
    expect(md).toContain("## Red thread (1)");
    expect(md).not.toContain("が vs は");
  });

  it("settled: solid items and well-known words", async () => {
    await ja.teachingItems({
      upsert: [{ id: "ga", kind: "grammar", title: "が vs は", status: "solid", rule: "new info → が" }],
    });
    await ja.addWords("D", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    await setAll("cards", 30);
    await ja.addWords("D", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]); // new: not well known
    const md = await ja.teachingExport("settled");
    expect(md).toContain("## Solid items (1)\n- **が vs は** (grammar, since 2026-12-03; ga) — new info → が");
    expect(md).toContain("## Well-known words (1; every card stable 21+ days)\n- 犬 いぬ — dog");
    expect(md).not.toContain("ねこ");
  });

  it("vocabulary: word notes by topic, untagged last (de)", async () => {
    await de.addWords("D", [
      { lemma: "der Tisch", meaning: "table", tags: ["topic:home"] },
      { lemma: "das Brot", meaning: "bread", tags: ["topic:food"] },
      { lemma: "gehen", pos: "verb", meaning: "to go" },
    ]);
    const md = await de.teachingExport("vocabulary");
    expect(md).toMatch(
      /## food \(1\)\n- das Brot — bread · new\n\n## home \(1\)\n- der Tisch — table · new\n\n## No topic \(1\)\n- gehen/,
    );
  });
});
