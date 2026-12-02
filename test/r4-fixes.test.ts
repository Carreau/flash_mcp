// R4 (store consolidation): the two small behaviour fixes that came with moving createDeck /
// updateDeck into StoreCore.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";

let now = Date.parse("2026-12-02T09:00:00Z");
const clock = () => now;

let de: StoreDe;
let ja: Store;
let userId: string;
beforeEach(async () => {
  now = Date.parse("2026-12-02T09:00:00Z");
  userId = crypto.randomUUID();
  await env.DB.prepare(`INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, 'x', 0)`)
    .bind(userId, `${userId}@example.com`)
    .run();
  de = new StoreDe(env.DB, userId, clock);
  ja = new Store(env.DB, userId, clock);
});

const description = async (table: string, name: string) =>
  (await env.DB.prepare(`SELECT description FROM ${table} WHERE user_id = ? AND name = ?`)
    .bind(userId, name)
    .first<{ description: string | null }>())!.description;

describe("R4 fixes", () => {
  it("Japanese createDeck trims the description (blank = none), like the word languages", async () => {
    await ja.createDeck("JP", "  lesson words \n");
    await ja.createDeck("Empty", "   ");
    expect(await description("decks", "JP")).toBe("lesson words");
    expect(await description("decks", "Empty")).toBeNull();
    await de.createDeck("DE", "  Lektion ");
    expect(await description("de_decks", "DE")).toBe("Lektion");
  });

  it("word-language updateDeck(apply_to_existing) only rewrites notes whose directions change", async () => {
    await de.createDeck("Deutsch");
    const [same, other] = await de.addWords("Deutsch", [
      { lemma: "Hund", article: "der", meaning: "dog" },
      { lemma: "Katze", article: "die", meaning: "cat", directions: ["de>meaning"] },
    ]);
    const created = now;
    now += 3_600_000;
    const res = await de.updateDeck("Deutsch", {
      default_directions: ["de>meaning", "meaning>de"],
      apply_to_existing: true,
    });
    expect(res.applied_to_existing).toEqual({
      word_notes: 2,
      cards_created: 1,
      cards_suspended: 0,
      cards_reactivated: 0,
    });
    const rows = new Map(
      (
        await env.DB.prepare(`SELECT id, enabled_directions, updated_at FROM de_notes WHERE user_id = ?`)
          .bind(userId)
          .all<{ id: string; enabled_directions: string; updated_at: number }>()
      ).results.map((r) => [r.id, r]),
    );
    expect(rows.get(same!.note_id!)!.updated_at).toBe(created);
    expect(rows.get(other!.note_id!)).toMatchObject({
      enabled_directions: JSON.stringify(["de>meaning", "meaning>de"]),
      updated_at: now,
    });
  });
});
