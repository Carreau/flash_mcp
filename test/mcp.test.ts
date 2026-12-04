import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SERVER_DATE, SERVER_VERSION, TOOLS_HASH, buildServer, hashToolDefs, listToolDefs } from "../src/mcp";
import { type Store } from "../src/db/store";

describe("tools_hash", () => {
  const defs = [
    { name: "a", description: "first", inputSchema: z.toJSONSchema(z.object({ x: z.string() })) },
    { name: "b", description: "second", inputSchema: z.toJSONSchema(z.object({ y: z.number().optional() })) },
  ];

  it("is 12 hex chars, stable across calls and independent of tool/key order", async () => {
    const h = await hashToolDefs(defs);
    expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(await hashToolDefs(defs)).toBe(h);
    expect(await hashToolDefs([...defs].reverse())).toBe(h);
    const real = listToolDefs(buildServer(undefined as unknown as Store));
    expect(await hashToolDefs(real)).toBe(TOOLS_HASH);
    expect(SERVER_VERSION).toBe(`${SERVER_DATE}+${TOOLS_HASH}`);
  });

  it("changes when a schema, description or tool name changes", async () => {
    const h = await hashToolDefs(defs);
    const withField = [
      defs[0]!,
      {
        ...defs[1]!,
        inputSchema: z.toJSONSchema(z.object({ y: z.number().optional(), verified: z.boolean().optional() })),
      },
    ];
    expect(await hashToolDefs(withField)).not.toBe(h);
    expect(await hashToolDefs([{ ...defs[0]!, description: "changed" }, defs[1]!])).not.toBe(h);
    expect(await hashToolDefs([defs[0]!, { ...defs[1]!, name: "c" }])).not.toBe(h);
  });
});

describe("per-language server versions", () => {
  it("each connector hashes its own tool set, so a change in one language never forces a reconnect in another", async () => {
    const { TOOLS_HASH_DE, SERVER_VERSION_DE } = await import("../src/mcp-de");
    const { TOOLS_HASH_EN, SERVER_VERSION_EN } = await import("../src/mcp-en");
    const { TOOLS_HASH_PT, SERVER_VERSION_PT } = await import("../src/mcp-pt");
    const { TOOLS_HASH_AR, SERVER_VERSION_AR } = await import("../src/mcp-ar");
    for (const h of [TOOLS_HASH_DE, TOOLS_HASH_EN, TOOLS_HASH_PT, TOOLS_HASH_AR]) expect(h).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set([TOOLS_HASH, TOOLS_HASH_DE, TOOLS_HASH_EN, TOOLS_HASH_PT, TOOLS_HASH_AR]).size).toBe(5);
    expect(SERVER_VERSION_DE).toBe(`${SERVER_DATE}+${TOOLS_HASH_DE}`);
    expect(SERVER_VERSION_EN).toBe(`${SERVER_DATE}+${TOOLS_HASH_EN}`);
    expect(SERVER_VERSION_PT).toBe(`${SERVER_DATE}+${TOOLS_HASH_PT}`);
    expect(SERVER_VERSION_AR).toBe(`${SERVER_DATE}+${TOOLS_HASH_AR}`);
  });
});

// The whole tool surface of each connector (names, descriptions, input schemas), pinned. A refactor
// (e.g. one shared factory for the word connectors) must leave these byte-identical, so tools_hash
// doesn't change and no teacher has to reconnect. A deliberate tool change updates the snapshot
// (vitest -u) and the matching tools hash.
describe("tool surface snapshots", () => {
  it("is unchanged for every connector", async () => {
    const { CONNECTORS } = await import("../src/connectors");
    const { LANGUAGE_CODES } = await import("../src/languages");
    const none = undefined as never;
    for (const lang of LANGUAGE_CODES) {
      const defs = listToolDefs(CONNECTORS[lang].buildServer(none));
      await expect(JSON.stringify(defs, null, 1)).toMatchFileSnapshot(`./__snapshots__/tools-${lang}.json`);
    }
  });
});

// The all-language connector (/mcp): merged tool list, pinned like the per-language ones.
describe("all-language connector", () => {
  it("merges the languages' tools, each with a language parameter", async () => {
    const { env } = await import("cloudflare:test");
    const { LANGUAGE_CODES } = await import("../src/languages");
    const { buildUnifiedServer } = await import("../src/mcp-unified");
    const server = await buildUnifiedServer(env.DB, "nobody", LANGUAGE_CODES);
    const defs = listToolDefs(server);
    await expect(JSON.stringify(defs, null, 1)).toMatchFileSnapshot("./__snapshots__/tools-all.json");
    const names = defs.map((d) => d.name);
    expect(names).toEqual(expect.arrayContaining(["session_start", "session_end", "add_words", "teaching_items"]));
    for (const d of defs) {
      const schema = d.inputSchema as { properties: Record<string, { enum?: string[] }>; required: string[] };
      // list_decks without language lists every language.
      if (d.name !== "list_decks") expect(schema.required).toContain("language");
      expect(schema.properties.language!.enum!.length).toBeGreaterThan(0);
    }
    // Fields only some languages have are marked.
    const addWords = JSON.stringify(defs.find((d) => d.name === "add_words"));
    expect(addWords).toContain("[ja]");
    expect(addWords).toMatch(/\[de[^\]]*\]/);
  });
});

describe("all-language connector, new learner", () => {
  it("lists every language with no decks, and create_deck starts one", async () => {
    const { env } = await import("cloudflare:test");
    const { buildUnifiedServer } = await import("../src/mcp-unified");
    const { makeUser } = await import("./helpers");
    type Handler = (a: unknown, c: unknown) => Promise<{ content: { text: string }[] }>;
    const server = await buildUnifiedServer(env.DB, await makeUser());
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools;
    const call = async (name: string, args: unknown) => (await tools[name]!.handler(args, {})).content[0]!.text;
    const decks = async () =>
      Object.fromEntries(
        (
          JSON.parse(await call("list_decks", {})) as { languages: { language: string; decks: { name: string }[] }[] }
        ).languages.map((l) => [l.language, l.decks.map((d) => d.name)]),
      );
    expect(await decks()).toEqual({ ja: [], de: [], en: [], pt: [], ar: [] });
    await call("create_deck", { language: "pt", name: "Primeiro" });
    expect((await decks()).pt).toEqual(["Primeiro"]);
    // Only the one-language connectors point to this one.
    expect(await call("session_start", { language: "pt" })).not.toContain("all_languages_connector");
    const { CONNECTORS } = await import("../src/connectors");
    const one = CONNECTORS.pt.buildServer(CONNECTORS.pt.makeStore(env.DB, await makeUser())) as unknown as {
      _registeredTools: Record<string, { handler: Handler }>;
    };
    expect((await one._registeredTools.session_start!.handler({}, {})).content[0]!.text).toContain(
      "all_languages_connector",
    );
    expect(await call("session_end", { language: "pt", session_id: "x", next_step: "Lost?" })).toContain(
      "next_step: did you mean next_steps?",
    );
    // export returns plain markdown, not JSON.
    expect(await call("teaching_items", { language: "pt", export: "vocabulary" })).toMatch(/^# Vocabulary \(pt, /);
  });
});
