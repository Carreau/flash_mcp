/**
 * Kuliko (German → English cards) -> flash-mcp German bulk_import payload.
 *
 *   npx tsx scripts/import-kuliko-de.ts import/kuliko-de-raw.json import/german-bulk.json [--deck German] [--traps traps.json]
 *
 * The output is the argument object of the German connector's bulk_import tool
 * ({deck, on_conflict: "merge", rows}): send it through /mcp/de (Claude can do it), so the
 * import goes through the tested path. Nothing is written to any database here, and Kuliko
 * is never modified.
 *
 * - Fronts like "der Kuchen, die Kuchen" go in `entry` and are split into lemma/article/plural
 *   by the server (parseGermanEntry); this script also parses them to report warnings.
 * - Sentences (end with . ? ! or more than four words) become basic notes, German front →
 *   English back. Short multi-word expressions become word notes with pos "phrase".
 * - A Kuliko schedule, when the dump has one (due/next_review + optional stability,
 *   last_review), is mapped onto the recognition card (de>meaning); meaning>de starts new.
 * - Shaky items get a trap (built-in list below, extended with --traps {"lemma": "trap"}).
 * - Re-running is safe: rows carry external_id "kuliko:<id>" and on_conflict "merge".
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { foldDe, parseGermanEntry } from "../src/lang/de";
import { parseKulikoDump, type KulikoCard } from "./import-kuliko";

/** Known pitfalls from lessons, keyed by folded lemma (or phrase). */
export const DEFAULT_TRAPS: Record<string, string> = {
  immer: "immer = always (not 'only': that's nur)",
  will: "ich will / er will = I want / he wants (not the future 'will': that's werden)",
  bekommen: "bekommen = to get, receive (not 'become': that's werden)",
  gluecklich: "glücklich = happy (lucky is Glück haben)",
  "mein freund": "mein Freund = my (boy)friend: one man, 'he' (not 'they' / 'friends': meine Freunde)",
};

export interface BulkRowOut {
  entry?: string;
  meaning?: string;
  front?: string;
  back?: string;
  trap?: string;
  tags: string[];
  external_id: string;
  alt_meanings?: string[];
  schedule?: { due: string; stability?: number; last_review?: string; state?: string };
}

export interface ConvertResult {
  payload: { deck: string; on_conflict: "merge"; rows: BulkRowOut[] };
  report: {
    words: number;
    basic: number;
    traps: string[];
    warnings: string[];
    duplicates: string[];
    scheduled: number;
  };
}

const isSentence = (s: string) => /[.?!]\s*$/.test(s.trim()) || s.trim().split(/\s+/).length > 4;

/** A schedule found on a raw Kuliko item (best effort: field names vary between dumps). */
function scheduleOf(raw: Record<string, unknown> | undefined): BulkRowOut["schedule"] | undefined {
  if (!raw) return undefined;
  const pick = (...keys: string[]) => keys.map((k) => raw[k]).find((v) => v != null && v !== "");
  const due = pick("due", "due_date", "next_review", "next_review_at", "nextReview");
  if (typeof due !== "string" && typeof due !== "number") return undefined;
  const iso = (v: unknown) => (typeof v === "number" ? new Date(v).toISOString() : String(v));
  const stability = pick("stability", "interval", "interval_days");
  const last = pick("last_review", "last_reviewed_at", "lastReview");
  return {
    due: iso(due),
    ...(typeof stability === "number" && stability > 0 ? { stability } : {}),
    ...(last != null ? { last_review: iso(last) } : {}),
  };
}

/** Raw items by Kuliko id (to read fields parseKulikoDump drops, like a schedule). */
function rawById(text: string) {
  const out = new Map<string, Record<string, unknown>>();
  let v: unknown = JSON.parse(text);
  if (v && typeof v === "object" && "result" in v && typeof v.result === "string")
    v = JSON.parse((v as { result: string }).result);
  const items: unknown[] = Array.isArray(v) ? v : ((v as { data?: unknown[] })?.data ?? []);
  for (const it of items) {
    const o = it as { type?: string; data?: unknown };
    const c = (o.type === "flashcards" && o.data ? o.data : it) as Record<string, unknown>;
    if (typeof c.id === "string") out.set(c.id, { ...(it as Record<string, unknown>), ...c });
  }
  return out;
}

