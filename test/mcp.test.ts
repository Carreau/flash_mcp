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
    const { buildServerDe } = await import("../src/mcp-de");
    const { buildServerEn } = await import("../src/mcp-en");
    const { buildServerPt } = await import("../src/mcp-pt");
    const { buildServerAr } = await import("../src/mcp-ar");
    const none = undefined as never;
    const surfaces = {
      ja: listToolDefs(buildServer(none)),
      de: listToolDefs(buildServerDe(none)),
      en: listToolDefs(buildServerEn(none)),
      pt: listToolDefs(buildServerPt(none)),
      ar: listToolDefs(buildServerAr(none)),
    };
    for (const [lang, defs] of Object.entries(surfaces))
      await expect(JSON.stringify(defs, null, 1)).toMatchFileSnapshot(`./__snapshots__/tools-${lang}.json`);
  });
});
