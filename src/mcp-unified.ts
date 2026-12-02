// One connector for every language (/mcp): each tool takes `language` and dispatches to that
// language's own tool (the per-language servers of /mcp/<code> are built and reused as they are).
// The tool list shows merged input schemas (the union of the languages' fields, a field only some
// languages have is marked "[ja]" / "[de, en]"); each call is then validated with the language's
// own schema, so errors are as precise as on /mcp/<code>.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONNECTORS } from "./connectors";
import { LANGUAGE_CODES, LANGUAGE_META, type LangCode } from "./languages";
import { SERVER_DATE, hashToolDefs, listToolDefs, type ToolDef } from "./mcp";

type Json = Record<string, unknown>;

interface Registered {
  description?: string;
  inputSchema?: z.ZodType;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  handler: (args: unknown, ctx: unknown) => unknown;
  enabled: boolean;
}

const registry = (server: McpServer) =>
  (server as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const tag = (langs: readonly string[]) => `[${langs.join(", ")}] `;

/** Merge one schema node as each language has it (langs in the same order as schemas). */
function mergeSchema(langs: readonly string[], schemas: readonly Json[], all: readonly string[]): Json {
  const first = schemas[0]!;
  if (schemas.every((s) => same(s, first))) return first;
  if (schemas.every((s) => s.type === "object" && s.properties)) {
    const keys = [...new Set(schemas.flatMap((s) => Object.keys(s.properties as Json)))];
    const properties: Json = {};
    for (const k of keys) {
      const has = schemas.map((s, i) => [langs[i]!, (s.properties as Json)[k] as Json | undefined] as const);
      const withK = has.filter(([, v]) => v);
      let merged = mergeSchema(
        withK.map(([l]) => l),
        withK.map(([, v]) => v!),
        all,
      );
      // Only some languages have this field: say which.
      if (withK.length < schemas.length) {
        const ls = withK.map(([l]) => l);
        merged = {
          ...merged,
          description: tag(ls) + (typeof merged.description === "string" ? merged.description : ""),
        };
      }
      properties[k] = merged;
    }
    const required = keys.filter((k) => schemas.every((s) => ((s.required as string[] | undefined) ?? []).includes(k)));
    return { ...first, properties, ...(required.length ? { required } : { required: undefined }) };
  }
  if (schemas.every((s) => s.type === "array" && s.items)) {
    return {
      ...first,
      items: mergeSchema(
        langs,
        schemas.map((s) => s.items as Json),
        all,
      ),
    };
  }
  if (schemas.every((s) => Array.isArray(s.enum))) {
    return { ...first, enum: [...new Set(schemas.flatMap((s) => s.enum as unknown[]))] };
  }
  if (
    schemas.every((s) => Array.isArray(s.anyOf) && (s.anyOf as unknown[]).length === (first.anyOf as unknown[]).length)
  ) {
    return {
      ...first,
      anyOf: (first.anyOf as Json[]).map((_, i) =>
        mergeSchema(
          langs,
          schemas.map((s) => (s.anyOf as Json[])[i]!),
          all,
        ),
      ),
    };
  }
  // Same structure, different wording (descriptions, limits): the first language's.
  return first;
}

/** Tool descriptions: one text when every language agrees, else one paragraph per group of languages. */
function mergeDescription(langs: readonly string[], texts: readonly (string | undefined)[]) {
  const groups = new Map<string, string[]>();
  texts.forEach((t, i) => groups.set(t ?? "", [...(groups.get(t ?? "") ?? []), langs[i]!]));
  if (groups.size === 1) return texts[0] ?? "";
  return [...groups].map(([t, ls]) => tag(ls) + t).join("\n");
}

/** The merged tool list of these languages (JSON schemas with `language`), cached per language set. */
const mergedCache = new Map<string, { defs: ToolDef[]; hash: Promise<string> }>();
function mergedTools(langs: readonly LangCode[], servers: Readonly<Record<string, McpServer>>) {
  const key = langs.join(",");
  const hit = mergedCache.get(key);
  if (hit) return hit;
  const perLang = langs.map((l) => new Map(listToolDefs(servers[l]!).map((t) => [t.name, t])));
  const names = [...new Set(perLang.flatMap((m) => [...m.keys()]))];
  const language = {
    type: "string",
    enum: [...langs],
    description: `The language studied: ${langs.map((l) => `${l} = ${LANGUAGE_META[l].name}`).join(", ")}`,
  };
  const defs = names.map((name): ToolDef => {
    const has = perLang.map((m, i) => [langs[i]!, m.get(name)] as const).filter(([, t]) => t);
    const ls = has.map(([l]) => l);
    const schema = mergeSchema(
      ls,
      has.map(([, t]) => t!.inputSchema as Json),
      langs,
    );
    return {
      name,
      description:
        (ls.length < langs.length ? tag(ls) : "") +
        mergeDescription(
          ls,
          has.map(([, t]) => t!.description),
        ),
      inputSchema: {
        ...schema,
        properties: { language: { ...language, enum: ls }, ...(schema.properties as Json) },
        required: ["language", ...((schema.required as string[] | undefined) ?? [])],
      },
      annotations: has[0]![1]!.annotations,
    };
  });
  const entry = { defs, hash: hashToolDefs(defs) };
  mergedCache.set(key, entry);
  return entry;
}

/** A JSON schema as a Standard Schema that accepts anything (the language's zod schema validates in the handler). */
const passThrough = (schema: Json) => ({
  "~standard": {
    version: 1 as const,
    vendor: "flash-mcp",
    jsonSchema: { input: () => schema, output: () => schema },
    validate: (value: unknown) => ({ value }),
  },
});

const errorResult = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** The languages a server is built for: those the user has data in, else all of them. */
async function userLanguages(db: D1Database, userId: string): Promise<LangCode[]> {
  const parts = LANGUAGE_CODES.map(
    (l) => `SELECT '${l}' AS l WHERE EXISTS (SELECT 1 FROM ${CONNECTORS[l].schema.tables.decks} WHERE user_id = ?1)`,
  );
  const { results } = await db.prepare(parts.join(" UNION ALL ")).bind(userId).all<{ l: LangCode }>();
  const mine = new Set(results.map((r) => r.l));
  return mine.size ? LANGUAGE_CODES.filter((l) => mine.has(l)) : [...LANGUAGE_CODES];
}

/**
 * Always loaded by the client (unlike tool schemas, which load on use), so kept short: each
 * language's own rules come back with its session_start (`language_rules`).
 */
function unifiedInstructions(langs: readonly LangCode[]) {
  return (
    `Flashcards with spaced repetition (FSRS) for ${langs.map((l) => `${LANGUAGE_META[l].name} (${l})`).join(", ")}. ` +
    "You are the learner's teacher for one language: pass it as `language` on every call (the same one for the whole conversation). " +
    "Start each lesson with session_start: its language_rules are the teaching and grading rules for that language; follow them. " +
    "End with one session_end. A field marked [ja] or [de, en] exists only in those languages. " +
    "If server_version / tools_hash from session_start changes during the conversation, or a tool is missing, ask the user to reconnect the connector."
  );
}

/** The one-connector server for a user: their languages' servers, merged. */
export async function buildUnifiedServer(db: D1Database, userId: string, langs?: readonly LangCode[]) {
  const use = langs ?? (await userLanguages(db, userId));
  const servers: Record<string, McpServer> = {};
  for (const l of use) {
    const c = CONNECTORS[l] as { makeStore(db: D1Database, u: string): unknown; buildServer(s: unknown): McpServer };
    servers[l] = c.buildServer(c.makeStore(db, userId));
  }
  const { defs, hash } = mergedTools(use, servers);
  const toolsHash = await hash;
  const version = `${SERVER_DATE}+${toolsHash}`;
  const rules = (l: string) => (servers[l]!.server as unknown as { _instructions?: string })._instructions ?? "";
  const instructions = unifiedInstructions(use);
  const server = new McpServer({ name: "flash-mcp", version }, { instructions });
  for (const def of defs) {
    server.registerTool(
      def.name,
      {
        description: def.description,
        inputSchema: passThrough(def.inputSchema as Json),
        annotations: def.annotations as never,
      },
      async (raw: unknown, ctx: unknown) => {
        const { language, ...rest } = raw as Json;
        const tool =
          typeof language === "string"
            ? registry(servers[language] ?? new McpServer({ name: "x", version: "0" }))[def.name]
            : undefined;
        if (!tool?.enabled)
          return errorResult(
            `${def.name}: give language, one of ${Object.keys(servers).join(", ")}` +
              (typeof language === "string" && servers[language] ? ` (${def.name} doesn't exist for ${language})` : ""),
          );
        const parsed = tool.inputSchema ? tool.inputSchema.safeParse(rest) : { success: true as const, data: rest };
        if (!parsed.success)
          return errorResult(`Invalid arguments for ${String(language)}: ${z.prettifyError(parsed.error)}`);
        const res = (await tool.handler(parsed.data, ctx)) as { content?: { type: string; text?: string }[] };
        // session_start reports this connector's version (not the language server's) and the
        // language's rules (its /mcp/<code> instructions).
        if (def.name === "session_start" && res.content?.[0]?.text) {
          try {
            const body = JSON.parse(res.content[0].text) as Json;
            if ("tools_hash" in body) {
              res.content[0].text = JSON.stringify(
                { ...body, server_version: version, tools_hash: toolsHash, language_rules: rules(String(language)) },
                null,
                1,
              );
            }
          } catch {
            // Not JSON (an error message): as it is.
          }
        }
        return res as never;
      },
    );
  }
  return server;
}
