import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreEn } from "../src/db/store-en";

// Teacher request of 2026-11-29: back>front-only basic notes without extra set_directions calls,
// per note (add_basic / session_end directions) or per deck (basic_directions).

let now = Date.parse("2026-11-29T09:00:00Z");
const clock = () => now;
let ja: Store;
let en: StoreEn;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-11-29T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  ja = new Store(env.DB, userId, clock);
  en = new StoreEn(env.DB, userId, clock);
});

const dirs = async (table: string, noteId: string) =>
  (
    await env.DB.prepare(`SELECT direction FROM ${table} WHERE note_id = ? AND suspended = 0 ORDER BY direction`)
      .bind(noteId)
      .all<{ direction: string }>()
  ).results.map((r) => r.direction);

describe("basic note directions", () => {
  it("add_basic takes directions per note, overriding reversible", async () => {
    const [a, b, c] = await en.addBasic("Sentences", [
      { front: "I give up.", back: "J'abandonne.", directions: ["back>front"] },
      { front: "It's raining.", back: "Il pleut.", reversible: true },
      { front: "See you.", back: "À plus.", directions: ["back>front"], reversible: true },
    ]);
    expect(await dirs("en_cards", a!.note_id)).toEqual(["back>front"]);
    expect(await dirs("en_cards", b!.note_id)).toEqual(["back>front", "front>back"]);
    expect(await dirs("en_cards", c!.note_id)).toEqual(["back>front"]);
  });

  it("rejects unknown basic directions", async () => {
    await expect(en.addBasic("Sentences", [{ front: "x", back: "y", directions: ["en>meaning"] }])).rejects.toThrow(
      /basic direction/,
    );
  });

  it("session_end add_basic takes directions", async () => {
    const s = await en.sessionStart({ kind: "text", include_due: false });
    const r: any = await en.sessionEnd(s.session_id, {
      add_basic: [{ front: "Break a leg.", back: "Merde !", directions: ["back>front"], deck: "Sentences" }],
    });
    const id = r.notes_created[0].note_id;
    expect(await dirs("en_cards", id)).toEqual(["back>front"]);
  });

  it("a deck's basic_directions apply to new basic notes only", async () => {
    await en.createDeck("Production", null, null, ["back>front"]);
    const [s] = await en.addBasic("Production", [{ front: "Hello.", back: "Bonjour." }]);
    expect(await dirs("en_cards", s!.note_id)).toEqual(["back>front"]);
    const [w] = await en.addWords("Production", [{ word: "dog", meaning: "chien" }]);
    expect(await dirs("en_cards", w!.note_id!)).toEqual(["en>meaning", "meaning>en"]);
    expect((await en.listDecks()).find((d) => d.name === "Production")).toMatchObject({
      basic_directions: ["back>front"],
    });
    // A note's own directions still win; clearing the default goes back to front>back.
    const [own] = await en.addBasic("Production", [{ front: "Bye.", back: "Salut.", directions: ["front>back"] }]);
    expect(await dirs("en_cards", own!.note_id)).toEqual(["front>back"]);
    await en.updateDeck("Production", { basic_directions: null });
    const [after] = await en.addBasic("Production", [{ front: "Thanks.", back: "Merci." }]);
    expect(await dirs("en_cards", after!.note_id)).toEqual(["front>back"]);
  });

  it("works for Japanese too", async () => {
    await ja.updateDeck((await ja.createDeck("文", null, null, ["back>front", "front>back"]))!.name, {
      description: "sentences",
    });
    const [s] = await ja.addBasic("文", [{ front: "おはよう", back: "good morning" }]);
    expect(await dirs("cards", s!.note_id)).toEqual(["back>front", "front>back"]);
  });
});

describe("words in parentheses are optional when checking meanings", () => {
  it("en: 'porter un chapeau' and 'porter' both match 'porter (un chapeau)'; expected is unchanged", async () => {
    const [w] = await en.addWords("Vocab", [{ word: "wear", pos: "verb", meaning: "porter (un chapeau)" }]);
    const note: any = await en.getNote(w!.note_id!);
    const card = note.cards.find((c: any) => c.direction === "en>meaning").card_id;
    const [full, short, wrong] = await en.checkAnswers([
      { card_id: card, answer: "porter un chapeau" },
      { card_id: card, answer: "porter" },
      { card_id: card, answer: "un chapeau" },
    ]);
    expect(full).toMatchObject({ correct: true });
    expect(short).toMatchObject({ correct: true });
    expect(wrong).toMatchObject({ correct: false });
    expect(full!.expected).not.toContain("porter un chapeau");
  });
});
