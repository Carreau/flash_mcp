import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { LANGUAGE_CODES } from "../src/languages";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { StorePt } from "../src/db/store-pt";
import { StoreAr } from "../src/db/store-ar";
import { StoreEn } from "../src/db/store-en";
import { makeUser, workerFetch } from "./helpers";

const call = (path: string, init?: RequestInit) => workerFetch(path, { redirect: "manual", ...init });

let cookie = "";
const api = (path: string, init: RequestInit = {}) =>
  call(`/api${path}`, {
    ...init,
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      "X-Requested-With": "flash",
      ...(init.headers ?? {}),
    },
  });

describe("web ui", () => {
  beforeAll(async () => {
    await makeUser({ id: "u-web", email: "web@example.com", password: "correct horse" });
    await new Store(env.DB, "u-web").addWords("Japanese", [{ kanji: "犬", kana: "いぬ", meaning: "dog" }]);
  });

  it("redirects to login without a session; api answers 401", async () => {
    const app = await call("/app");
    expect(app.status).toBe(303);
    expect(app.headers.get("Location")).toBe("/login?next=%2Fapp");
    expect((await call("/api/decks")).status).toBe(401);
    expect((await call("/login")).status).toBe(200);
  });

  it("rejects a bad password and an off-site next", async () => {
    const bad = await call("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "web@example.com", password: "nope", next: "/app" }),
    });
    expect(bad.status).toBe(401);
    const ok = await call("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "web@example.com", password: "correct horse", next: "//evil.example" }),
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("Location")).toBe("/app");
    cookie = ok.headers.get("Set-Cookie")!.split(";")[0]!;
    expect(cookie).toMatch(/^__Host-flash_session=/);
  });

  it("after signing in, next stays on this site however it is written", async () => {
    for (const [next, to] of [
      ["/\t/evil.example", "/app"],
      ["/\\evil.example", "/app"],
      ["/.//evil.example", "/app"],
      ["/app?lang=de", "/app?lang=de"],
    ]) {
      const res = await call("/login", {
        method: "POST",
        body: new URLSearchParams({ email: "web@example.com", password: "correct horse", next: next! }),
      });
      expect(res.headers.get("Location"), next).toBe(to);
    }
  });

  it("another site can't submit the login form", async () => {
    for (const headers of [
      ["Origin", "https://evil.example"],
      ["Sec-Fetch-Site", "cross-site"],
    ] as const) {
      const res = await call("/login", {
        method: "POST",
        headers: [[...headers]],
        body: new URLSearchParams({ email: "web@example.com", password: "correct horse" }),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("failed logins store little and are cleaned up", async () => {
    const fail = (email: string) =>
      call("/login", { method: "POST", body: new URLSearchParams({ email, password: "nope" }) });
    const rows = async () =>
      (await env.DB.prepare(`SELECT key FROM login_failures`).all<{ key: string }>()).results.map((r) => r.key);
    await fail(`${"x".repeat(500)}@example.com`);
    expect((await rows()).some((k) => k.length > 320)).toBe(false);
    await env.DB.prepare(`INSERT INTO login_failures (key, count, window_start) VALUES ('old', 3, 1)`).run();
    await fail("someone@example.com");
    expect(await rows()).not.toContain("old");
  });

  it("malformed requests are refused, not crashes", async () => {
    const post = (path: string, b: unknown) => api(path, { method: "POST", body: JSON.stringify(b) });
    expect((await post("/ja/check", { answers: [null] })).status).toBe(400);
    expect((await post("/de/check", {})).status).toBe(400);
    expect((await post("/ja/rate", { reviews: [{ card_id: "x", answer: "x".repeat(2001) }] })).status).toBe(400);
    expect((await api("/ja/notes/%E0%A4%A")).status).toBe(400);
  });

  it("serves the app with security headers", async () => {
    const app = await call("/app", { headers: { Cookie: cookie } });
    expect(app.status).toBe(200);
    expect(app.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await app.text()).toContain("<html");
    // Revalidated with an ETag: unchanged → 304 with no body, still behind the login.
    const etag = app.headers.get("ETag")!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(app.headers.get("Cache-Control")).toBe("private, no-cache");
    const again = await call("/app", { headers: { Cookie: cookie, "If-None-Match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("ETag")).toBe(etag);
    expect(again.headers.get("X-Frame-Options")).toBe("DENY");
    expect((await call("/app", { headers: { Cookie: cookie, "If-None-Match": '"stale"' } })).status).toBe(200);
    expect((await call("/app", { headers: { "If-None-Match": etag } })).status).toBe(303);
  });

  it("teaching debug view (read-only)", async () => {
    const res = await api("/ja/teaching");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [], plans: [] });
    expect((await call("/api/ja/teaching")).status).toBe(401);
  });

  it("home-screen icon and manifest per language", async () => {
    // ?lang= picks the head links; each variant has its own ETag.
    const plain = await call("/app", { headers: { Cookie: cookie } });
    const ja = await call("/app?lang=ja", { headers: { Cookie: cookie } });
    expect(await plain.text()).toContain('href="/app/manifest-app.webmanifest"');
    const jaHtml = await ja.text();
    expect(jaHtml).toContain('href="/app/manifest-ja.webmanifest"');
    // The per-language config (src/languages.ts) is in the page.
    const cfg = JSON.parse(/<script type="application\/json" id="languages">(.*?)<\/script>/.exec(jaHtml)![1]!);
    expect(Object.keys(cfg)).toEqual(LANGUAGE_CODES);
    expect(cfg.pt).toMatchObject({ htmlLang: "pt-BR", meaning: "fr", faces: ["pt", "meaning"], col: { pt: "lemma" } });
    expect(cfg.ar.dir).toBe("rtl");
    expect(jaHtml).toContain('rel="apple-touch-icon" href="/app/icon-ja-180.png"');
    expect(ja.headers.get("ETag")).not.toBe(plain.headers.get("ETag"));
    // Unknown languages fall back to the neutral icon.
    expect(await (await call("/app?lang=xx", { headers: { Cookie: cookie } })).text()).toContain("manifest-app");
    // The login keeps the shortcut's language.
    expect((await call("/app?lang=de")).headers.get("Location")).toBe("/login?next=%2Fapp%3Flang%3Dde");

    // Public assets (phones fetch them without the cookie).
    const man = await call("/app/manifest-pt.webmanifest");
    expect(man.headers.get("Content-Type")).toBe("application/manifest+json");
    const m = (await man.json()) as any;
    expect(m.start_url).toBe("/app?lang=pt#/pt/review");
    expect(m.id).toBe("/app?lang=pt");
    expect(m.icons.map((i: any) => i.sizes)).toEqual(["192x192", "512x512"]);
    for (const lang of ["app", "ja", "de", "en", "pt", "ar"]) {
      const png = await call(`/app/icon-${lang}-180.png`);
      expect(png.headers.get("Content-Type")).toBe("image/png");
      expect([...new Uint8Array(await png.arrayBuffer()).slice(1, 4)]).toEqual([0x50, 0x4e, 0x47]); // "PNG"
    }
    expect((await call("/app/icon-ja-64.png")).status).toBe(404);
    expect((await call("/favicon.ico")).headers.get("Content-Type")).toBe("image/png");
    expect((await call("/app/manifest-xx.webmanifest")).status).toBe(404);
  });

  it("review flow: due → check → rate", async () => {
    const due = (await (await api("/ja/due")).json()) as any;
    const prompt = due.items[0].prompts[0];
    expect(due.items[0].faces.kanji).toBe("犬");
    const answers = prompt.ask.map((a: any) => ({ card_id: a.card_id, answer: a.face === "kana" ? "イヌ" : "cat" }));
    const checked = await (await api("/ja/check", { method: "POST", body: JSON.stringify({ answers }) })).json<any[]>();
    expect(checked.map((c) => [c.face, c.correct])).toEqual(prompt.ask.map((a: any) => [a.face, a.face === "kana"]));
    const rated = await api("/ja/rate", {
      method: "POST",
      body: JSON.stringify({
        reviews: checked.map((c) => ({ card_id: c.card_id, rating: c.correct ? "good" : "again" })),
      }),
    });
    expect(rated.status).toBe(200);
    const src = await env.DB.prepare(`SELECT DISTINCT source FROM review_log WHERE user_id = 'u-web'`).all<{
      source: string;
    }>();
    expect(src.results.map((r) => r.source)).toEqual(["ui"]);
  });

  it("due cards can be limited to some directions", async () => {
    const asked = async (dirs: string) => {
      const d = await (await api("/ja/due?include_not_due=true&directions=" + encodeURIComponent(dirs))).json<any>();
      return new Set(d.items.flatMap((i: any) => i.prompts.flatMap((p: any) => p.ask.map((a: any) => a.direction))));
    };
    expect(await asked("kana>meaning")).toEqual(new Set(["kana>meaning"]));
    expect(await asked("front>back,back>front")).toEqual(new Set());
    expect((await asked("")).size).toBeGreaterThan(1);
  });

  it("a reading given with its kanji (いぬ/犬) grades the reading; the kanji is checked on its own", async () => {
    const notes = await (await api("/ja/notes?query=" + encodeURIComponent("犬"))).json<any[]>();
    const card = notes[0].cards.find((c: any) => c.direction === "meaning>kana").card_id;
    const check = async (answer: string) =>
      (
        await (
          await api("/ja/check", { method: "POST", body: JSON.stringify({ answers: [{ card_id: card, answer }] }) })
        ).json<any[]>()
      )[0];
    // No meaning>kanji card: checked and shown, nothing to record it on.
    expect(await check("いぬ/犬")).toMatchObject({
      correct: true,
      kanji: { answer: "犬", correct: true, expected: "犬", card_id: null },
    });
    // Either order, full-width bar; a wrong kanji doesn't touch the reading's verdict.
    expect(await check("大／いぬ")).toMatchObject({ correct: true, kanji: { answer: "大", correct: false } });
    expect(await check("ねこ/犬")).toMatchObject({ correct: false, kanji: { correct: true } });
    // With a meaning>kanji card, the verdict names it (the app sends that card's review).
    await new Store(env.DB, "u-web").setDirections(notes[0].note_id, ["meaning>kanji"], []);
    const kanjiCard = (await new Store(env.DB, "u-web").getNote(notes[0].note_id)).cards.find(
      (c) => c.direction === "meaning>kanji",
    )!.card_id;
    expect((await check("inu/犬")).kanji).toMatchObject({ correct: true, card_id: kanjiCard });
    // A plain answer has no kanji part.
    expect(await check("いぬ")).not.toHaveProperty("kanji");
  });

  it("kanji from the Japanese keyboard is graded on the reading typed before it", async () => {
    const notes = await (await api("/ja/notes?query=" + encodeURIComponent("犬"))).json<any[]>();
    const check = async (direction: string, answer: string, shown: string, keys = "") => {
      const card_id = notes[0].cards.find((c: any) => c.direction === direction).card_id;
      const body = JSON.stringify({ answers: [{ card_id, answer, ime: { shown, keys } }] });
      return (await (await api("/ja/check", { method: "POST", body })).json<any[]>())[0];
    };
    // kanji>kana: the reading is now known, right or wrong.
    const ok = await check("kanji>kana", "犬", "いぬ");
    expect(ok).toMatchObject({ correct: true, reading: "いぬ" });
    expect(ok).not.toHaveProperty("verified");
    expect(await check("kanji>kana", "犬", "けん")).toMatchObject({ correct: false, reading: "けん" });
    // Picked from the predictions after one kana: unchecked, as before.
    const partial = await check("kanji>kana", "犬", "い");
    expect(partial).toMatchObject({ correct: true, verified: false });
    expect(partial).not.toHaveProperty("reading");
    // Live conversion cut the kana short: the letters typed complete it.
    expect(await check("kanji>kana", "犬", "い", "inu")).toMatchObject({ correct: true, reading: "いぬ" });
    // meaning>kana: the reading and the kanji are judged separately.
    expect(await check("meaning>kana", "犬", "いぬ")).toMatchObject({ correct: true, kanji: { correct: true } });
    expect(await check("meaning>kana", "戌", "いぬ")).toMatchObject({ correct: true, kanji: { correct: false } });
  });

  it("kanji picked while typing is tracked on a card that is never asked, once its reading is solid", async () => {
    const store = new Store(env.DB, "u-web");
    await store.addWords("Kanji", [{ kanji: "机", kana: "つくえ", meaning: "desk" }]);
    const note = async () => (await store.searchNotes({ deck: "Kanji" }))[0]!;
    const card = async (d: string) => (await note()).cards.find((c) => c.direction === d);
    const card_id = (await card("meaning>kana"))!.card_id;
    const body = JSON.stringify({ answers: [{ card_id, answer: "机", ime: { shown: "つくえ", keys: "" } }] });
    const check = async () => (await (await api("/ja/check", { method: "POST", body })).json<any[]>())[0].kanji;
    expect(await check()).toMatchObject({ correct: true, card_id: null });
    expect(await card("meaning>kanji")).toBeUndefined();
    await env.DB.prepare(`UPDATE cards SET state = 2, stability = 21 WHERE id = ?`)
      .bind((await card("kanji>kana"))!.card_id)
      .run();
    const id = (await check()).card_id as string;
    expect((await check()).card_id).toBe(id);
    const reviews = [{ card_id: id, rating: "good", answer: "机" }];
    expect((await api("/ja/rate", { method: "POST", body: JSON.stringify({ reviews }) })).status).toBe(200);
    expect(await card("meaning>kanji")).toMatchObject({ card_id: id, suspended: true });
    expect((await card("meaning>kanji"))!.state).not.toBe("new");
    // Editing the note doesn't turn it into a question.
    await store.updateNote((await note()).note_id, { meaning: "desk, table" });
    expect(await card("meaning>kanji")).toMatchObject({ suspended: true });
    const due = await store.getDue({ deck: "Kanji", include_not_due: true, all_prompts: true, limit: 50 });
    expect(JSON.stringify(due.items)).not.toContain(id);
    await store.deleteNote((await note()).note_id);
  });

  it("an unverified (IME kanji) answer is stored as verified: false", async () => {
    const notes = await (await api("/ja/notes?query=" + encodeURIComponent("犬"))).json<any[]>();
    const card = notes[0].cards.find((c: any) => c.direction === "kanji>kana").card_id;
    const checked = await (
      await api("/ja/check", { method: "POST", body: JSON.stringify({ answers: [{ card_id: card, answer: "犬" }] }) })
    ).json<any[]>();
    expect(checked[0]).toMatchObject({ correct: true, verified: false });
    await api("/ja/rate", {
      method: "POST",
      body: JSON.stringify({ reviews: [{ card_id: card, rating: "good", answer: "犬", verified: false }] }),
    });
    const row = await env.DB.prepare(
      `SELECT verified FROM review_log WHERE card_id = ? ORDER BY reviewed_at DESC, rowid DESC LIMIT 1`,
    )
      .bind(card)
      .first<{ verified: number }>();
    expect(row!.verified).toBe(0);
  });

  it("browse and edit notes, tags", async () => {
    const notes = await (await api("/ja/notes?query=" + encodeURIComponent("犬"))).json<any[]>();
    expect(notes).toHaveLength(1);
    const id = notes[0].note_id;
    const patched = (await (
      await api(`/ja/notes/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ meaning: "dog, hound", tags: ["animals"] }),
      })
    ).json()) as any;
    expect(patched.meaning).toBe("dog, hound");
    expect(patched.tags).toEqual(["animals"]);
    const tags = await (await api("/ja/tags")).json<any[]>();
    expect(tags).toEqual([{ tag: "animals", notes: 1 }]);
    const detail = (await (await api(`/ja/notes/${id}`)).json()) as any;
    expect(detail.history.length).toBe(3);
  });

  it("due forecast buckets every active card once", async () => {
    const f = (await (await api("/ja/due_forecast?days=14&tz=Europe/Paris")).json()) as any;
    expect(f.days).toHaveLength(14);
    expect(f.days[0].date).toBe(f.today);
    const total = f.now.reviews + f.now.new + f.later.reviews + f.days.reduce((a: number, d: any) => a + d.reviews, 0);
    const active = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM cards WHERE user_id = 'u-web' AND suspended = 0`,
    ).first<{ n: number }>();
    expect(total).toBe(active!.n);
    const none = (await (await api("/ja/due_forecast?deck=Nope")).json()) as any;
    expect(none.now).toEqual({ reviews: 0, new: 0 });
    expect((await api("/ja/due_forecast?tz=Mars/Base")).status).toBe(400);
  });

  it("requires the CSRF header on writes and scopes to the user", async () => {
    const noHeader = await call("/api/rate", { method: "POST", headers: { Cookie: cookie }, body: "{}" });
    expect(noHeader.status).toBe(403);
    const other = await new Store(env.DB, "u-web").searchNotes({});
    await makeUser({ id: "u-x", email: "x@example.com" });
    const theirs = await new Store(env.DB, "u-x").addWords("J", [{ kanji: "猫", kana: "ねこ", meaning: "cat" }]);
    expect((await api(`/ja/notes/${theirs[0]!.note_id}`)).status).toBe(400);
    expect(other).toHaveLength(1);
  });

  it("German: languages, due, check by parts, rate with parts, edit", async () => {
    await new StoreDe(env.DB, "u-web").addWords("Deutsch", [{ lemma: "der Schlüssel, die Schlüssel", meaning: "key" }]);
    const langs = await (await api("/languages")).json<{ language: string; notes: number }[]>();
    expect(Object.fromEntries(langs.map((l) => [l.language, l.notes]))).toMatchObject({
      ja: 1,
      de: 1,
      en: 0,
      pt: 0,
      ar: 0,
    });
    const me = await (await api("/me")).json<any>();
    expect(me).toMatchObject({ email: "web@example.com", version: { commit: null, deployed_at: null } });
    // Every language route needs its prefix now.
    expect((await api("/due")).status).toBe(404);

    const due = await (await api("/de/due?ask_mode=same_script")).json<any>();
    expect(due.ask_mode).toBe("grouped");
    expect(due.items[0].faces.de).toBe("der Schlüssel");
    // One note, asked once, even when several of its cards are due.
    expect(due.notes_available).toBe(1);
    const put = (b: object) => api("/de/decks", { method: "PUT", body: JSON.stringify(b) });
    const deck = due.items[0].deck as string;
    expect(await (await put({ name: deck, production_after_days: 3 })).json()).toMatchObject({
      production_after_days: 3,
    });
    expect((await put({ name: deck, production_after_days: 999 })).status).toBe(400);
    // Japanese notes stay out of the German API.
    const notes = await (await api("/de/notes")).json<any[]>();
    expect(notes.map((n) => n.lemma)).toEqual(["Schlüssel"]);

    const card = await env.DB.prepare(
      `SELECT c.id FROM de_cards c WHERE c.user_id = 'u-web' AND c.direction = 'meaning>de'`,
    ).first<{ id: string }>();
    const [wrongArticle] = await (
      await api("/de/check", {
        method: "POST",
        body: JSON.stringify({ answers: [{ card_id: card!.id, answer: "die Schlüssel, die Schlüssel" }] }),
      })
    ).json<any[]>();
    expect(wrongArticle).toMatchObject({
      face: "de",
      correct: false,
      close: false,
      parts: { article: false, word: true },
    });
    const rated = await api("/de/rate", {
      method: "POST",
      body: JSON.stringify({ reviews: [{ card_id: card!.id, rating: "hard", parts: wrongArticle.parts }] }),
    });
    expect(rated.status).toBe(200);
    const log = await env.DB.prepare(`SELECT source, parts FROM de_review_log WHERE card_id = ?`)
      .bind(card!.id)
      .first<{ source: string; parts: string }>();
    expect(log?.source).toBe("ui");
    expect(JSON.parse(log!.parts)).toMatchObject({ article: false, word: true });

    const id = notes[0].note_id as string;
    const upd = await (
      await api(`/de/notes/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ meaning: "key, wrench", tags: ["haus"], kanji: "x" }),
      })
    ).json<any>();
    expect(upd).toMatchObject({ meaning: "key, wrench", tags: ["haus"] });
    expect((await (await api("/de/tags")).json<any[]>()).map((t) => t.tag)).toEqual(["haus"]);
    for (const path of ["/de/decks", "/de/stats", "/de/feedback", "/de/pending", "/de/due_forecast?days=7"])
      expect((await api(path)).status, path).toBe(200);
    const off = await api("/de/settings", { method: "PUT", body: JSON.stringify({ staged_directions: false }) });
    expect(await off.json()).toMatchObject({ staged_directions: false });
    expect(await (await api("/de/settings")).json()).toMatchObject({ staged_directions: false, new_per_day: 8 });
  });

  it("rate keeps the answer times, and drops bad ones", async () => {
    const store = new Store(env.DB, "u-web");
    await store.addWords("Times", [{ kanji: "時計", kana: "とけい", meaning: "clock" }]);
    const cards = (await store.searchNotes({ deck: "Times" }))[0]!.cards;
    const reviews = [1234, "x"].map((think_ms, i) => ({
      card_id: cards[i]!.card_id,
      rating: "good",
      think_ms,
      answer_ms: 5000,
    }));
    expect((await api("/ja/rate", { method: "POST", body: JSON.stringify({ reviews }) })).status).toBe(200);
    const { results } = await env.DB.prepare(
      `SELECT think_ms, answer_ms FROM review_log WHERE card_id IN (?, ?) ORDER BY think_ms`,
    )
      .bind(cards[0]!.card_id, cards[1]!.card_id)
      .all();
    expect(results).toEqual([
      { think_ms: null, answer_ms: 5000 },
      { think_ms: 1234, answer_ms: 5000 },
    ]);
  });

  it("keeps whether the question was heard or read, also when graded later or regraded", async () => {
    const store = new Store(env.DB, "u-web");
    await store.addWords("Via", [{ kanji: "駅", kana: "えき", meaning: "station" }]);
    const [a, b, c] = (await store.searchNotes({ deck: "Via" }))[0]!.cards.map((x) => x.card_id);
    const post = (path: string, data: unknown) => api(path, { method: "POST", body: JSON.stringify(data) });
    const reviews = [
      { card_id: a, rating: "good", asked_via: "heard", review_id: crypto.randomUUID() },
      { card_id: b, rating: "good", asked_via: "nonsense" },
    ];
    expect((await post("/ja/rate", { reviews })).status).toBe(200);
    await post("/ja/grade-later", { answers: [{ card_id: c, answer: "x", asked_via: "both" }] });
    await store.rate([{ card_id: c!, rating: "hard" }]);
    await store.regradeReviews([{ review_id: reviews[0]!.review_id!, rating: "hard" }]);
    const { results } = await env.DB.prepare(
      `SELECT card_id, asked_via FROM review_log WHERE card_id IN (?, ?, ?) AND affects_schedule = 1`,
    )
      .bind(a, b, c)
      .all<{ card_id: string; asked_via: string | null }>();
    expect(Object.fromEntries(results.map((r) => [r.card_id, r.asked_via]))).toEqual({
      [a!]: "heard",
      [b!]: null,
      [c!]: "both",
    });
  });

  it("Portuguese: notes and due via the pt API", async () => {
    await new StorePt(env.DB, "u-web").addWords("Português", [{ lemma: "o gato, -s", meaning: "chat" }]);
    const langs = await (await api("/languages")).json<{ language: string; notes: number }[]>();
    expect(Object.fromEntries(langs.map((l) => [l.language, l.notes]))).toMatchObject({ pt: 1 });
    const notes = await (await api("/pt/notes")).json<any[]>();
    expect(notes.map((n) => n.lemma)).toEqual(["gato"]);
    const due = await (await api("/pt/due")).json<any>();
    expect(due.items[0].faces.pt).toBe("o gato");
    expect((await api("/pt/notes")).status).toBe(200);
  });

  it("Arabic: the ar API uses the ar_* tables; check by parts, harakat optional; edit", async () => {
    await new StoreAr(env.DB, "u-web").addWords("العربية", [
      { lemma: "كِتَاب ج كُتُب", translit: "kitāb", meaning: "book" },
    ]);
    const langs = await (await api("/languages")).json<{ language: string; notes: number }[]>();
    expect(Object.fromEntries(langs.map((l) => [l.language, l.notes]))).toMatchObject({ ar: 1 });
    const notes = await (await api("/ar/notes")).json<any[]>();
    expect(notes.map((n) => n.lemma)).toEqual(["كِتَاب"]);
    // Not English: the en API doesn't see it.
    expect((await (await api("/en/notes")).json<any[]>()).map((n) => n.word)).not.toContain("كِتَاب");
    const due = await (await api("/ar/due")).json<any>();
    expect(due.items[0].faces.ar).toBe("كِتَاب");

    const card = await env.DB.prepare(
      `SELECT c.id FROM ar_cards c WHERE c.user_id = 'u-web' AND c.direction = 'meaning>ar'`,
    ).first<{ id: string }>();
    const check = async (answer: string) =>
      (
        await (
          await api("/ar/check", { method: "POST", body: JSON.stringify({ answers: [{ card_id: card!.id, answer }] }) })
        ).json<any[]>()
      )[0];
    expect(await check("كتاب، كتب")).toMatchObject({ face: "ar", correct: true, parts: { word: true, plural: true } });
    expect(await check("كتاب")).toMatchObject({ correct: false, close: true, parts: { word: true, plural: false } });
    expect(await check("kitaab")).toMatchObject({ correct: false, close: true });
    const rated = await api("/ar/rate", {
      method: "POST",
      body: JSON.stringify({ reviews: [{ card_id: card!.id, rating: "hard", parts: { word: true, plural: false } }] }),
    });
    expect(rated.status).toBe(200);
    const log = await env.DB.prepare(`SELECT parts FROM ar_review_log WHERE card_id = ?`)
      .bind(card!.id)
      .first<{ parts: string }>();
    expect(JSON.parse(log!.parts)).toMatchObject({ plural: false });
    const upd = await (
      await api(`/ar/notes/${notes[0].note_id}`, {
        method: "PATCH",
        body: JSON.stringify({ gender: "m", root: "ك-ت-ب", article: "x" }),
      })
    ).json<any>();
    expect(upd).toMatchObject({ gender: "m", root: "ك ت ب" });
  });

  it("English: verb parts and French meanings", async () => {
    await new StoreEn(env.DB, "u-web").addWords("English", [
      { word: "go", verb_forms: "went, gone", meaning: "aller" },
    ]);
    const cards = await env.DB.prepare(`SELECT id, direction FROM en_cards WHERE user_id = 'u-web'`).all<{
      id: string;
      direction: string;
    }>();
    const by = Object.fromEntries(cards.results.map((c) => [c.direction, c.id]));
    const checked = await (
      await api("/en/check", {
        method: "POST",
        body: JSON.stringify({
          answers: [
            { card_id: by["meaning>en"], answer: "go, went, goed" },
            { card_id: by["en>meaning"], answer: "Aller" },
          ],
        }),
      })
    ).json<any[]>();
    expect(checked[0]).toMatchObject({
      correct: false,
      close: true,
      parts: { word: true, past: true, participle: false },
    });
    expect(checked[1]).toMatchObject({ face: "meaning", correct: true });
  });

  it("sign out everywhere ends every browser session", async () => {
    const login = await call("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "web@example.com", password: "correct horse" }),
    });
    const other = login.headers.get("Set-Cookie")!.split(";")[0]!;
    expect((await api("/me", { headers: { Cookie: other } })).status).toBe(200);
    expect((await api("/signout-everywhere", { method: "POST", headers: { Cookie: other }, body: "{}" })).status).toBe(
      200,
    );
    expect((await api("/me")).status).toBe(401);
    expect((await api("/me", { headers: { Cookie: other } })).status).toBe(401);
    const again = await call("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "web@example.com", password: "correct horse" }),
    });
    cookie = again.headers.get("Set-Cookie")!.split(";")[0]!;
  });

  it("logout ends the session", async () => {
    const out = await call("/logout", { method: "POST", headers: { Cookie: cookie } });
    expect(out.status).toBe(303);
    expect((await api("/decks")).status).toBe(401);
  });
});
