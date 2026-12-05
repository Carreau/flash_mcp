import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreAr } from "../src/db/store-ar";
import { StoreDe } from "../src/db/store-de";
import type { LangCode } from "../src/languages";
import { everydayInstructions, INSTRUCTIONS_MAX_BYTES } from "../src/mcp-everyday";
import { BASE, count, DAY, makeUser, testClock, workerFetch as call } from "./helpers";

// /mcp/everyday: the learner's words for everyday chats (src/mcp-everyday.ts).

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** Put a card in review with this stability. */
const stable = (user: string, direction: string, days: number, where = "1", t = "") =>
  env.DB.prepare(
    `UPDATE ${t}cards SET state = 2, stability = ?, last_review = 1 WHERE user_id = ? AND direction = ?
     AND note_id IN (SELECT id FROM ${t}notes WHERE ${where})`,
  )
    .bind(days, user, direction)
    .run();

describe("everydayWords", () => {
  const clock = testClock("2026-12-04T10:00:00Z");

  it("lists struggling words, then recent ones, weakest first", async () => {
    const u = await makeUser();
    const s = new Store(env.DB, u, clock.clock);
    await s.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "猫", kana: "ねこ", meaning: "cat" },
      { kana: "りんご", meaning: "apple" },
      { kanji: "本", kana: "ほん", meaning: "book" },
      { kanji: "水", kana: "みず", meaning: "water" },
      { kanji: "木", kana: "き", meaning: "tree" },
      { kanji: "山", kana: "やま", meaning: "mountain" },
    ]);
    await s.addBasic("Japanese", [{ front: "a sentence", back: "b" }]);
    for (const [kana, days] of [
      ["いぬ", 5],
      ["ねこ", 2],
      ["りんご", 1],
      ["ほん", 40], // stable: not listed
      ["き", 3],
      ["やま", 3],
    ] as const)
      await stable(u, "kana>meaning", days, `kana = '${kana}'`);
    const card = (kana: string) =>
      env.DB.prepare(
        `SELECT c.id FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.user_id = ? AND n.kana = ? AND c.direction = 'kana>meaning'`,
      )
        .bind(u, kana)
        .first<string>("id");
    const review = async (kana: string, rating: number, at: number) =>
      env.DB.prepare(
        `INSERT INTO review_log (id, user_id, card_id, rating, reviewed_at, source, created_at) VALUES (?, ?, ?, ?, ?, 'ui', 0)`,
      )
        .bind(crypto.randomUUID(), u, await card(kana), rating, at)
        .run();
    await review("いぬ", 1, clock.now - DAY);
    await review("ねこ", 2, clock.now - 20 * DAY);
    await env.DB.prepare(
      `UPDATE cards SET suspended = 1 WHERE user_id = ? AND note_id IN (SELECT id FROM notes WHERE kana = 'やま')`,
    )
      .bind(u)
      .run();

    const words = await s.everydayWords();
    expect(words.map((w) => [w.text, w.why])).toEqual([
      ["犬", "struggling"],
      ["りんご", "recent"],
      ["猫", "recent"],
      ["木", "recent"],
    ]);
    expect(words[1]).toEqual({
      id: expect.any(String),
      text: "りんご",
      reading: null,
      meaning: "apple",
      why: "recent",
      show_reading: false,
      show_meaning: true,
    });
    expect(await s.everydayWords()).toEqual(words);
    expect(await s.everydayWords(2)).toEqual(words.slice(0, 2));
  });

  it("hides what the learner knows", async () => {
    const u = await makeUser();
    const s = new Store(env.DB, u, clock.clock);
    await s.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
    const flags = async () => {
      const [w] = await s.everydayWords();
      return [w!.show_reading, w!.show_meaning];
    };
    await stable(u, "kana>meaning", 20);
    await stable(u, "kanji>kana", 6);
    expect(await flags()).toEqual([true, true]);
    await stable(u, "kanji>kana", 8);
    expect(await flags()).toEqual([false, true]);
    await stable(u, "kana>meaning", 21);
    await s.updateSettings({ furigana_known_days: 10 });
    expect(await flags()).toEqual([true, false]);
  });

  it("keeps texts short, plain and on one line", async () => {
    const u = await makeUser();
    const s = new Store(env.DB, u, clock.clock);
    await s.addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "x", notes: "secret", trap: "secret" }]);
    await env.DB.prepare(`UPDATE notes SET meaning = ? WHERE user_id = ?`)
      .bind(`dog {犬|いぬ}\n\n# ${"𠮷".repeat(100)}`, u)
      .run();
    await stable(u, "kana>meaning", 1);
    const [w] = await s.everydayWords();
    expect(w!.meaning).toBe(`dog 犬 # ${"𠮷".repeat(72)}`);
    expect(JSON.stringify(w)).not.toContain("secret");
  });

  it("word languages: German nouns with their article", async () => {
    const u = await makeUser();
    const s = new StoreDe(env.DB, u, clock.clock);
    await s.addWords("German", [{ lemma: "Hund", article: "der", meaning: "dog" }]);
    await stable(u, "de>meaning", 30, "1", "de_");
    await stable(u, "meaning>de", 2, "1", "de_");
    expect((await s.everydayWords())[0]).toMatchObject({
      text: "der Hund",
      reading: null,
      meaning: "dog",
      show_reading: false,
      show_meaning: false,
    });
  });
});

