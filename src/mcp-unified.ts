// One connector for every language (/mcp): each tool takes `language` and dispatches to that
// language's own tool (the per-language servers of /mcp/<code> are built and reused as they are).
// The tool list shows merged input schemas (the union of the languages' fields, a field only some
// languages have is marked "[ja]" / "[de, en]"); each call is then validated with the language's
// own schema, so errors are as precise as on /mcp/<code>.
import { toMarkdown } from "./format-md";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { CONNECTORS } from "./connectors";
import { LANGUAGE_CODES, LANGUAGE_META, type LangCode } from "./languages";
import { unknownFieldsError } from "./strict-args";
import { expandSessionEnd, sessionEndTool, wordErrorText, wordIndexes } from "./session-end";
import { serverVersion, shortHash, hashToolDefs, listToolDefs, type ToolDef } from "./mcp";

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

const MEANING_NAME = { en: "English", fr: "French" } as const;

/** A language's description with its own names made generic, to compare across languages. */
function generic(text: string, lang: LangCode) {
  const m = LANGUAGE_META[lang];
  return text
    .replaceAll(
      `${m.label} front → ${MEANING_NAME[m.meaning]} back`,
      "front in the language → back in the meaning language",
    )
    .replaceAll(m.label, "the language")
    .replaceAll(MEANING_NAME[m.meaning], "the meaning language");
}

/**
 * Tool descriptions: the most common generic text (ties: the shortest) is the merged tool's
 * description; a language whose own description says something else gets it in its tool notes
 * (returned with its session_start's language_rules), so the schema carries no language's details.
 */
