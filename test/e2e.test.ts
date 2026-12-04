import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, makeUser, workerFetch as call } from "./helpers";

// Full flow a claude.ai connector goes through: register, log in on /authorize,
// exchange the code, then call MCP tools with the bearer token.

const REDIRECT = "https://claude.example/api/mcp/auth_callback";

const b64url = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function cookiesFrom(res: Response) {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ");
}

async function startAuthorize(clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${BASE}/mcp`,
  });
  const res = await call(`/authorize?${q.toString()}`);
  expect(res.status).toBe(200);
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1]!;
  return { html, handle, cookie: cookiesFrom(res) };
}

function postLogin(handle: string, cookie: string, email: string, password: string) {
  return call("/authorize", {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ handle, email, password, decision: "approve" }),
    redirect: "manual",
  });
}

let token = "";
let rpcId = 0;
async function mcp(method: string, params: unknown = {}, path = "/mcp/ja") {
  const res = await call(path, {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  // Either plain JSON or a single SSE "data:" event.
  const json = text.trim().startsWith("{") ? text : /data: (.*)/.exec(text)![1]!;
  return JSON.parse(json) as { result?: any; error?: any };
}
const tool = async (name: string, args: unknown) => {
  const r = await mcp("tools/call", { name, arguments: args });
  expect(r.error).toBeUndefined();
  return {
    isError: r.result.isError,
    data: r.result.isError ? r.result.content[0].text : JSON.parse(r.result.content[0].text),
  };
};

describe("oauth + mcp end to end", () => {
  beforeAll(async () => {
    await makeUser({ id: "u-e2e", email: "me@example.com", password: "correct horse" });
  });

  it("locks out an (email, IP) pair after 10 failures but not other IPs", async () => {
    const tryLogin = async (ip: string, password: string) => {
      const reg = await call("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      });
      const { client_id } = await reg.json<{ client_id: string }>();
      const { handle, cookie } = await startAuthorize(client_id, "a".repeat(43));
      const res = await call("/authorize", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
        body: new URLSearchParams({ handle, email: "me@example.com", password, decision: "approve" }),
        redirect: "manual",
      });
      return { status: res.status, body: res.status === 302 ? "" : await res.text() };
    };
    for (let i = 0; i < 10; i++) expect((await tryLogin("1.1.1.1", "bad")).body).toContain("Wrong email or password");
    expect((await tryLogin("1.1.1.1", "correct horse")).body).toContain("Too many failed attempts");
    expect((await tryLogin("2.2.2.2", "correct horse")).status).toBe(302);
  });

  it("unauthenticated language paths get a 401 pointing at the shared /mcp resource metadata", async () => {
    for (const path of ["/mcp/ja", "/mcp/de", "/mcp/en", "/mcp/pt", "/mcp/ar"]) {
      const res = await call(path, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
      const header = res.headers.get("WWW-Authenticate")!;
      expect(header).toContain("resource_metadata");
      expect(header).toContain("/.well-known/oauth-protected-resource/mcp");
    }
  });

  it("bare /mcp (all languages) needs a token too", async () => {
    const res = await call("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("registers, logs in, and uses the tools", async () => {
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    const { client_id } = await reg.json<{ client_id: string }>();

    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

    // Wrong password: page is shown again with a fresh handle.
    const first = await startAuthorize(client_id, challenge);
    expect(first.html).toContain("Claude");
    expect(first.html).toContain("claude.example");
    const bad = await postLogin(first.handle, first.cookie, "me@example.com", "nope");
    expect(bad.status).toBe(401);
    const badHtml = await bad.text();
    expect(badHtml).toContain("Wrong email or password");
    const retryHandle = /name="handle" value="([^"]+)"/.exec(badHtml)![1]!;

    // Right password on the retry form.
    const ok = await postLogin(retryHandle, cookiesFrom(bad), "me@example.com", "correct horse");
    expect(ok.status).toBe(302);
    const loc = new URL(ok.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("xyz");

    const tok = await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: loc.searchParams.get("code")!,
        redirect_uri: REDIRECT,
        client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    });
    const tokBody = await tok.json<{ access_token: string; refresh_token?: string }>();
    expect(tok.status, JSON.stringify(tokBody)).toBe(200);
    expect(tokBody.refresh_token).toBeTruthy();
    token = tokBody.access_token;

    const init = await mcp("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result.serverInfo.name).toBe("flash-mcp");
    expect(init.result.instructions).toContain("kanji");

    const list = await mcp("tools/list");
    expect(list.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "add_basic",
      "add_words",
      "bulk_import",
      "create_deck",
      "delete_note",
      "get_due",
      "get_pending_grading",
      "lesson_history",
      "list_decks",
      "lookup",
      "note_history",
      "nudge_cards",
      "rate",
      "regrade_reviews",
      "search_notes",
      "session_end",
      "session_start",
      "set_directions",
      "set_schedule",
      "settings",
      "stale_words",
      "stats",
      "teaching_items",
      "update_deck",
      "update_note",
      "update_notes",
    ]);

    const added = await tool("add_words", { deck: "Japanese", words: [{ kanji: "犬", kana: "いぬ", meaning: "dog" }] });
    expect(added.data[0].cards).toHaveLength(4);

    const due = await tool("get_due", {});
    const prompt = due.data.items[0].prompts[0];
    expect(prompt.show).toBe("kanji");
    const rated = await tool("rate", {
      reviews: prompt.ask.map((a: { card_id: string; face: string }) => ({
        card_id: a.card_id,
        rating: a.face === "kana" ? "good" : "again",
      })),
    });
    expect(rated.data).toHaveLength(2);
    // Lean result: next_due as local wall-clock time (verbose: true gives ISO + next_due_local).
    expect(Object.keys(rated.data[0]).sort()).toEqual(["card_id", "next_due", "rating"]);
    expect(rated.data[0].next_due).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d$/);
    // search_notes: lean cards are one line per direction; verbose: true gives the full card objects.
    const lean = (await tool("search_notes", { query: "犬" })).data;
    expect(lean[0].cards["kanji>kana"]).toMatch(/^\w+(, due [-\d: ]+)?(, suspended)? \([-0-9a-f]+\)$/);
    const full = (await tool("search_notes", { query: "犬", verbose: true })).data;
    expect(full[0].cards[0]).toHaveProperty("due_local");

    const err = await tool("rate", { reviews: [{ card_id: "nope", rating: "good" }] });
    expect(err.isError).toBe(true);

    // Data landed under the logged-in user.
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM review_log WHERE user_id = 'u-e2e'`).first<{
      n: number;
    }>();
    expect(n!.n).toBe(2);

    // Teaching session over the wire: start, end with a content-addressed review, guarded delete.
    const start = await tool("session_start", { kind: "voice", ask_mode: "same_script", tz: "Asia/Tokyo" });
    expect(start.data.server_version).toMatch(/^\d{4}-\d\d-\d\d\+[0-9a-f]{12}$/);
    expect(init.result.serverInfo.version).toBe(start.data.server_version);
    expect(start.data.since_local).toMatch(/\(Asia\/Tokyo\)$/);
    const end = await tool("session_end", {
      session_id: start.data.session_id,
      reviews: [
        {
          kana: "ねこ",
          kanji: "猫",
          meaning: "cat",
          direction: "kanji>meaning",
          rating: "again",
          reviewed_at: "2020-01-01 10:00",
        },
      ],
      deck: "Japanese",
    });
    // Compact by default: counts and created notes, no per-review blocks.
    expect(end.data.notes_created).toEqual([{ note_id: expect.any(String), kanji: "猫", kana: "ねこ" }]);
    expect(end.data.reviews).toBeUndefined();
    expect(end.data.summary).toMatchObject({ reviews_applied: 1, ratings: { again: 1 } });
    const noConfirm = await tool("delete_note", { note_ids: [end.data.notes_created[0].note_id], confirm: false });
    expect(noConfirm.isError).toBe(true);
    // Length limits are enforced by the schema.
    const tooLong = await mcp("tools/call", {
      name: "add_words",
      arguments: { deck: "Japanese", words: [{ kana: "ながい", meaning: "x".repeat(2001) }] },
    });
    expect(tooLong.error ?? tooLong.result.isError).toBeTruthy();
    // A misspelled field is refused (it used to be dropped), with the one that was meant.
    const typo = await mcp("tools/call", {
      name: "session_end",
      arguments: { session_id: "x", lesson_notes: "Lost?", reviews: [{ card_id: "y", rating: "good", answr: "z" }] },
    });
    const said = JSON.stringify(typo);
    expect(said).toContain("lesson_notes: did you mean lesson_note?");
    expect(said).toContain("reviews[0].answr: did you mean answer?");
    const del = await tool("delete_note", { note_ids: [end.data.notes_created[0].note_id], confirm: true });
    expect(del.data.deleted[0]).toMatchObject({ kanji: "猫", reviews: 1 });
  });

  it("signing in on a second connector keeps the first one signed in", async () => {
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = await reg.json<{ client_id: string }>();
    const signIn = async () => {
      const verifier = crypto.randomUUID() + crypto.randomUUID();
      const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
      const a = await startAuthorize(client_id, challenge);
      const ok = await postLogin(a.handle, a.cookie, "me@example.com", "correct horse");
      const code = new URL(ok.headers.get("Location")!).searchParams.get("code")!;
      const tok = await call("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT,
          client_id,
          code_verifier: verifier,
          resource: `${BASE}/mcp`,
        }),
      });
      return tok.json<{ access_token: string; refresh_token: string }>();
    };
    const ja = await signIn(); // e.g. the Japanese connector
    await signIn(); // then the German one, same claude.ai client
    const list = await call("/mcp/ja", {
      method: "POST",
      headers: {
        Host: "localhost",
        Authorization: `Bearer ${ja.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(list.status).toBe(200);
    const refreshed = await call("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: ja.refresh_token, client_id }),
    });
    expect(refreshed.status).toBe(200);
  });

  it("serves the German tools on /mcp/de with the same token", async () => {
    const list = await mcp("tools/list", {}, "/mcp/de");
    const tools = list.result.tools as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["session_start", "session_end", "add_words", "get_due", "lookup", "bulk_import", "rate"]),
    );
    // settings: the daily new-note budget only (no furigana_known_days).
    const settings = tools.find((t) => t.name === "settings")!;
    expect(settings.inputSchema).toHaveProperty("properties.new_per_day");
    expect(settings.inputSchema).not.toHaveProperty("properties.furigana_known_days");
    // Same shared tools as the Japanese server.
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["nudge_cards", "lesson_history"]));
    for (const bad of [/kana/i, /kanji/i, /romaji/i, /furigana/i, /\bIME\b/])
      expect(JSON.stringify(tools)).not.toMatch(bad);
    const addWords = tools.find((t) => t.name === "add_words")!;
    expect(JSON.stringify(addWords.inputSchema)).toContain("lemma");
    const deTool = async (name: string, args: unknown) => {
      const r = await mcp("tools/call", { name, arguments: args }, "/mcp/de");
      expect(r.error).toBeUndefined();
      expect(r.result.isError, r.result.content[0].text).toBeFalsy();
      return JSON.parse(r.result.content[0].text);
    };
    const added = await deTool("add_words", {
      deck: "German",
      words: [{ lemma: "der Kuchen, die Kuchen", meaning: "cake" }],
    });
    expect(added[0]).toMatchObject({ status: "created", lemma: "Kuchen", article: "der" });
    const start = await deTool("session_start", { kind: "text" });
    expect(start.server_version).toMatch(/\+[0-9a-f]{12}$/);
    expect(start.due.items[0].faces).toEqual({ de: "der Kuchen", meaning: "cake" });
    const end = await deTool("session_end", {
      session_id: start.session_id,
      verbose: true,
      reviews: [{ lemma: "Kuchen", direction: "meaning>de", rating: "hard", parts: { article: false } }],
    });
    expect(end.reviews[0]).toMatchObject({ lemma: "Kuchen", parts: { article: false } });
    // The Japanese connector doesn't see German decks.
    const ja = await tool("list_decks", {});
    expect(ja.data.map((d: { name: string }) => d.name)).not.toContain("German");
  });

  it("serves the English tools on /mcp/en with the same token", async () => {
    const list = await mcp("tools/list", {}, "/mcp/en");
    const tools = list.result.tools as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["session_start", "session_end", "add_words", "get_due", "lookup", "bulk_import", "rate"]),
    );
    for (const bad of [/kana/i, /kanji/i, /romaji/i, /furigana/i, /\bIME\b/, /lemma/, /\barticle\b/])
      expect(JSON.stringify(tools)).not.toMatch(bad);
    expect(JSON.stringify(tools.find((t) => t.name === "add_words")!.inputSchema)).toContain("verb_forms");
    const enTool = async (name: string, args: unknown) => {
      const r = await mcp("tools/call", { name, arguments: args }, "/mcp/en");
      expect(r.error).toBeUndefined();
      expect(r.result.isError, r.result.content[0].text).toBeFalsy();
      return JSON.parse(r.result.content[0].text);
    };
    const added = await enTool("add_words", { deck: "English", words: [{ word: "go, went, gone", meaning: "aller" }] });
    expect(added[0]).toMatchObject({ status: "created", word: "go", pos: "verb" });
    const start = await enTool("session_start", { kind: "text" });
    expect(start.server_version).toMatch(/\+[0-9a-f]{12}$/);
    expect(start.due.items[0].faces).toEqual({ en: "go", meaning: "aller" });
    const end = await enTool("session_end", {
      session_id: start.session_id,
      verbose: true,
      reviews: [{ word: "go", direction: "meaning>en", rating: "hard", parts: { past: true, participle: false } }],
    });
    expect(end.reviews[0]).toMatchObject({ word: "go", parts: { participle: false } });
    // German and Japanese connectors don't see the English deck.
    const deDecks = JSON.parse(
      (await mcp("tools/call", { name: "list_decks", arguments: {} }, "/mcp/de")).result.content[0].text,
    );
    expect(deDecks.map((d: { name: string }) => d.name)).not.toContain("English");
    const ja = await tool("list_decks", {});
    expect(ja.data.map((d: { name: string }) => d.name)).not.toContain("English");
  });

  it("serves the Portuguese tools on /mcp/pt with the same token", async () => {
    const list = await mcp("tools/list", {}, "/mcp/pt");
    const tools = list.result.tools as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["session_start", "session_end", "add_words", "get_due", "lookup", "bulk_import", "rate"]),
    );
    for (const bad of [/kana/i, /kanji/i, /furigana/i, /Kölner/, /umlaut/i, /separable/, /\bder\b/])
      expect(JSON.stringify(tools)).not.toMatch(bad);
    const ptTool = async (name: string, args: unknown) => {
      const r = await mcp("tools/call", { name, arguments: args }, "/mcp/pt");
      expect(r.error).toBeUndefined();
      expect(r.result.isError, r.result.content[0].text).toBeFalsy();
      return JSON.parse(r.result.content[0].text);
    };
    const added = await ptTool("add_words", {
      deck: "Português",
      words: [{ lemma: "o pão, os pães", meaning: "pain" }],
    });
    expect(added[0]).toMatchObject({ status: "created", lemma: "pão", article: "o" });
    const start = await ptTool("session_start", { kind: "text" });
    expect(start.due.items[0].faces).toEqual({ pt: "o pão", meaning: "pain" });
    const end = await ptTool("session_end", {
      session_id: start.session_id,
      verbose: true,
      reviews: [{ lemma: "pao", direction: "meaning>pt", rating: "hard", parts: { article: false } }],
    });
    expect(end.reviews[0]).toMatchObject({ lemma: "pão", parts: { article: false } });
    const enDecks = JSON.parse(
      (await mcp("tools/call", { name: "list_decks", arguments: {} }, "/mcp/en")).result.content[0].text,
    );
    expect(enDecks.map((d: { name: string }) => d.name)).not.toContain("Português");
  });

  it("serves the Arabic tools on /mcp/ar with the same token", async () => {
    const list = await mcp("tools/list", {}, "/mcp/ar");
    const tools = list.result.tools as { name: string; description: string; inputSchema: unknown }[];
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["session_start", "session_end", "add_words", "get_due", "lookup", "bulk_import", "rate"]),
    );
    for (const bad of [/kana/i, /kanji/i, /furigana/i, /Kölner/, /umlaut/i, /separable/, /\bder\b/, /French/, /o pão/])
      expect(JSON.stringify(tools)).not.toMatch(bad);
    const arTool = async (name: string, args: unknown) => {
      const r = await mcp("tools/call", { name, arguments: args }, "/mcp/ar");
      expect(r.error).toBeUndefined();
      expect(r.result.isError, r.result.content[0].text).toBeFalsy();
      return JSON.parse(r.result.content[0].text);
    };
    const added = await arTool("add_words", { deck: "العربية", words: [{ lemma: "كِتَاب ج كُتُب", meaning: "book" }] });
    expect(added[0]).toMatchObject({ status: "created", lemma: "كِتَاب", pos: "noun" });
    const start = await arTool("session_start", { kind: "text" });
    expect(start.due.items[0].faces).toEqual({ ar: "كِتَاب", meaning: "book" });
    const end = await arTool("session_end", {
      session_id: start.session_id,
      verbose: true,
      reviews: [{ lemma: "كتاب", direction: "meaning>ar", rating: "hard", parts: { plural: false } }],
    });
    expect(end.reviews[0]).toMatchObject({ lemma: "كِتَاب", parts: { plural: false } });
    const ptDecks = JSON.parse(
      (await mcp("tools/call", { name: "list_decks", arguments: {} }, "/mcp/pt")).result.content[0].text,
    );
    expect(ptDecks.map((d: { name: string }) => d.name)).not.toContain("العربية");
  });

  it("serves every language on /mcp with a language parameter", async () => {
    const all = async (name: string, args: unknown) => {
      const r = await mcp("tools/call", { name, arguments: args }, "/mcp");
      expect(r.error).toBeUndefined();
      return { isError: !!r.result.isError, text: r.result.content[0].text as string };
    };
    const init = await mcp(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
      "/mcp",
    );
    // Short instructions; the language's rules come with session_start.
    expect(init.result.instructions.length).toBeLessThan(1200);
    const tools = (await mcp("tools/list", {}, "/mcp")).result.tools as { name: string; inputSchema: any }[];
    expect(tools).toHaveLength(27); // the languages' 26 + tool_notes
    // Only the user's languages (earlier tests created ja, de, en, pt and ar decks).
    expect(tools[0]!.inputSchema.properties.language.enum).toEqual(["ja", "de", "en", "pt", "ar"]);

    const ja = await all("add_words", {
      language: "ja",
      deck: "All",
      words: [{ kanji: "鳥", kana: "とり", meaning: "bird" }],
    });
    expect(JSON.parse(ja.text)[0]).toMatchObject({ status: "created", kanji: "鳥" });
    const de = await all("add_words", {
      language: "de",
      deck: "All",
      words: [{ lemma: "der Vogel, die Vögel", meaning: "bird" }],
    });
    expect(JSON.parse(de.text)[0]).toMatchObject({ status: "created", lemma: "Vogel", article: "der" });
    // Each call is validated with its language's own schema.
    const bad = await all("add_words", {
      language: "de",
      deck: "All",
      words: [{ kanji: "鳥", kana: "とり", meaning: "bird" }],
    });
    expect(bad.isError).toBe(true);
    expect((await all("add_words", { deck: "All", words: [] })).text).toMatch(/give language/);

    const start = JSON.parse((await all("session_start", { language: "de", include_due: false })).text);
    expect(start.language_rules).toMatch(/German/);
    expect(start.tool_notes_for).toEqual(expect.arrayContaining(["session_end"]));
    expect(start.tool_notes_for).not.toContain("add_basic");
    // Every supported language, studied or not: list_decks without language, then start one.
    const listed = () =>
      all("list_decks", {}).then(
        (r) => JSON.parse(r.text) as { languages: { language: string; name: string; decks: unknown[] }[] },
      );
    const before = await listed();
    expect(before.languages.map((l) => l.language)).toEqual(["ja", "de", "en", "pt", "ar"]);
    expect((await all("create_deck", { language: "ar", name: "First" })).isError).toBe(false);
    expect((await listed()).languages.find((l) => l.language === "ar")!.decks).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "First" })]),
    );
    // format md: session_start patched, then rendered; other tools rendered by the language's server.
    const md = (await all("session_start", { language: "de", include_due: false, format: "md" })).text;
    expect(md).toMatch(/^session_id: /m);
    expect(md).toMatch(/^## language_rules\n.*German/m);
    expect(md).not.toMatch(/_local: |"session_id"/);
    const found = (await all("search_notes", { language: "ja", format: "md" })).text;
    expect(found).toMatch(/^- type: word · .*note_id: /m);
    // Language details live in tool_notes, not in the shared descriptions.
    const notes = JSON.parse(
      (await all("tool_notes", { language: "ja", tools: ["add_basic", "teaching_items"] })).text,
    );
    expect(notes.add_basic).toMatch(/Furigana/);
    expect(notes.teaching_items).toMatch(/no notes/);
    expect(JSON.stringify(tools.find((t) => t.name === "add_basic"))).not.toMatch(/Furigana/);
    expect(start.tools_hash).toMatch(/^[0-9a-f]{12}$/);
    const decks = JSON.parse((await all("list_decks", { language: "ja" })).text);
    expect(decks.map((d: { name: string }) => d.name)).toContain("All");
  });

  it("sign out everywhere disconnects the teachers too", async () => {
    const login = await call("/login", {
      method: "POST",
      body: new URLSearchParams({ email: "me@example.com", password: "correct horse" }),
      redirect: "manual",
    });
    const out = await call("/api/signout-everywhere", {
      method: "POST",
      headers: { Cookie: cookiesFrom(login), "X-Requested-With": "flash" },
    });
    expect((await out.json<{ teachers_disconnected: number }>()).teachers_disconnected).toBeGreaterThan(0);
    const res = await call("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" });
    expect(res.status).toBe(401);
  });
});