describe("instructions", () => {
  const settings = { paused: false, languages: [], amount: 2, register: "polite", stage: 3 } as const;
  const word = (language: LangCode, text: string, i = 0) => ({
    language,
    id: String(i),
    text: `${text}${i}`,
    reading: language === "ja" ? "いぬ" : null,
    meaning: "dog",
    why: "recent",
    show_reading: language === "ja",
    show_meaning: true,
  });
  const make = (langs: LangCode[], text: string) =>
    everydayInstructions(
      { ...settings, languages: [] },
      langs,
      Array.from({ length: 10 }, (_, i) => word(langs[i % langs.length]!, text, i)),
    );

  it("stay within the limit, dropping the last words", () => {
    for (const [lang, text] of [
      ["ja", "犬".repeat(79)],
      ["ar", "كلب ".repeat(19)],
    ] as const) {
      const long = make([lang], text);
      expect(bytes(long)).toBeLessThanOrEqual(INSTRUCTIONS_MAX_BYTES);
      expect(long).toContain(`${text}0(`);
      expect(long).not.toContain(`${text}9(`);
    }
    expect(make(["ja"], "犬")).toContain("犬9(いぬ, dog)");
    // The three languages with the longest rules.
    const all = make(["ja", "en", "ar"], "word");
    expect(bytes(all)).toBeLessThanOrEqual(INSTRUCTIONS_MAX_BYTES);
    expect(all).toMatch(/\nJapanese: word0.*\nEnglish: word1.*\nArabic: word2.*$/);
  });

  it("leave out a reading or meaning the learner knows", () => {
    const w = word("ja", "犬");
    const line = (f: object) =>
      everydayInstructions({ ...settings, languages: [] }, ["ja"], [{ ...w, ...f }])
        .split("\n")
        .at(-1);
    expect(line({})).toBe("犬0(いぬ, dog)");
    expect(line({ show_reading: false })).toBe("犬0(dog)");
    expect(line({ show_reading: false, show_meaning: false })).toBe("犬0");
  });
});

// ---------- over the wire ----------

const REDIRECT = "https://claude.example/callback";
const cookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ");

