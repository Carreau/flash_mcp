// One-off repair: drop furigana links the auto-link added wrongly before 2 Dec 2026
// ({私|わたし|私たち}は: the text after doesn't continue 私たち). See dropWrongLinks.
//
//   npx wrangler d1 execute flash-mcp --remote --json --command \
//     "SELECT id, front, back, notes, trap, extra FROM notes WHERE front LIKE '%{%|%|%}%' OR back LIKE '%{%|%|%}%' OR notes LIKE '%{%|%|%}%' OR trap LIKE '%{%|%|%}%' OR extra LIKE '%{%|%|%}%'" > rows.json
//   npx tsx scripts/relink-furigana.ts rows.json relink.sql   # prints what changes
//   npx wrangler d1 execute flash-mcp --remote --file relink.sql
import { readFileSync, writeFileSync } from "node:fs";
import { dropWrongLinks } from "../src/model/furigana";

type Row = Record<string, string | null> & { id: string };

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("usage: relink-furigana.ts <rows.json> <out.sql>");
const parsed = JSON.parse(readFileSync(input, "utf8")) as { results: Row[] }[] | { results: Row[] };
const rows = (Array.isArray(parsed) ? parsed[0]! : parsed).results;

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
const sql: string[] = [];
for (const r of rows) {
  const set: string[] = [];
  for (const col of ["front", "back", "notes", "trap"]) {
    const v = r[col];
    if (!v) continue;
    const { text, dropped } = dropWrongLinks(v);
    if (!dropped.length) continue;
    console.log(`${r.id} ${col}: ${dropped.join(", ")}\n  ${v}\n→ ${text}`);
    set.push(`${col} = ${q(text)}`);
  }
  if (r.extra) {
    const extra = JSON.parse(r.extra) as Record<string, unknown>;
    if (typeof extra.example === "string") {
      const { text, dropped } = dropWrongLinks(extra.example);
      if (dropped.length) {
        console.log(`${r.id} extra.example: ${dropped.join(", ")}\n  ${extra.example}\n→ ${text}`);
        set.push(`extra = ${q(JSON.stringify({ ...extra, example: text }))}`);
      }
    }
  }
  if (set.length)
    sql.push(`UPDATE notes SET ${set.join(", ")}, updated_at = unixepoch() * 1000 WHERE id = ${q(r.id)};`);
}
writeFileSync(output, sql.join("\n") + "\n");
console.log(`${sql.length} of ${rows.length} notes to update → ${output}`);
