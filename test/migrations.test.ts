import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// test/setup.ts already applies every migration to a fresh in-memory D1 before
// each test file, so a broken migration fails the whole suite. This file adds
// a guard against destructive statements in every migration after 0001_init.sql
// (the consolidated schema of the old 0001–0014; new migrations start at 0015).

const FIRST_GUARDED = 2;
const DESTRUCTIVE = /DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM|\bUPDATE\s/i;
const ALLOW = /--\s*allow-destructive:\s*\S/;

describe("migrations", () => {
  it("apply to a fresh database", async () => {
    const { results } = await env.DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(env.TEST_MIGRATIONS.map((m) => m.name));
    const tables = await env.DB.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").first<{
      n: number;
    }>();
    expect(tables?.n).toBeGreaterThan(1);
  });

  it("migrations after 0001 are additive unless marked allow-destructive", () => {
    const offenders: string[] = [];
    for (const m of env.TEST_MIGRATIONS) {
      const num = Number(/^(\d+)/.exec(m.name)?.[1]);
      if (!(num >= FIRST_GUARDED)) continue;
      for (const [i, stmt] of m.queries.entries()) {
        // readD1Migrations splits on `;` and drops comments outside a statement,
        // so the marker has to sit inside it: `DROP TABLE x -- allow-destructive: why`
        // followed by the `;` on the next line.
        if (ALLOW.test(stmt)) continue;
        const code = stmt.replace(/--.*$/gm, "");
        if (DESTRUCTIVE.test(code)) offenders.push(`${m.name} (statement ${i + 1}): ${stmt.trim().slice(0, 100)}`);
      }
    }
    expect(
      offenders,
      "Destructive statement in a migration. Make it additive, or add `-- allow-destructive: <reason>` inside the statement, before its `;`.",
    ).toEqual([]);
  });
});
