import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/auth/password";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { StoreEn } from "../src/db/store-en";

// GET /api/<lang>/browse: the cards browser's filters, sorts and paging, done in SQL.

const worker = (exports as unknown as { default: { fetch: (r: Request) => Promise<Response> } }).default;
const DAY = 86_400_000;
let cookie = "";
const get = (path: string) =>
  worker.fetch(new Request("http://localhost/api" + path, { headers: { Cookie: cookie }, redirect: "manual" }));
const browse = async (lang: string, params: string) => {
  const res = await get(`/${lang}/browse?${params}`);
  expect(res.status, params).toBe(200);
  return res.json<{ total: number; sort: string; notes: any[] }>();
};
const kanas = async (params: string) => (await browse("ja", params)).notes.map((n) => n.kana);

/** Put one card of a note in a given schedule state (deterministic, unlike replaying ratings). */
async function setCard(noteId: string, direction: string, c: Record<string, number>) {
  const cols = Object.keys(c);
  await env.DB.prepare(`UPDATE cards SET ${cols.map((k) => `${k} = ?`).join(", ")} WHERE note_id = ? AND direction = ?`)
    .bind(...cols.map((k) => c[k]), noteId, direction)
    .run();
}

describe("cards browser API", () => {
  beforeAll(async () => {
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-br', 'br@example.com', ?, 0)`,
    )
      .bind(await hashPassword("pw for browse"))
      .run();
    const login = await worker.fetch(
      new Request("http://localhost/login", {
        method: "POST",
        body: new URLSearchParams({ email: "br@example.com", password: "pw for browse", next: "/app" }),
        redirect: "manual",
      }),
    );
    cookie = login.headers.get("Set-Cookie")!.split(";")[0]!;

    const now = Date.now();
    const s = new Store(env.DB, "u-br");
    const [inu, neko, mizu, aka] = await s.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog", tags: ["animals", "pets"] },
      { kanji: "猫", kana: "ねこ", meaning: "cat", tags: ["animals"] },
      { kanji: "水", kana: "みず", meaning: "water" },
      { kanji: "赤", kana: "あか", meaning: "red", tags: ["colors"] },
    ]);
    // 犬: reads well (30 d), weak at producing (2 d, overdue, 2 lapses).
    await setCard(inu!.note_id, "kanji>kana", {
      state: 2,
      stability: 30,
      due: now + 5 * DAY,
      last_review: now - 10 * DAY,
    });
    await setCard(inu!.note_id, "meaning>kana", {
      state: 2,
      stability: 2,
      due: now - 2 * DAY,
      last_review: now - 3 * DAY,
      lapses: 2,
    });
    // 水: every card strong, reviewed yesterday.
    for (const d of ["kanji>kana", "kanji>meaning", "kana>meaning", "meaning>kana"])
      await setCard(mizu!.note_id, d, { state: 2, stability: 100, due: now + 60 * DAY, last_review: now - DAY });
    // 赤: relearning, reviewed an hour ago; one card suspended.
    await setCard(aka!.note_id, "kanji>kana", {
      state: 3,
      stability: 0.5,
      due: now + 600_000,
      last_review: now - 3_600_000,
    });
    await setCard(aka!.note_id, "kana>meaning", { suspended: 1 });
    expect(neko).toBeTruthy();

    // Another user's notes never show up.
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, created_at) VALUES ('u-br2', 'br2@example.com', 'x', 0)`,
    ).run();
    await new Store(env.DB, "u-br2").addWords("Japanese", [{ kanji: "鳥", kana: "とり", meaning: "bird" }]);
  });

  it("sorts by due, stability, lapses, last review and kana", async () => {
    expect(await kanas("sort=due")).toEqual(["いぬ", "あか", "みず", "ねこ"]);
    expect(await kanas("")).toEqual(["いぬ", "あか", "みず", "ねこ"]); // due is the default
    expect(await kanas("sort=weakest")).toEqual(["あか", "いぬ", "みず", "ねこ"]);
    expect(await kanas("sort=strongest")).toEqual(["みず", "いぬ", "あか", "ねこ"]);
    expect(await kanas("sort=last_reviewed")).toEqual(["あか", "みず", "いぬ", "ねこ"]);
    expect(await kanas("sort=lapses")).toEqual(["いぬ", "あか", "みず", "ねこ"]);
    expect(await kanas("sort=alpha")).toEqual(["あか", "いぬ", "ねこ", "みず"]);
    const unknown = await browse("ja", "sort=bogus");
    expect(unknown.sort).toBe("due");
  });

  it("filters by tags (any / all), untagged, state, due and weak cards", async () => {
    expect(await kanas("sort=alpha&tag=animals&tag=colors")).toEqual(["あか", "いぬ", "ねこ"]);
    expect(await kanas("sort=alpha&tag=animals&tag=pets&tag_mode=all")).toEqual(["いぬ"]);
    expect(await kanas("sort=alpha&tag=animals&tag=colors&tag_mode=all")).toEqual([]);
    expect(await kanas("untagged=1&tag=animals")).toEqual(["みず"]);
    expect(await kanas("sort=alpha&state=new")).toEqual(["あか", "いぬ", "ねこ"]);
    expect(await kanas("sort=alpha&state=review")).toEqual(["いぬ", "みず"]);
    expect(await kanas("state=learning")).toEqual(["あか"]);
    expect(await kanas("state=suspended")).toEqual(["あか"]);
    expect(await kanas("due=now")).toEqual(["いぬ"]);
    expect(await kanas("due=overdue")).toEqual(["いぬ"]);
    const today = await kanas("due=today&tz=Europe/Paris");
    expect(today).toContain("いぬ");
    expect(today).not.toContain("みず");
    expect(await kanas("sort=weakest&weak=7")).toEqual(["あか", "いぬ"]);
    expect(await kanas("query=" + encodeURIComponent("wat"))).toEqual(["みず"]);
    expect(await kanas("deck=Nope")).toEqual([]);
    expect((await get("/ja/browse?due=today&tz=Mars/Base")).status).toBe(400);
  });

  it("pages with a total and returns each card's schedule", async () => {
    const p1 = await browse("ja", "sort=alpha&limit=3");
    const p2 = await browse("ja", "sort=alpha&limit=3&offset=3");
    expect(p1.total).toBe(4);
    expect(p2.total).toBe(4);
    expect([...p1.notes, ...p2.notes].map((n) => n.kana)).toEqual(["あか", "いぬ", "ねこ", "みず"]);
    const inu = p1.notes.find((n) => n.kana === "いぬ");
    expect(inu.tags).toEqual(["animals", "pets"]);
    const prod = inu.cards.find((c: any) => c.direction === "meaning>kana");
    expect(prod).toMatchObject({ state: "review", stability_days: 2, lapses: 2, is_due: true });
    expect(prod.difficulty).toEqual(expect.any(Number));
    expect(prod.last_review).toMatch(/^\d{4}-/);
    expect(prod.recall_now).toBeGreaterThan(0);
    const fresh = inu.cards.find((c: any) => c.direction === "kana>meaning");
    expect(fresh).toMatchObject({ state: "new", difficulty: null, last_review: null, recall_now: null });
  });

  it("German and English: alphabetical by word, search on the folded word", async () => {
    await new StoreDe(env.DB, "u-br").addWords("Deutsch", [
      { lemma: "der Zug", meaning: "train" },
      { lemma: "der Apfel", meaning: "apple" },
      { lemma: "die Ärztin", meaning: "doctor" },
    ]);
    const de = await browse("de", "sort=alpha");
    // By the folded lemma: ä sorts as "ae" (phone-book order).
    expect(de.notes.map((n) => n.lemma)).toEqual(["Ärztin", "Apfel", "Zug"]);
    expect((await browse("de", "query=aerztin")).notes.map((n) => n.lemma)).toEqual(["Ärztin"]);
    await new StoreEn(env.DB, "u-br").addWords("English", [
      { word: "zebra", meaning: "zèbre" },
      { word: "apple", meaning: "pomme" },
    ]);
    const en = await browse("en", "sort=alpha");
    expect(en.notes.map((n) => n.word)).toEqual(["apple", "zebra"]);
    expect(en.total).toBe(2);
  });
});