/** Signs in on /authorize as a connector does; returns the access token. */
async function signIn(email: string) {
  const reg = await call("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  const { client_id } = await reg.json<{ client_id: string }>();
  const verifier = "v".repeat(50);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, ""),
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${BASE}/mcp`,
  });
  const page = await call(`/authorize?${q.toString()}`);
  const handle = /name="handle" value="([^"]+)"/.exec(await page.text())![1]!;
  const ok = await call("/authorize", {
    method: "POST",
    headers: { Cookie: cookies(page), "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ handle, email, password: "correct horse", decision: "approve" }),
    redirect: "manual",
  });
  const tok = await call("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: new URL(ok.headers.get("Location")!).searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  return (await tok.json<{ access_token: string }>()).access_token;
}

async function rpc(token: string, method: string, params: unknown = {}) {
  const res = await call("/mcp/everyday", {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return (JSON.parse(text.startsWith("{") ? text : /data: (.*)/.exec(text)![1]!) as { result: any }).result;
}
const instructions = async (token: string): Promise<string> =>
  (
    await rpc(token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    })
  ).instructions;
const practice = async (token: string, args: object = {}) =>
  JSON.parse((await rpc(token, "tools/call", { name: "practice", arguments: args })).content[0].text);

describe("/mcp/everyday", () => {
  let ja = "";
  let ar = "";
  let none = "";
  beforeAll(async () => {
    for (const id of ["u-ja", "u-ar", "u-none"])
      await makeUser({ id, email: `${id}@example.com`, password: "correct horse" });
    const s = new Store(env.DB, "u-ja");
    const added = await s.addWords("Japanese", [
      { kanji: "犬", kana: "いぬ", meaning: "dog" },
      { kanji: "直す", kana: "なおす", meaning: "to fix" },
      { kanji: "結果", kana: "けっか", meaning: "result" },
      { kanji: "確認", kana: "かくにん", meaning: "check" },
      { kana: "テスト", meaning: "test" },
      { kanji: "変更", kana: "へんこう", meaning: "change" },
      { kanji: "次", kana: "つぎ", meaning: "next" },
      { kanji: "問題", kana: "もんだい", meaning: "problem" },
      { kanji: "時間", kana: "じかん", meaning: "time" },
      { kanji: "全部", kana: "ぜんぶ", meaning: "all, everything" },
    ]);
    const ids = JSON.stringify(added).match(/[0-9a-f]{8}-[0-9a-f-]{27}/g)!;
    const { results } = await env.DB.prepare(
      `SELECT id FROM cards WHERE direction = 'kana>meaning' AND note_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(JSON.stringify(ids))
      .all<{ id: string }>();
    await s.rate(results.map((c, i) => ({ card_id: c.id, rating: i < 3 ? "again" : "good" })));
    const a = new StoreAr(env.DB, "u-ar");
    await a.addWords("Arabic", [{ lemma: "كَلْب", meaning: "hound" }]);
    const card = await env.DB.prepare(`SELECT id FROM ar_cards WHERE direction = 'ar>meaning'`).first<string>("id");
    await a.rate([{ card_id: card!, rating: "again" }]);
    [ja, ar, none] = [
      await signIn("u-ja@example.com"),
      await signIn("u-ar@example.com"),
      await signIn("u-none@example.com"),
    ];
  });

  it("needs a token", async () => {
    expect((await call("/mcp/everyday", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("gives each learner their own words, in the language they review most", async () => {
    const [mine, theirs] = [await instructions(ja), await instructions(ar)];
    expect(mine).toContain("learning Japanese through");
    expect(mine.split("\n").at(-1)!.split(" · ")).toHaveLength(10);
    expect(mine).toContain("犬(いぬ, dog)");
    expect(mine).not.toContain("hound");
    expect(theirs).toContain("كَلْب(hound)");
    expect(theirs).not.toContain("犬");
    expect((await practice(ar, { language: "ja" })).instructions).not.toContain("Lesson words,");
    expect(await instructions(none)).toContain("no language yet");
    for (const text of [mine, theirs]) expect(bytes(text)).toBeLessThanOrEqual(INSTRUCTIONS_MAX_BYTES);
  });

  it("has one tool, which reads and changes the settings only", async () => {
    expect((await rpc(ja, "tools/list")).tools.map((t: { name: string }) => t.name)).toEqual(["practice"]);
    const rows = async () => [
      await count(`SELECT COUNT(*) AS n FROM review_log`),
      await count(`SELECT COUNT(*) AS n FROM study_sessions`),
    ];
    const before = await rows();
    const first = await practice(ja);
    expect(first.settings).toEqual({ paused: false, languages: [], amount: 2, register: "polite", stage: 1 });
    expect(first.instructions).toBe(await instructions(ja));
    await practice(ja, { languages: ["ar", "ja"], stage: 2 });
    const next = await practice(ja, { amount: 4 });
    expect(next.settings).toMatchObject({ languages: ["ar", "ja"], stage: 2, amount: 4, register: "polite" });
    expect(await instructions(ja)).toContain("Arabic and Japanese");
    expect((await practice(ja, { languages: [] })).instructions).toContain("learning Japanese through");
    expect((await practice(ar)).settings.stage).toBe(1);
    // The learner's other settings stay.
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM user_settings WHERE user_id = 'u-ja' AND json_extract(settings, '$.staged.ja') = 0`,
      ),
    ).toBe(1);
    expect((await rpc(ja, "tools/call", { name: "practice", arguments: { amount: 6 } })).isError).toBe(true);
    expect(await rows()).toEqual(before);
  });

  it("paused: says only that, and how to resume", async () => {
    await practice(ja, { paused: true });
    expect(await instructions(ja)).toMatch(/^Everyday language practice is paused\. [^\n]*paused: false\.$/);
    expect((await practice(ja, { paused: false })).instructions).toContain("犬(いぬ, dog)");
  });
});
