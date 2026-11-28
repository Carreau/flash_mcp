// Furigana markup in text fields: {今日|きょう} (base + reading), {行|い|行く} (base + reading +
// the word note it belongs to, in dictionary form) or {漢字} (reading looked up at write time
// from the word note whose kanji face is exactly that text). The full-width bar ｜ works too.
//
// Display rule: a span's reading is shown unless the learner can already read it, i.e. its word
// note (the linked one, else the one whose kanji is the base) has a kanji>kana card in review
// with stability >= the user's threshold.

const SPAN = /\{([^{}|｜\n]+?)(?:[|｜]([^{}|｜\n]*))?(?:[|｜]([^{}|｜\n]*))?\}/g;
const KANJI = /[㐀-鿿豈-﫿々〆]/;
const KANA = /^[ぁ-ゖァ-ヺー・ー\s]+$/;

export interface Span {
  base: string;
  reading: string | null;
  /** Kanji face of the word note this span belongs to ({行|い|行く} → 行く). */
  word?: string;
}
export type Segment = { text: string } | Span;

/** Katakana → hiragana (ー and other marks are kept). */
export function toHiragana(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** Kana compared script-insensitively: NFKC, hiragana, no spaces. */
export const kanaKey = (s: string | null | undefined) => toHiragana((s ?? "").normalize("NFKC")).replace(/\s+/g, "");

/** Okurigana: kana only. */
export const isKana = (s: string) => KANA.test(s);

/**
 * Split a marked-up string into plain text and spans. `{x}` without a reading only counts as a
 * span when x contains a kanji, so literal braces in grammar notes (e.g. "{noun}") stay text.
 */
export function parseMarkup(s: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of s.matchAll(SPAN)) {
    const base = m[1]!;
    const reading = m[2] === undefined ? null : m[2].trim() || null;
    const word = m[3]?.trim();
    if (m[2] === undefined && !KANJI.test(base)) continue;
    if (m.index > last) out.push({ text: s.slice(last, m.index) });
    out.push(word ? { base, reading, word } : { base, reading });
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push({ text: s.slice(last) });
  return out;
}

export function hasMarkup(s: string | null | undefined): boolean {
  return !!s && parseMarkup(s).some((x) => "base" in x);
}

/** Kanji runs outside any {…} span: typed answers can only match them in kanji. */
export function unmarkedKanji(s: string): string[] {
  const out: string[] = [];
  for (const x of parseMarkup(s)) if (!("base" in x)) out.push(...(x.text.match(/[㐀-鿿豈-﫿々〆]+/g) ?? []));
  return [...new Set(out)];
}

/** Text with the markup removed: {今日|きょう}は → 今日は. */
export function plainText(s: string): string {
  return parseMarkup(s)
    .map((x) => ("base" in x ? x.base : x.text))
    .join("");
}

/** Text with every span replaced by its reading (きょうは), or null if a span has no reading. */
export function readingText(s: string): string | null {
  let out = "";
  for (const x of parseMarkup(s)) {
    if (!("base" in x)) out += x.text;
    else if (x.reading) out += x.reading;
    else return null;
  }
  return out;
}

/** Bases of spans that have no reading yet ({漢字}). */
export function bareBases(s: string): string[] {
  return parseMarkup(s).flatMap((x) => ("base" in x && !x.reading ? [x.base] : []));
}

/** A span written back as markup (ASCII bars). */
export function spanMarkup(x: Span): string {
  if (x.word) return `{${x.base}|${x.reading ?? ""}|${x.word}}`;
  return x.reading ? `{${x.base}|${x.reading}}` : `{${x.base}}`;
}

/** Rewrite every span with `f`; plain text is kept as written. */
export function mapSpans(s: string, f: (x: Span) => Span): string {
  return parseMarkup(s)
    .map((x) => ("base" in x ? spanMarkup(f(x)) : x.text))
    .join("");
}

/** Full-width bars inside spans → |: {行｜い｜行く} → {行|い|行く}. */
export function normalizeBars(s: string): string {
  return s.includes("｜") ? s.replace(/\{[^{}\n]*\}/g, (m) => m.replace(/｜/g, "|")) : s;
}

/** Rewrite bare spans whose base has a reading in `readings`; others (and word links) are kept. */
export function fillReadings(s: string, readings: ReadonlyMap<string, string>): string {
  return mapSpans(s, (x) => ({ ...x, reading: x.reading ?? readings.get(x.base) ?? null }));
}

/** A reading should be kana; returns the spans whose reading isn't. */
export function badReadings(s: string): { base: string; reading: string }[] {
  return parseMarkup(s).flatMap((x) =>
    "base" in x && x.reading && !KANA.test(x.reading) ? [{ base: x.base, reading: x.reading }] : [],
  );
}

export interface RubySpan {
  text: string;
  reading: string | null;
  /** Show the reading (the learner can't read this yet, or there is no word note for it). */
  show: boolean;
}

/** Spans for <ruby> rendering. `known(base, span)`: the learner reads this span reliably. */
export function rubySpans(s: string, known: (base: string, span: Span) => boolean): RubySpan[] {
  return parseMarkup(s).map((x) =>
    "base" in x
      ? { text: x.base, reading: x.reading, show: !!x.reading && !known(x.base, x) }
      : { text: x.text, reading: null, show: false },
  );
}

/** Every reading in brackets (model answers): {今日|きょう}は{雨|あめ} → 今日(きょう)は雨(あめ). */
export function fullDisplay(s: string): string {
  return displayText(rubySpans(s, () => false));
}

/** Plain text with the readings to show in brackets: 今日(きょう)は 雨です. */
export function displayText(spans: readonly RubySpan[]): string {
  return spans.map((x) => (x.show && x.reading ? `${x.text}(${x.reading})` : x.text)).join("");
}
