import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { checkAnswer } from "../src/model/grading";

// Golden tests: pin the Japanese output of the main store calls before the
// store core / language adapter split, so refactors can't change it by accident.
// Generated ids are replaced by <id:N> in order of first appearance; times are
// deterministic (injected clock). Intervals stay short (no "easy", no long
// review intervals) so FSRS fuzz never shows up.

const HOUR = 3_600_000;
let now = Date.parse("2026-11-20T09:00:00Z");
const clock = () => now;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** JSON copy with every UUID replaced by a stable <id:N> placeholder. */
function norm<T>(v: T): unknown {
  const ids = new Map<string, string>();
  const s = JSON.stringify(v).replace(UUID, (m) => {
    if (!ids.has(m)) ids.set(m, `<id:${ids.size + 1}>`);
    return ids.get(m)!;
  });
  return JSON.parse(s);
}

/** Sort a list by its content, ignoring generated ids (for lists whose SQL order has ties). */
function byContent<T extends object>(xs: T[]): T[] {
  const key = (x: T) => JSON.stringify(x, (k, v) => (k.endsWith("_id") ? undefined : v));
  return [...xs].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

async function makeUser() {
  const id = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(id, `${id}@example.com`)
    .run();
  return new Store(env.DB, id, clock);
}

let store: Store;

/**
 * A small Japanese collection:
 * - deck JP: 犬 (all default directions), 紙 / 髪 (same kana かみ), さとう (kana only),
 *   今日 (for furigana), and a basic sentence with furigana markup and an alternative back.
 * - 犬 kanji>kana reviewed at t0 (so its siblings are held back an hour later).
 */
async function seed() {
  await store.createDeck("JP", "Golden deck", null);
  await store.addWords("JP", [
    {
      kanji: "犬",
      kana: "いぬ",
      meaning: "dog",
      trap: "犬 dog, not 大 big",
      notes: "counter: 匹",
      extra: { example: "{犬|いぬ}がいます" },
    },
    { kanji: "紙", kana: "かみ", meaning: "paper" },
    { kanji: "髪", kana: "かみ", meaning: "hair" },
    { kana: "さとう", meaning: "sugar" },
    { kanji: "今日", kana: "きょう", meaning: "today" },
  ]);
  await store.addBasic("JP", [
    {
      front: "It rains today",
      back: "{今日}は{雨|あめ}です",
      accept: ["{今日}、{雨|あめ}が{降|ふ}ります"],
      reversible: true,
    },
  ]);
  const due = await store.getDue({ deck: "JP", limit: 50, new_limit: 50, all_prompts: true });
  const inu = due.items.find((i) => i.faces.kanji === "犬")!;
  const kk = inu.prompts.flatMap((p) => p.ask).find((a) => a.direction === "kanji>kana")!;
  await store.rate([{ card_id: kk.card_id, rating: "good", answer: "いぬ" }]);
  now += HOUR;
}

beforeEach(async () => {
  now = Date.parse("2026-11-20T09:00:00Z");
  store = await makeUser();
});

describe("golden: get_due", () => {
  for (const mode of ["grouped", "same_script", "single"] as const) {
    it(`ask_mode ${mode}`, async () => {
      await seed();
      const res = await store.getDue({ deck: "JP", ask_mode: mode, all_prompts: true, new_limit: 50 });
      expect(norm(res)).toMatchSnapshot();
    });
  }

  it("first prompts only, limits", async () => {
    await seed();
    const res = await store.getDue({ decks: ["JP", "Nope"], limit: 2, new_limit: 1 });
    expect(norm(res)).toMatchSnapshot();
  });
});

describe("golden: sessions", () => {
  it("session_start", async () => {
    await seed();
    const res = await store.sessionStart({ kind: "text", due_limit: 3 });
    expect(norm(res)).toMatchSnapshot();
  });

  it("session_end with ambiguous / unmatched / not_applicable problems, then session_start overview", async () => {
    await seed();
    const s = await store.sessionStart({ kind: "voice", include_due: false });
    now += HOUR;
    const res = await store.sessionEnd(s.session_id, {
      reviews: [
        { kanji: "犬", kana: "いぬ", direction: "kanji>meaning", rating: "good", reviewed_at: "2026-11-20 10:30" },
        { kana: "さとう", direction: "kana>meaning", rating: "again", answer: "salt" },
        { kana: "かみ", direction: "kanji>kana", rating: "good" },
        { kana: "かみ", meaning: "hair", direction: "kanji>meaning", rating: "hard" },
        { kanji: "猫", kana: "ねこ", meaning: "cat", direction: "meaning>kana", rating: "again" },
        { kanji: "猫", kana: "ねこ", direction: "kanji>kana", rating: "good" },
        { kana: "とり", direction: "kana>meaning", rating: "good" },
        { kana: "さとう", direction: "kanji>kana", rating: "good" },
        { front: "It rains today", rating: "again", feedback: "use は" },
        { front: "Unknown sentence", rating: "good" },
        { card_id: "00000000-0000-0000-0000-000000000000", rating: "good" },
      ],
      add_words: [{ kanji: "鳥", kana: "とり", meaning: "bird", notes: "{鳥|とり}が{好|す}き" }],
      add_basic: [{ front: "Good morning", back: "おはよう" }],
    });
    expect(norm(res)).toMatchSnapshot();
    now += 2 * HOUR;
    // since = the lesson start: its untimed voice reviews were spread over the lesson, before its end.
    const next = await store.sessionStart({ include_due: false, since: "2026-11-20T09:00:00Z" });
    // hardest_notes / struggled_since order ties arbitrarily (same lapses, stability, time): sort them by content.
    for (const d of next.decks) {
      d.hardest_notes = byContent(d.hardest_notes);
      d.struggled_since = byContent(d.struggled_since);
    }
    expect(norm(next)).toMatchSnapshot();
    // The same request again: duplicate.
    const again = await store
      .sessionEnd(s.session_id, { reviews: [{ kana: "さとう", direction: "kana>meaning", rating: "good" }] })
      .catch((e: Error) => e.message);
    expect(norm(again)).toMatchSnapshot();
  });
});

describe("golden: lookup", () => {
  it("found / ambiguous / narrowed / not_found / deck_mismatch", async () => {
    await seed();
    await store.addWords("Other", [{ kanji: "水", kana: "みず", meaning: "water" }]);
    const res = await store.lookup({
      verbose: true,
      deck: "JP",
      words: [
        { kanji: "犬", kana: "いぬ" },
        { kana: "かみ" },
        { kanji: "髪", kana: "かみ" },
        { kanji: "神", kana: "かみ" },
        { kana: "さとう" },
        { kana: "ねこ" },
        { kana: "みず" },
        { kana: "ｲﾇ" },
      ],
    });
    expect(norm(res)).toMatchSnapshot();
    expect(
      norm(await store.lookup({ verbose: true, deck: "JP", deck_only: true, words: [{ kana: "みず" }] })),
    ).toMatchSnapshot();
  });
});

describe("golden: add_words on_conflict", () => {
  it("skip / update / merge", async () => {
    await store.createDeck("JP", null, ["kanji>kana", "kanji>meaning"]);
    const first = await store.addWords("JP", [
      { kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["animals"] },
      { kanji: "紙", kana: "かみ", meaning: "paper" },
      { kanji: "髪", kana: "かみ", meaning: "hair" },
      { kana: "さとう", meaning: "sugar", directions: ["kana>meaning"] },
      { kanji: "{今日}", kana: "きょう", meaning: "today", notes: "{今日}は" },
    ]);
    expect(norm(first)).toMatchSnapshot();
    const skip = await store.addWords("JP", [
      { kanji: "犬", kana: "いぬ", meaning: "a dog" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
    ]);
    expect(norm(skip)).toMatchSnapshot();
    const update = await store.addWords(
      "JP",
      [
        {
          kanji: "犬",
          kana: "いぬ",
          meaning: "dog (animal)",
          notes: "n",
          trap: "t",
          tags: ["pets"],
          extra: { pos: "noun" },
        },
      ],
      { on_conflict: "update" },
    );
    expect(norm(update)).toMatchSnapshot();
    const merge = await store.addWords(
      "JP",
      [
        {
          kanji: "犬",
          kana: "いぬ",
          meaning: "hound",
          directions: ["meaning>kana"],
          notes: "ignored: notes already set",
        },
        { kana: "かみ", meaning: "?" },
        { kana: "さとう", meaning: "sugar", directions: ["meaning>kana"], trap: "not salt" },
        { kanji: "鳥", kana: "とり", meaning: "bird" },
      ],
      { on_conflict: "merge" },
    );
    expect(norm(merge)).toMatchSnapshot();
    const notes = await store.searchNotes({ deck: "JP" });
    expect(
      norm(notes.map(({ cards, ...n }) => ({ ...n, cards: cards.map((c) => [c.direction, c.suspended, c.state]) }))),
    ).toMatchSnapshot();
  });
});

describe("golden: bulk_import", () => {
  it("csv with words, basics, errors and schedules", async () => {
    await store.addWords("JP", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const csv = [
      "deck,kanji,kana,meaning,front,back,tags,directions,accept,schedule,trap",
      ",犬,いぬ,dog,,,,,,,",
      ",猫,ねこ,cat,,,animals;pets,kanji>kana,,,",
      ",,,,{今日|きょう}は,today is,,,,,",
      `,水,みず,water,,,,,,"{""state"":""review"",""due"":""2026-11-25"",""stability"":5,""difficulty"":5,""last_review"":""2026-11-18""}",`,
      ",,さとう,,,,,,,,",
      ",,,,Hello,こんにちは,,front>back;back>front,こんちは,,greeting",
      ",魚,さかな,fish,,,,kanji>front,,,",
      "Other,本,ほん,book,,,,,,,",
    ].join("\n");
    const res = await store.bulkImport({ deck: "JP", csv });
    expect(norm(res)).toMatchSnapshot();
    const merged = await store.bulkImport({
      deck: "JP",
      rows: [
        { kanji: "猫", kana: "ねこ", meaning: "cat", directions: ["meaning>kana"] },
        { kana: "ほん", meaning: "book" },
      ],
      on_conflict: "merge",
    });
    expect(norm(merged)).toMatchSnapshot();
  });
});

describe("golden: checkAnswer", () => {
  it("verdict table", () => {
    const cases: [string, string, string[], string?][] = [
      ["kana", "いぬ", ["いぬ"]],
      ["kana", " イヌ ", ["いぬ"]],
      ["kana", "ｶﾒﾗ", ["カメラ"]],
      ["kana", "犬", ["いぬ", "犬"]],
      ["kana", "犬", ["いぬ"]],
      ["kana", "犬", ["いぬ"], "犬"],
      ["kana", "見ず", ["みず", "水"], "水"],
      ["kana", "きて", ["きって"]],
      ["kana", "ねこ", ["いぬ"]],
      ["kana", "neko", ["ねこ", "猫"]],
      ["kana", "benkyou", ["べんきょう"]],
      ["kana", "benkyō", ["べんきょう"]],
      ["kana", "tōi", ["とおい"]],
      ["kana", "nekko", ["ねこ"]],
      ["kana", "kâdo", ["カード"]],
      ["kana", "", ["いぬ"]],
      ["kana", "いぬ", []],
      ["kanji", "今日", ["今日"]],
      ["kanji", "京", ["今日"]],
      ["meaning", "Dog", ["dog"]],
      ["meaning", "wife", ["(my) wife"]],
      ["meaning", "meal", ["cooked rice, meal"]],
      ["meaning", "to walk", ["walk"]],
      ["meaning", "cold", ["cold (weather)"]],
      ["meaning", "frend", ["friend"]],
      ["meaning", "cat", ["dog"]],
      ["meaning", "", ["dog"]],
      ["meaning", "どg", ["dog"]],
      ["meaning", "きゃt", ["cat"]],
      ["meaning", "ぺん", ["ペン"]],
      ["meaning", "a dog, a hound", ["hound"]],
      [
        "back",
        "にちようび りょうしんは うちに きました",
        ["にちようび、りょうしんは うちに きました。 (plain past; きていました = were over at the house)"],
      ],
      [
        "back",
        "ドキュメントの こうしんを おねがいします",
        ["ドキュメントを こうしんして ください。 / ドキュメントの こうしんを おねがいします。"],
      ],
      ["back", "kyou wa ame desu", ["きょうはあめです", "今日は雨です"]],
      ["back", "きょうはあめでした", ["きょうはあめです"]],
      ["front", "Good mornin", ["Good morning"]],
    ];
    expect(
      cases.map(([face, answer, accept, shown]) => ({
        face,
        answer,
        accept,
        shown,
        verdict: checkAnswer(face, answer, accept, shown),
      })),
    ).toMatchSnapshot();
  });
});
