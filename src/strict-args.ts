import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// A field a tool doesn't have (lesson_notes for lesson_note) used to be dropped silently, and what it
// said was lost. The published schemas don't change (no reconnect): unknown fields are looked up here.

interface Def {
  type: string;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  innerType?: z.ZodType;
  options?: z.ZodType[];
}

/** Paths of the fields of `value` that `schema` doesn't have, with the fields it does have there. */
function unknownFields(schema: z.ZodType, value: unknown, path = ""): { path: string; key: string; known: string[] }[] {
  if (value == null || typeof value !== "object") return [];
  const def = schema.def as unknown as Def;
  if (def.innerType) return unknownFields(def.innerType, value, path);
  if (def.type === "array" && def.element && Array.isArray(value))
    return value.flatMap((v, i) => unknownFields(def.element!, v, `${path}[${i}]`));
  if (def.type === "union" && def.options) {
    // The alternative that fits best (an entry is a plain string or an object, for example).
    const fits = def.options.filter((o) => o.safeParse(value).success);
    const found = fits.map((o) => unknownFields(o, value, path)).sort((a, b) => a.length - b.length);
    return found[0] ?? [];
  }
  if (def.type !== "object" || !def.shape || Array.isArray(value)) return [];
  const known = Object.keys(def.shape);
  return Object.entries(value).flatMap(([key, v]) => {
    const at = path ? `${path}.${key}` : key;
    const field = Object.hasOwn(def.shape!, key) ? def.shape![key] : undefined;
    if (field) return unknownFields(field, v, at);
    return v == null ? [] : [{ path: at, key, known }];
  });
}

/** Edits between two names (Levenshtein), to suggest the field that was meant. */
function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length]!;
}

/** What to tell the caller about fields the tool doesn't have, or null. */
export function unknownFieldsError(schema: z.ZodType, value: unknown): string | null {
  const found = unknownFields(schema, value);
  if (!found.length) return null;
  const lines = found.slice(0, 20).map(({ path, key, known }) => {
    const best = [...known].sort((a, b) => distance(key, a) - distance(key, b))[0];
    const near = best && distance(key, best) <= Math.max(2, key.length / 3);
    return `${path}: ${near ? `did you mean ${best}?` : `fields here: ${known.join(", ")}`}`;
  });
  return `Unknown fields (nothing was written):\n${lines.join("\n")}`;
}

/** Make every tool of a server refuse unknown fields. */
export function refuseUnknownFields(server: McpServer) {
  const tools = (server as unknown as { _registeredTools: Record<string, { inputSchema?: unknown }> })._registeredTools;
  for (const tool of Object.values(tools)) {
    const schema = tool.inputSchema;
    if (!(schema instanceof z.ZodType)) continue;
    const standard = schema["~standard"];
    Object.defineProperty(schema, "~standard", {
      configurable: true,
      value: {
        ...standard,
        validate: (value: unknown) => {
          const message = unknownFieldsError(schema, value);
          return message ? { issues: [{ message }] } : standard.validate(value);
        },
      },
    });
  }
}
