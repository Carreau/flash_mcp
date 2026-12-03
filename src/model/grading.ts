// Checking typed answers. Lenient where Japanese input is ambiguous (katakana vs
// hiragana, full/half width, IME kanji, the wrong keyboard), strict about the
// actual reading. Keyboard slips count as correct but carry a `warning`.

import { parseMarkup, toHiragana } from "./furigana";
import { unwrapParens } from "./parens";
import { isRomaji, kanaToRomaji, romajiToHiragana } from "./romaji";

const PUNCT = /[\s、。・，．,.!?！？「」『』()（）［］[\]"'“”‘’…〜~]/g;

export function normalizeJa(s: string): string {
  return toHiragana(s.normalize("NFKC").toLowerCase()).replace(PUNCT, "");
}

const stripParens = (s: string) => s.replace(/\([^)]*\)|（[^）]*）/g, " ");

function normalizeMeaning(s: string): string {
  return stripParens(s.normalize("NFKC").toLowerCase())
    .replace(/[.!?"'“”‘’…]/g, "")
    .replace(/^\s*(to|a|an|the)\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** "dog, hound; canine" → ["dog", "hound", "canine", "dog, hound; canine"] (normalised). */
function meaningAlternatives(accept: string[]): string[] {
  const out = new Set<string>();
  for (const a of accept) {
    // Words in parentheses are optional: "wear (a hat)" also accepts "wear a hat".
    for (const v of [a, unwrapParens(a)]) {
      if (!v) continue;
      out.add(normalizeMeaning(v));
      for (const part of stripParens(v).split(/[,;/]|\bor\b/)) {
        const n = normalizeMeaning(part);
        if (n) out.add(n);
      }
    }
  }
  out.delete("");
  return [...out];
}

export function levenshtein(a: string, b: string): number {
  const A = [...a];
  const B = [...b];
  let prev = Array.from({ length: B.length + 1 }, (_, i) => i);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[B.length]!;
}

/** "nn" before a vowel: んあ on a Japanese keyboard, んな in textbook romaji (onna), so both. */
const nnSpellings = (s: string) => [...new Set([s, s.replace(/nn(?=[aiueoy])/gi, "n'n")])];

export interface Verdict {
  correct: boolean;
  /** Not right, but one small slip away (a missing っ or ゛, a typo). */
  close: boolean;
  /** Accepted, but typed in an unexpected way (romaji, IME kanji, Japanese keyboard left on). */
  warning?: string;
  /** false when the answer was accepted but the reading itself wasn't seen (IME kanji). */
  verified?: boolean;
  /**
   * A kana answer typed with kanji that matches no known spelling: without a dictionary the
   * reading can't be checked, so it's neither right nor wrong (the teacher grades it).
   */
  unverifiable?: boolean;
}

const HAS_KANJI = /[\u3400-\u9fff\uf900-\ufaff]/;
const HAS_KANA = /[\u3041-\u3096\u30a1-\u30fa]/;

const WARN = {
  romaji: "Typed in romaji: try answering in kana.",
  ime: "Japanese completion turned this into kanji: make sure you know the reading.",
  jaKeyboard: "Japanese keyboard still on? Read back as romaji.",
  sameAsPrompt:
    "Autocompleted back to the kanji shown, so the reading can't be checked: type kana (or romaji) to make sure.",
  mixed: "Mixed kanji and kana: accepted, but the reading of the kanji part can't be checked.",
  unverifiable: "Typed with kanji: the reading can't be checked; your teacher will grade it.",
  typo: (a: string) => `typo accepted: ${a}`,
};

const KANJI_CHAR = /[\u3400-\u9fff\uf900-\ufaff々]/;
// A kanji's reading never starts with these.
const NOT_INITIAL = new Set([..."ゃゅょぁぃぅぇぉっんー"]);

/**
 * Is `answer` the kanji form `kanji` (reading `reading`) with some kanji written in kana?
 * お茶わん for お茶碗 (おちゃわん). All three are normalised. Kana in the kanji form must appear
 * as written; each kanji stands for a non-empty slice of the reading, and the answer gives
 * either the kanji or exactly that slice. The kanji kept are unchecked (so verified: false).
 */
function matchesMixed(answer: string, kanji: string, reading: string): boolean {
  const segs = [...kanji];
  const memo = new Set<string>();
  const go = (i: number, a: number, r: number): boolean => {
    if (i === segs.length) return a === answer.length && r === reading.length;
    const key = `${i},${a},${r}`;
    if (memo.has(key)) return false;
    memo.add(key);
    const c = segs[i]!;
    if (!KANJI_CHAR.test(c)) {
      return answer.startsWith(c, a) && reading.startsWith(c, r) && go(i + 1, a + c.length, r + c.length);
    }
    if (NOT_INITIAL.has(reading[r] ?? "")) return false;
    for (let k = 1; r + k <= reading.length; k++) {
      // Kept as kanji (reading slice unknown), or replaced by its slice of the reading.
      if (answer.startsWith(c, a) && go(i + 1, a + c.length, r + k)) return true;
      if (answer.startsWith(reading.slice(r, r + k), a) && go(i + 1, a + k, r + k)) return true;
    }
    return false;
  };
  return go(0, 0, 0);
}

/** Long-vowel mark → the vowel it lengthens, so かーど == かあど. */
function expandChoon(s: string): string {
  const vowelOf: Record<string, string> = {};
  "あかさたなはまやらわがざだばぱぁゃ".split("").forEach((c) => (vowelOf[c] = "あ"));
  "いきしちにひみりぎじぢびぴぃ".split("").forEach((c) => (vowelOf[c] = "い"));
  "うくすつぬふむゆるぐずづぶぷぅゅ".split("").forEach((c) => (vowelOf[c] = "う"));
  "えけせてねへめれげぜでべぺぇ".split("").forEach((c) => (vowelOf[c] = "え"));
  "おこそとのほもよろをごぞどぼぽぉょ".split("").forEach((c) => (vowelOf[c] = "お"));
  let out = "";
  for (const ch of s) out += ch === "ー" ? (vowelOf[out.slice(-1)] ?? "ー") : ch;
  return out;
}

/**
 * Does a (normalised) answer spell out a marked-up text, choosing kanji or reading per span?
 * {今日|きょう}は{寿司|すし}を{食|た}べます accepts 今日は寿司を食べます, きょうはすしをたべます and
 * every mix (きょうは寿司を食べます). Text outside the spans must match as written.
 */
function matchesSpans(g: string, marked: string): boolean {
  const variants = [marked, ...marked.split(/\s+\/\s+|／/)];
  return variants.some((v) => {
    const segs = parseMarkup(stripParens(v));
    if (!segs.some((x) => "base" in x)) return false;
    let at = new Set([0]);
    for (const seg of segs) {
      const opts = "base" in seg ? [seg.base, seg.reading ?? ""] : [seg.text];
      const forms = [...new Set(opts.map(normalizeJa))].filter((o, i) => o || i === 0);
      const next = new Set<number>();
      for (const pos of at) for (const f of forms) if (g.startsWith(f, pos)) next.add(pos + f.length);
      if (!next.size) return false;
      at = next;
    }
    return at.has(g.length);
  });
}

/**
 * @param shown the prompt text. For kanji>kana, an answer equal to the shown
 *   kanji almost always means the reading was typed and the IME completed it,
 *   so it's accepted with a warning.
 * @param marked front/back only: the expected texts with their furigana markup, so a sentence
 *   typed with any mix of kanji and kana for the marked words is accepted.
 * @param acceptWithWarning kana faces: kanji spellings that are right but leave the reading
 *   unchecked (for kanji>kana, the note's kanji and alt_kanji, see Prompt.accept_with_warning).
 */
export function checkAnswer(
  face: string,
  answer: string,
  accept: string[],
  shown?: string,
  marked: readonly string[] = [],
  acceptWithWarning: readonly string[] = [],
): Verdict {
  if (face === "kana" && shown && HAS_KANJI.test(answer) && normalizeJa(answer) === normalizeJa(shown)) {
    return { correct: true, close: false, warning: WARN.sameAsPrompt, verified: false };
  }
  if (!answer.trim() || accept.length === 0) return { correct: false, close: false };

  if (face === "meaning") {
    if (HAS_KANA.test(answer) && !accept.some((a) => HAS_KANA.test(a))) {
      const romaji = kanaToRomaji(answer);
      const v = checkAnswer("meaning", romaji, accept);
      if (v.correct || v.close) return { ...v, warning: WARN.jaKeyboard };
      // The read-back is lossy (IME turned "ca" into か → "ka"), so allow one edit even on short words.
      const r = normalizeMeaning(romaji);
      if (meaningAlternatives(accept).some((a) => levenshtein(r, a) <= 1))
        return { correct: false, close: true, warning: WARN.jaKeyboard };
      return v;
    }
    const alts = meaningAlternatives(accept);
    // The learner may give several meanings; any one matching is enough.
    const given = [normalizeMeaning(answer), ...answer.split(/[,;/]/).map(normalizeMeaning)].filter(Boolean);
    if (given.some((g) => alts.includes(g))) return { correct: true, close: false };
    // Small typos on longer words: 5+ letters within one edit, 7+ within two.
    for (const a of alts) {
      const len = [...a].length;
      if (len < 5) continue;
      if (given.some((g) => levenshtein(g, a) <= (len >= 7 ? 2 : 1))) {
        return { correct: true, close: false, warning: WARN.typo(a) };
      }
    }
    const close = given.some((g) =>
      alts.some((a) => {
        const d = levenshtein(g, a);
        return (a.length >= 4 && d <= 1) || (a.length >= 8 && d <= 2);
      }),
    );
    return { correct: false, close };
  }

  // kana, kanji, front, back: compare Japanese-normalised strings.
  // Expected forms: as stored, without (explanations), and each side of " / ".
  const g = normalizeJa(answer);
  const forms = accept.flatMap((a) => [a, stripParens(a), ...stripParens(a).split(/\s+\/\s+|／/)]);
  const alts = [...new Set(forms.map(normalizeJa).filter(Boolean))];
  if (alts.includes(g)) {
    const viaIme = face === "kana" && HAS_KANJI.test(answer) && !alts.some((a) => a === g && !HAS_KANJI.test(a));
    return viaIme
      ? { correct: true, close: false, warning: WARN.ime, verified: false }
      : { correct: true, close: false };
  }
  if ((face === "back" || face === "front") && g && marked.some((m) => matchesSpans(g, m))) {
    return { correct: true, close: false };
  }
  if ((face === "kana" || face === "back" || face === "front") && isRomaji(answer)) {
    const kanaAlts = alts.filter((a) => !HAS_KANJI.test(a)).map(expandChoon);
    // ō is ambiguous (べんきょう vs とおい): try both readings, exact matches first.
    const readings = (["ou", "oo"] as const)
      .flatMap((longO) => nnSpellings(answer).map((a) => romajiToHiragana(a, longO)))
      .filter((k): k is string => k != null)
      .map((k) => expandChoon(normalizeJa(k)));
    if (readings.some((k) => kanaAlts.includes(k))) return { correct: true, close: false, warning: WARN.romaji };
    if (readings.some((k) => kanaAlts.some((a) => [...a].length >= 2 && levenshtein(k, a) === 1))) {
      return { correct: false, close: true, warning: WARN.romaji };
    }
  }
  if (face === "kana" && HAS_KANJI.test(answer)) {
    // Some kanji written in kana (お茶わん for お茶碗): each kanji form against each reading.
    const readings = alts.filter((a) => !HAS_KANJI.test(a));
    const kanjiForms = [
      ...new Set([...alts, ...acceptWithWarning.map(normalizeJa), ...(shown ? [normalizeJa(shown)] : [])]),
    ].filter((a) => HAS_KANJI.test(a));
    if (acceptWithWarning.some((a) => normalizeJa(a) === g)) {
      return { correct: true, close: false, warning: WARN.sameAsPrompt, verified: false };
    }
    if (kanjiForms.some((k) => readings.some((r) => matchesMixed(g, k, r)))) {
      return { correct: true, close: false, warning: WARN.mixed, verified: false };
    }
    // No dictionary here: the kanji may well spell the right reading (夜 for よる).
    return { correct: false, close: false, unverifiable: true, verified: false, warning: WARN.unverifiable };
  }
  const close = alts.some((a) => {
    const d = levenshtein(g, a);
    const len = [...a].length;
    return face === "front" || face === "back" ? d <= Math.max(1, Math.floor(len * 0.15)) : len >= 2 && d === 1;
  });
  return { correct: false, close };
}

/**
 * A kana-face answer giving the reading and the kanji together ("いぬ/犬", "犬／いぬ"): the two
 * parts, or null. The reading may be romaji ("inu/犬").
 */
export function splitKanaKanji(answer: string): { kana: string; kanji: string } | null {
  const parts = answer.split(/[/／]/).map((x) => x.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const withKanji = parts.filter((x) => HAS_KANJI.test(x));
  if (withKanji.length !== 1) return null;
  const kanji = withKanji[0]!;
  return { kana: parts.find((x) => x !== kanji)!, kanji };
}

/** Is `kanji` one of the note's written forms (kanji, alt_kanji), kana / width differences ignored? */
export function kanjiMatches(kanji: string, forms: readonly (string | null | undefined)[]) {
  const g = normalizeJa(kanji);
  return forms.some((f) => !!f && normalizeJa(f) === g);
}

/** Hiragana an IME makes of typed letters. */
function keysToKana(keys: string): string[] {
  const k = keys.toLowerCase();
  if (!/^[a-z']+$/.test(k)) return [];
  return nnSpellings(k)
    .flatMap((x) => romajiToHiragana(x) ?? [])
    .map(normalizeJa);
}

/**
 * The reading typed before the IME turned it into kanji, as the app captured it, or null when it
 * isn't known in full (the answer is then checked as typed).
 * @param shown the last kana shown before the conversion; live conversion may cut it short
 * @param keys the letters typed, when the browser tells ("" otherwise)
 */
export function imeReading(shown: string, keys: string, accept: readonly string[]): string | null {
  const start = normalizeJa(shown).replace(/n$/, "ん");
  const kana = start.replace(/[a-z]+$/, "");
  const expected = accept.map(normalizeJa).filter((a) => a && !HAS_KANJI.test(a));
  // The keys count only if they agree with what was shown (not a kana-layout keyboard).
  const typed = keysToKana(keys).filter((k) => kana && k.startsWith(kana));
  const reading = typed.find((k) => expected.includes(k)) ?? typed[0] ?? start;
  if (!/^[ぁ-ゖー]+$/.test(reading)) return null;
  // "きょ" then 今日 picked from the predictions: the rest of the reading was never typed.
  if (!expected.includes(reading) && expected.some((a) => a.startsWith(reading))) return null;
  return reading;
}

/** Is `answer` one of the kanji forms with some kanji left in kana (お茶わん for お茶碗)? */
export function partlyKana(answer: string, forms: readonly (string | null | undefined)[], reading: string) {
  const g = normalizeJa(answer);
  return forms.some((f) => !!f && normalizeJa(f) !== g && matchesMixed(g, normalizeJa(f), normalizeJa(reading)));
}
