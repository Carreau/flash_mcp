// Export the whole database to backups/ (gitignored; it holds every learner's data).
//
//   npm run backup              the deployed database (also runs before each npm run deploy)
//   npm run backup -- --local   the wrangler dev database
//
// Keeps the last 30 exports. Restoring: see README "Backups".

import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";

const KEEP = 30;
const DIR = "backups";
const where = process.argv.includes("--local") ? "--local" : "--remote";

mkdirSync(DIR, { recursive: true, mode: 0o700 });
const file = `${DIR}/flash-mcp-${where.slice(2)}-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}.sql`;
execFileSync("npx", ["wrangler", "d1", "export", "flash-mcp", where, "--skip-confirmation", "--output", file], {
  stdio: ["ignore", "ignore", "inherit"],
});
chmodSync(file, 0o600);
const size = statSync(file).size;
if (!size) throw new Error(`${file} is empty`);
const old = readdirSync(DIR)
  .filter((f) => f.startsWith(`flash-mcp-${where.slice(2)}-`))
  .sort()
  .slice(0, -KEEP);
for (const f of old) rmSync(`${DIR}/${f}`);
console.log(`Backup: ${file} (${(size / 1e6).toFixed(1)} MB)`);
