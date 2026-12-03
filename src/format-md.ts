// `format: "md"` on read tools (teacher request 2a): the same data as markdown, one line per entry
// with ids inline, for fewer tokens than indented JSON. Generic over any result shape, so every
// language and tool renders the same way. Input is a result after addLocalTimes: an ISO time is
// replaced by its local twin, the zone is said once at the top; empty values, zeros and furigana
// display / ruby renderings are dropped (false is kept: a wrong part says something).

type Rec = Record<string, unknown>;

const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isId = (k: string) => k === "id" || k.endsWith("_id") || k.endsWith("_ids");
const HIDDEN = /(^|_)(display|ruby)$/;
const ZONE = / \(([^()]+)\)$/;

/** Drop empty values and display forms; replace ISO times with their local twin (zone noted once). */
function clean(v: unknown, zone: { name?: string }): unknown {
  if (Array.isArray(v)) {
    const out = v.map((x) => clean(x, zone)).filter((x) => x !== undefined);
    return out.length ? out : undefined;
  }
  if (isObj(v)) {
    const out: Rec = {};
    for (const [k, x] of Object.entries(v)) {
      if (HIDDEN.test(k) || k.endsWith("_local")) continue;
      const local = v[`${k}_local`];
      if (typeof local === "string") {
        zone.name ??= ZONE.exec(local)?.[1];
        out[k] = local.replace(ZONE, "");
        continue;
      }
      const c = clean(x, zone);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return v === null || v === "" || v === 0 ? undefined : v;
}

const text = (v: unknown) => String(v).replace(/\s*\n\s*/g, " ⏎ ");

/** A value on one line. */
function inline(v: unknown): string {
  if (isScalar(v)) return text(v);
  if (Array.isArray(v)) return v.every(isScalar) ? v.map(text).join(", ") : `[${v.map(inline).join("; ")}]`;
  return `{${pairs(Object.entries(v as Rec))}}`;
}

/** "key: value" pairs joined by " · ", ids last. */
function pairs(entries: [string, unknown][]) {
  const sorted = [...entries.filter(([k]) => !isId(k)), ...entries.filter(([k]) => isId(k))];
  return sorted.map(([k, v]) => `${k}: ${inline(v)}`).join(" · ");
}

/** Fits on the entry's line: a scalar, a list of scalars or a flat object. */
const simple = (v: unknown) =>
  isScalar(v) || (Array.isArray(v) && v.every(isScalar)) || (isObj(v) && Object.values(v).every(isScalar));

/** A list entry: its simple fields on one line, the rest as nested lists. */
function entry(v: unknown, indent: string): string[] {
  if (!isObj(v)) return [`${indent}- ${inline(v)}`];
  const all = Object.entries(v);
  const flat = all.filter(([, x]) => simple(x));
  const lines = [`${indent}-${flat.length ? ` ${pairs(flat)}` : ""}`];
  for (const [k, x] of all.filter(([, y]) => !simple(y))) {
    lines.push(`${indent}  - ${k}:`);
    lines.push(...(Array.isArray(x) ? x : [x]).flatMap((y) => entry(y, `${indent}    `)));
  }
  return lines;
}

/** An object as "key: value" lines, with a heading per list or nested object. */
function section(obj: Rec, depth: number): string[] {
  const lines: string[] = [];
  const deep: [string, unknown][] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.includes("\n")) deep.push([k, v]);
    else if (simple(v)) lines.push(`${k}: ${inline(v)}`);
    else deep.push([k, v]);
  }
  for (const [k, v] of deep) {
    lines.push("", `${"#".repeat(depth)} ${k}`);
    if (typeof v === "string") lines.push(v.trim());
    else if (Array.isArray(v)) lines.push(...v.flatMap((x) => entry(x, "")));
    else if (depth < 3) lines.push(...section(v as Rec, depth + 1));
    else lines.push(...entry(v, ""));
  }
  return lines;
}

/** A tool result (after addLocalTimes) as markdown. */
export function toMarkdown(data: unknown): string {
  const zone: { name?: string } = {};
  const c = clean(data, zone);
  const head = zone.name && !(isObj(c) && c.tz === zone.name) ? [`times: ${zone.name}`] : [];
  if (c === undefined) return [...head, "(nothing)"].join("\n");
  const body = isObj(c) ? section(c, 2) : Array.isArray(c) ? c.flatMap((x) => entry(x, "")) : [inline(c)];
  return [...head, ...body].join("\n").trim();
}
