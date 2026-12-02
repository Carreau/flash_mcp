// What runs each studied language: its store, MCP server and tables. Keyed by src/languages.ts's
// codes; `satisfies Record<LangCode, …>` makes a missing (or unknown) language a type error.
import type { McpServer } from "@modelcontextprotocol/server";
import { JA_SCHEMA, type LanguageSchema } from "./db/schema";
import { Store } from "./db/store";
import { ARABIC, StoreAr } from "./db/store-ar";
import { GERMAN, StoreDe } from "./db/store-de";
import { ENGLISH, StoreEn } from "./db/store-en";
import { PORTUGUESE, StorePt } from "./db/store-pt";
import type { WordLang } from "./db/store-word";
import { WORD_DIRECTIONS } from "./model/directions";
import { buildServer } from "./mcp";
import { buildServerAr } from "./mcp-ar";
import { buildServerDe } from "./mcp-de";
import { buildServerEn } from "./mcp-en";
import { buildServerPt } from "./mcp-pt";
import { LANGUAGE_CODES, LANGUAGE_META, type LangCode, type LanguageMeta } from "./languages";

/** The part of a connector that doesn't depend on its store type. */
interface ConnectorInfo {
  schema: LanguageSchema;
  /** Word columns the web note form may edit (besides deck/meaning/front/back/notes/trap/tags). */
  editFields: readonly string[];
  /** Faces of a word note, the written word first. */
  faces: readonly string[];
  wordDirections: readonly string[];
  /** Note column behind a face, when it isn't the face name (de → lemma). */
  faceColumns: Record<string, string>;
}

export interface Connector<S> extends ConnectorInfo {
  makeStore(db: D1Database, userId: string): S;
  buildServer(store: S): McpServer;
}

const connector = <S>(c: Connector<S>) => c;

/** A word language's connector, mostly read from its store's WordLang config. */
const wordConnector = <S>(lang: WordLang<string>, makeStore: Connector<S>["makeStore"], build: (s: S) => McpServer) =>
  connector({
    schema: lang.schema,
    makeStore,
    buildServer: build,
    editFields: lang.wordFields.filter((f) => f !== "meaning"),
    faces: [lang.targetFace, "meaning"],
    wordDirections: lang.wordDirections,
    faceColumns: { [lang.targetFace]: lang.cols.word },
  });

export const CONNECTORS = {
  ja: connector({
    schema: JA_SCHEMA,
    makeStore: (db, u) => new Store(db, u),
    buildServer,
    editFields: ["kanji", "kana"],
    faces: ["kanji", "kana", "meaning"],
    wordDirections: WORD_DIRECTIONS,
    faceColumns: {},
  }),
  de: wordConnector(GERMAN, (db, u) => new StoreDe(db, u), buildServerDe),
  en: wordConnector(ENGLISH, (db, u) => new StoreEn(db, u), buildServerEn),
  pt: wordConnector(PORTUGUESE, (db, u) => new StorePt(db, u), buildServerPt),
  ar: wordConnector(ARABIC, (db, u) => new StoreAr(db, u), buildServerAr),
} satisfies Record<LangCode, ConnectorInfo>;

export type WordLangCode = Exclude<LangCode, "ja">;
/** The store of a language. */
export type StoreOf<L extends LangCode> = ReturnType<(typeof CONNECTORS)[L]["makeStore"]>;

/** A fresh MCP server factory for one user's request. */
export function serveMcp<S>(c: Connector<S>, db: D1Database, userId: string) {
  const store = c.makeStore(db, userId);
  return () => c.buildServer(store);
}

/**
 * Per-language config the web UI needs (injected into the app page, see src/web/routes.ts): names,
 * tags, faces and directions, note form.
 */
export function uiLanguages() {
  return Object.fromEntries(
    LANGUAGE_CODES.map((code) => {
      const m: LanguageMeta = LANGUAGE_META[code];
      const c: ConnectorInfo = CONNECTORS[code];
      return [code, { ...m, faces: c.faces, wordDirs: c.wordDirections, col: c.faceColumns }];
    }),
  );
}
