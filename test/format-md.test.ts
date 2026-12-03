import { describe, expect, it } from "vitest";
import { toMarkdown } from "../src/format-md";

// format: "md" on read tools (teacher request 2a).

describe("toMarkdown", () => {
  it("one line per entry, ids last, local times only, empties and zeros dropped", () => {
    const md = toMarkdown({
      session_id: "s1",
      tz: "Europe/Paris",
      now: "2026-12-01T18:00:00.000Z",
      now_local: "2026-12-01 19:00 (Europe/Paris)",
      pending_grading: 0,
      empty: [],
      lesson_note: "line one\nline two",
      items: [
        {
          card_id: "c1",
          front: "{犬|いぬ}",
          front_display: "犬(いぬ)",
          parts: { article: false },
          tags: ["a", "b"],
          held: null,
        },
      ],
    });
    expect(md).toBe(
      [
        "session_id: s1",
        "tz: Europe/Paris",
        "now: 2026-12-01 19:00",
        "",
        "## lesson_note",
        "line one\nline two",
        "",
        "## items",
        "- front: {犬|いぬ} · parts: {article: false} · tags: a, b · card_id: c1",
      ].join("\n"),
    );
  });

  it("nests lists of objects inside entries and says the zone once", () => {
    const md = toMarkdown([
      {
        note_id: "n1",
        due: "2026-12-01T18:00:00.000Z",
        due_local: "2026-12-01 19:00 (Europe/Paris)",
        prompts: [{ show: "kanji", ask: [{ face: "kana", card_id: "c1" }] }],
      },
    ]);
    expect(md).toBe(
      [
        "times: Europe/Paris",
        "- due: 2026-12-01 19:00 · note_id: n1",
        "  - prompts:",
        "    - show: kanji",
        "      - ask:",
        "        - face: kana · card_id: c1",
      ].join("\n"),
    );
    expect(toMarkdown({ a: [], b: null })).toBe("(nothing)");
  });
});
