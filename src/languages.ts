// The studied languages: one entry each. Everything that only describes a language lives here
// (names, tags, MCP path, note form); src/connectors.ts adds what runs it (store, MCP server,
// tables), as a Record over the same codes. No runtime imports: scripts/make-icons.ts (Node) uses it.
// Adding a language: see "Adding a language" in plan.md.

/** A field of the web note form, besides meaning, notes, trap, tags and deck. */
interface FormField {
  /** Note column, sent as is in PATCH /api/<lang>/notes/<id> (must be one of the store's edit fields). */
  name: string;
  label: string;
  /** Text in the studied language (gets its lang tag and direction). */
  target?: boolean;
  /** "article": a select over the language's articles; "list": a JSON list edited comma-separated. */
  kind?: "article" | "list";
}

export interface LanguageMeta {
  /** Native name ("Deutsch"): home page, home-screen icon label. */
  name: string;
  /** English name ("German"). */
  label: string;
  /** The written word's face in labels ("German"); Japanese words have kanji/kana faces instead. */
  faceName: string;
  /** BCP 47 tag of text in the language ("pt-BR"). */
  htmlLang: string;
  dir: "ltr" | "rtl";
  /** Language meanings are written (and answered) in. */
  meaning: "en" | "fr";
  /** Articles a noun can take (note form select), when the article is part of the word. */
  articles?: readonly string[];
  /** Keyboard hint glyph shown on answer fields, when not the code in capitals. */
  kb?: string;
  /** Note form fields of a word note, in order (meaning is added after them). */
  form: readonly FormField[];
}

export const LANGUAGE_META = {
  ja: {
    name: "日本語",
    label: "Japanese",
    faceName: "Japanese",
    htmlLang: "ja",
    dir: "ltr",
    meaning: "en",
    kb: "あ",
    form: [
      { name: "kanji", label: "Kanji", target: true },
      { name: "kana", label: "Kana", target: true },
    ],
  },
  de: {
    name: "Deutsch",
    label: "German",
    faceName: "German",
    htmlLang: "de",
    dir: "ltr",
    meaning: "en",
    articles: ["der", "die", "das"],
    form: [
      { name: "lemma", label: "Word (without article)", target: true },
      { name: "article", label: "Article", kind: "article" },
      { name: "plural", label: "Plural (die …, or –)", target: true },
      { name: "pos", label: "Part of speech" },
      { name: "verb_forms", label: "Verb forms (er liest, hat gelesen)", target: true },
      { name: "separable", label: "Separable prefix", target: true },
    ],
  },
  en: {
    name: "English",
    label: "English",
    faceName: "English",
    htmlLang: "en",
    dir: "ltr",
    meaning: "fr",
    form: [
      { name: "word", label: "Word", target: true },
      { name: "pos", label: "Part of speech" },
      { name: "ipa", label: "IPA" },
      { name: "verb_forms", label: "Verb forms (went, gone)", target: true },
      { name: "particle", label: "Particle (phrasal verbs)", target: true },
      { name: "variants", label: "Other spellings (comma-separated)", target: true, kind: "list" },
    ],
  },
  pt: {
    name: "Português",
    label: "Portuguese (Brazil)",
    faceName: "Portuguese",
    htmlLang: "pt-BR",
    dir: "ltr",
    meaning: "fr",
    articles: ["o", "a", "os", "as"],
    form: [
      { name: "lemma", label: "Word (without article)", target: true },
      { name: "article", label: "Article", kind: "article" },
      { name: "plural", label: "Plural (os …, or –)", target: true },
      { name: "pos", label: "Part of speech" },
      { name: "verb_forms", label: "Verb forms (eu falo, ele fala)", target: true },
    ],
  },
  ar: {
    name: "العربية",
    label: "Arabic",
    faceName: "Arabic",
    htmlLang: "ar",
    dir: "rtl",
    meaning: "en",
    kb: "ع",
    form: [
      { name: "lemma", label: "Word (harakat optional)", target: true },
      { name: "pos", label: "Part of speech" },
      { name: "gender", label: "Gender (m / f)" },
      { name: "plural", label: "Plural (or –)", target: true },
      { name: "present", label: "Present (verbs)", target: true },
      { name: "root", label: "Root (ك ت ب)", target: true },
      { name: "translit", label: "Transliteration" },
    ],
  },
} as const satisfies Record<string, LanguageMeta>;

export type LangCode = keyof typeof LANGUAGE_META;
/** Every studied language, in display order. */
export const LANGUAGE_CODES = Object.keys(LANGUAGE_META) as LangCode[];
export const isLangCode = (s: string | null | undefined): s is LangCode =>
  s != null && Object.prototype.hasOwnProperty.call(LANGUAGE_META, s);

/** The language's MCP connector path. */
export const mcpPath = (code: LangCode) => `/mcp/${code}`;
/** Home-screen icon / web app name ("flash Deutsch"). */
export const appLabel = (code: LangCode) => `flash ${LANGUAGE_META[code].name}`;