function mergeDescription(langs: readonly LangCode[], texts: readonly (string | undefined)[]) {
  const gen = texts.map((t, i) => generic(t ?? "", langs[i]!));
  const counts = new Map<string, number>();
  for (const g of gen) counts.set(g, (counts.get(g) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]![0];
  const notes = new Map<LangCode, string>();
  gen.forEach((g, i) => {
    if (g !== best) notes.set(langs[i]!, texts[i] ?? "");
  });
  return { description: best, notes };
}

/** Tools whose work others do (update_notes, session_start, schedules given when adding words). */
const DROPPED = new Set(["update_note", "set_schedule", "stats", "stale_words"]);

/** The merged tool list of these languages (JSON schemas with `language`), cached per language set. */
const mergedCache = new Map<
  string,
  { defs: ToolDef[]; hash: Promise<string>; toolNotes: Map<LangCode, Map<string, string>> }
>();
function mergedTools(langs: readonly LangCode[], servers: Readonly<Record<string, McpServer>>) {
  const key = langs.join(",");
  const hit = mergedCache.get(key);
  if (hit) return hit;
  const perLang = langs.map((l) => new Map(listToolDefs(servers[l]!).map((t) => [t.name, t])));
  const names = [...new Set(perLang.flatMap((m) => [...m.keys()]))].filter((n) => !DROPPED.has(n));
  const language = {
    type: "string",
    enum: [...langs],
    description: `The language studied: ${langs.map((l) => `${l} = ${LANGUAGE_META[l].label}`).join(", ")}`,
  };
  const toolNotes = new Map<LangCode, Map<string, string>>();
  const defs = names.map((name): ToolDef => {
    const has = perLang.map((m, i) => [langs[i]!, m.get(name)] as const).filter(([, t]) => t);
    const ls = has.map(([l]) => l);
    const schema = mergeSchema(
      ls,
      has.map(([, t]) => t!.inputSchema as Json),
      langs,
    );
    const { description, notes } = mergeDescription(
      ls,
      has.map(([, t]) => t!.description),
    );
    if (name === "session_end") {
      const properties = { language: { ...language, enum: ls }, ...(sessionEndTool.inputSchema.properties as Json) };
      return {
        name,
        description: sessionEndTool.description,
        inputSchema: { ...sessionEndTool.inputSchema, properties, required: ["language", "session_id"] },
        annotations: has[0]![1]!.annotations,
      };
    }
    for (const [l, text] of notes) toolNotes.set(l, (toolNotes.get(l) ?? new Map<string, string>()).set(name, text));
    // list_decks without language: every language with its decks (see the handler).
    const all = name === "list_decks";
    return {
      name,
      description:
        (ls.length < langs.length ? tag(ls) : "") +
        description +
        (all
          ? " Without language: every supported language with its decks (none yet: not started; create_deck in that language starts it)."
          : ""),
      inputSchema: {
        ...schema,
        properties: { language: { ...language, enum: ls }, ...(schema.properties as Json) },
        required: [...(all ? [] : ["language"]), ...((schema.required as string[] | undefined) ?? [])],
      },
      annotations: has[0]![1]!.annotations,
    };
  });
  defs.push({
    name: "tool_notes",
    description:
      "A language's own notes on tools (its grading and writing details beyond the shared descriptions). session_start lists the tools that have notes for its language; read the ones you use.",
    inputSchema: {
      type: "object",
      properties: {
        language,
        tools: { type: "array", items: { type: "string" }, maxItems: 30, description: "Tool names; default all" },
      },
      required: ["language"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  });
  const entry = { defs, hash: hashToolDefs(defs), toolNotes };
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
/**
 * Always loaded by the client (unlike tool schemas, which load on use), so kept short: each
 * language's own rules come back with its session_start (`language_rules`).
 */
function unifiedInstructions(langs: readonly LangCode[]) {
  return (
    `Flashcards with spaced repetition (FSRS) for ${langs.map((l) => `${LANGUAGE_META[l].label} (${l})`).join(", ")}. ` +
    "list_decks without language shows which of them the learner studies; to start a new one, create_deck in that language. " +
    "You are the learner's teacher for one language: pass it as `language` on every call (the same one for the whole conversation). " +
    "Start each lesson with session_start: its language_rules are the teaching and grading rules for that language; follow them. Its tool_notes_for lists tools with notes for that language: read those you use with tool_notes. " +
    `To have the learner go through given cards in the app (a test, homework), send a link: ${new URL(env.MCP_RESOURCE).origin}/app#/<language>/review?cards=<card_id or note_id>,… or ?deck=<name>. It asks them due or not; add &save=1 to save the ratings. ` +
    "End with one session_end. A field marked [ja] or [de, en] exists only in those languages. " +
    "If tools_hash from session_start changes during the conversation, or a tool is missing, ask the user to reconnect the connector."
  );
}

/** The one-connector server for a user: their languages' servers, merged. */
export async function buildUnifiedServer(db: D1Database, userId: string, langs?: readonly LangCode[]) {
  // Every supported language, studied or not, so a teacher can start one (create_deck) and the
  // tool list (tools_hash) is the same for every user.
  const use = langs ?? LANGUAGE_CODES;
  const servers: Record<string, McpServer> = {};
  for (const l of use) {
    const c = CONNECTORS[l] as { makeStore(db: D1Database, u: string): unknown; buildServer(s: unknown): McpServer };
    servers[l] = c.buildServer(c.makeStore(db, userId));
  }
  const { defs, hash, toolNotes } = mergedTools(use, servers);
  const toolsHash = await hash;
  const version = serverVersion(toolsHash);
  /** The language's /mcp/<code> instructions. */
  const rules = (l: LangCode) => (servers[l]!.server as unknown as { _instructions?: string })._instructions ?? "";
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
        const { language, ...given } = raw as Json;
        let rest = given;
        if (def.name === "tool_notes") {
          if (typeof language !== "string" || !servers[language])
            return errorResult(`tool_notes: give language, one of ${Object.keys(servers).join(", ")}`);
          const mine = toolNotes.get(language as LangCode) ?? new Map<string, string>();
          const want = Array.isArray(rest.tools) ? (rest.tools as string[]) : [...mine.keys()];
          const notes = Object.fromEntries(
            want.map((t) => [t, mine.get(t) ?? "(no notes: the shared description says it all)"]),
          );
          return { content: [{ type: "text" as const, text: JSON.stringify(notes, null, 1) }] };
        }
        if (def.name === "list_decks" && language === undefined) {
          const languages = [];
          for (const [l, srv] of Object.entries(servers)) {
            const res = (await registry(srv).list_decks!.handler({}, ctx)) as { content: { text: string }[] };
            languages.push({
              language: l,
              name: LANGUAGE_META[l as LangCode].label,
              decks: JSON.parse(res.content[0]!.text) as unknown,
            });
          }
          return { content: [{ type: "text" as const, text: JSON.stringify({ languages }, null, 1) }] };
        }
        const tool =
          typeof language === "string"
            ? registry(servers[language] ?? new McpServer({ name: "x", version: "0" }))[def.name]
            : undefined;
        if (!tool?.enabled)
          return errorResult(
            `${def.name}: give language, one of ${Object.keys(servers).join(", ")}` +
              (typeof language === "string" && servers[language] ? ` (${def.name} doesn't exist for ${language})` : ""),
          );
        const end = def.name === "session_end" ? expandSessionEnd(language as LangCode, rest) : null;
        if (end && "error" in end) return errorResult(end.error);
        if (end) rest = end.args;
        const unknown = tool.inputSchema && unknownFieldsError(tool.inputSchema, rest);
        const named = (text: string) => (end?.origin ? wordErrorText(text, end.origin) : text);
        if (unknown) return errorResult(named(unknown));
        const parsed = tool.inputSchema ? tool.inputSchema.safeParse(rest) : { success: true as const, data: rest };
        if (!parsed.success)
          return errorResult(named(`Invalid arguments for ${String(language)}: ${z.prettifyError(parsed.error)}`));
        // session_start is patched below as JSON, then rendered as markdown if asked.
        const md = def.name === "session_start" && (parsed.data as Json).format === "md";
        const args = md ? { ...(parsed.data as Json), format: "json" } : parsed.data;
        const res = (await tool.handler(args, ctx)) as { content?: { type: string; text?: string }[] };
        if (end?.origin && res.content?.[0]?.text && (res as Json).isError)
          res.content[0].text = named(res.content[0].text);
        else if (end?.origin && res.content?.[0]?.text)
          res.content[0].text = JSON.stringify(
            wordIndexes(JSON.parse(res.content[0].text) as Json, end.origin),
            null,
            1,
          );
        // session_start reports this connector's version (not the language server's) and the
        // language's rules (its /mcp/<code> instructions).
        if (def.name === "session_start" && res.content?.[0]?.text) {
          try {
            const body = JSON.parse(res.content[0].text) as Json;
            if ("tools_hash" in body) {
              const rulesHash = await shortHash(rules(language as LangCode));
              const patched = {
                ...body,
                server_version: version,
                tools_hash: toolsHash,
                all_languages_connector: undefined, // this is the one
                language_rules_hash: rulesHash,
                language_rules: rest.known_rules === rulesHash ? undefined : rules(language as LangCode),
                tool_notes_for: [...(toolNotes.get(language as LangCode)?.keys() ?? [])],
              };
              res.content[0].text = md ? toMarkdown(patched) : JSON.stringify(patched, null, 1);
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