export function convert(
  cards: KulikoCard[],
  opts: { deck?: string; traps?: Record<string, string>; raw?: Map<string, Record<string, unknown>> } = {},
): ConvertResult {
  const deck = opts.deck ?? "German";
  const traps = Object.fromEntries(
    Object.entries({ ...DEFAULT_TRAPS, ...(opts.traps ?? {}) }).map(([k, v]) => [foldDe(k), v]),
  );
  const rows: BulkRowOut[] = [];
  const report: ConvertResult["report"] = { words: 0, basic: 0, traps: [], warnings: [], duplicates: [], scheduled: 0 };
  const byKey = new Map<string, BulkRowOut>();
  const trapFor = (text: string, lemma?: string) => {
    const f = foldDe(text);
    const hit =
      (lemma ? traps[foldDe(lemma)] : undefined) ??
      Object.entries(traps).find(([k]) =>
        new RegExp(`(^|[^\\p{L}])${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "u").test(f),
      )?.[1];
    return hit;
  };
  for (const c of cards) {
    const q = c.question.trim();
    const a = c.answer.trim();
    if (!q || !a) {
      report.warnings.push(`${c.id}: empty question or answer, skipped`);
      continue;
    }
    const tags = [...new Set(["kuliko", ...(c.tags ?? [])].map((t) => t.trim()).filter(Boolean))];
    const schedule = scheduleOf(opts.raw?.get(c.id));
    if (schedule) report.scheduled++;
    const base = { tags, external_id: `kuliko:${c.id}`, ...(schedule ? { schedule } : {}) };
    if (isSentence(q)) {
      const trap = trapFor(q);
      rows.push({ front: q, back: a, ...(trap ? { trap } : {}), ...base });
      if (trap) report.traps.push(q);
      report.basic++;
      continue;
    }
    const parsed = parseGermanEntry(q);
    for (const w of parsed.warnings) report.warnings.push(`${q}: ${w}`);
    const key = `${parsed.article ?? ""}|${foldDe(parsed.lemma)}`;
    const dup = byKey.get(key);
    if (dup) {
      // Same word twice in Kuliko: keep one note, extra meanings become alt_meanings.
      if (foldDe(dup.meaning ?? "") !== foldDe(a)) dup.alt_meanings = [...new Set([...(dup.alt_meanings ?? []), a])];
      report.duplicates.push(`${q} (${c.id}) merged into ${dup.external_id}`);
      continue;
    }
    const trap = trapFor(q, parsed.lemma);
    const row: BulkRowOut = { entry: q, meaning: a, ...(trap ? { trap } : {}), ...base };
    if (trap) report.traps.push(q);
    byKey.set(key, row);
    rows.push(row);
    report.words++;
  }
  return { payload: { deck, on_conflict: "merge", rows }, report };
}

function main(argv: string[]) {
  const flags = new Map<string, string>();
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) flags.set(a.slice(2), argv[++i] ?? "");
    else pos.push(a);
  }
  if (pos.length !== 2) {
    console.error(
      "usage: import-kuliko-de.ts <kuliko-raw.json> <bulk-import.json> [--deck German] [--traps traps.json]",
    );
    process.exit(2);
  }
  const text = readFileSync(pos[0]!, "utf8");
  const traps = flags.get("traps")
    ? (JSON.parse(readFileSync(flags.get("traps")!, "utf8")) as Record<string, string>)
    : undefined;
  const { payload, report } = convert(parseKulikoDump(text), { deck: flags.get("deck"), traps, raw: rawById(text) });
  writeFileSync(pos[1]!, JSON.stringify(payload, null, 2) + "\n");
  console.log(
    `wrote ${pos[1]}: ${payload.rows.length} rows (${report.words} words, ${report.basic} sentences) for deck "${payload.deck}"`,
  );
  console.log(`with Kuliko schedule (→ de>meaning): ${report.scheduled}`);
  console.log(`traps: ${report.traps.length}`);
  report.traps.forEach((t) => console.log(`  ${t}`));
  console.log(`merged duplicates: ${report.duplicates.length}`);
  report.duplicates.forEach((d) => console.log(`  ${d}`));
  console.log(`parse warnings (check these rows): ${report.warnings.length}`);
  report.warnings.forEach((w) => console.log(`  ${w}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
