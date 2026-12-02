import { describe, expect, it } from "vitest";
import { CONNECTORS } from "../src/connectors";
import { LANGUAGE_CODES, LANGUAGE_META, mcpPath } from "../src/languages";
import { ICON_COLORS, ICON_PNGS } from "../src/web/icons.generated";

// The language registry: every language is complete everywhere it is listed.
describe("language registry", () => {
  it.each(LANGUAGE_CODES)("%s is complete", (code) => {
    const c = CONNECTORS[code];
    expect(c.schema.language).toBe(code);
    expect(mcpPath(code)).toBe(`/mcp/${code}`);
    // Every note form field is one the API lets through (PATCH /api/<lang>/notes/<id>).
    for (const f of LANGUAGE_META[code].form) expect(c.editFields).toContain(f.name);
    for (const d of c.wordDirections) expect(c.faces).toEqual(expect.arrayContaining(d.split(">")));
    // Home-screen icon (npx tsx scripts/make-icons.ts).
    expect(Object.keys(ICON_PNGS[code] ?? {})).toEqual(["180", "192", "512"]);
    expect(ICON_COLORS[code]).toMatch(/^#/);
  });

  it("word languages' edit fields come from their stores", () => {
    expect(CONNECTORS.de.editFields).toEqual(["lemma", "article", "plural", "pos", "verb_forms", "separable"]);
    expect(CONNECTORS.en.editFields).toEqual(["word", "pos", "ipa", "verb_forms", "particle", "variants"]);
    expect(CONNECTORS.pt.editFields).toEqual(["lemma", "article", "plural", "pos", "verb_forms"]);
    expect(CONNECTORS.ar.editFields).toEqual(["lemma", "pos", "gender", "plural", "present", "root", "translit"]);
  });
});
