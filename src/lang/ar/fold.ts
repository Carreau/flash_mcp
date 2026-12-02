// Folding Modern Standard Arabic text for comparison.
// - normalizeAr: presentation forms, Persian/Urdu letter shapes (ی ک ە ہ), Arabic-Indic digits,
//   Arabic punctuation, tatweel and invisible direction marks; harakat kept.
// - matchKeyAr (lookup, identity, grading): also without harakat, alef variants (أ إ آ ٱ → ا) and
//   hamza seats (ؤ → و, ئ → ي) folded, ة → ه, ى → ي. A missing hamza or dots on a final ya are
//   spelling slips, not other words.
// - Harakat are optional: a word written without them is the same word; when both sides carry
//   them they must not contradict (عِلْم ≠ عَلَم). Case endings (marks on the last letter) and
//   sukun are ignored.

/** Harakat and Quranic marks, but not madda / hamza above / below (U+0653–0655: part of أ إ آ ؤ ئ). */
const HARAKAT = /[\u0610-\u061A\u064B-\u0652\u0656-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/g;
/** Every combining mark of the Arabic block, hamza / madda included (applied after NFD). */
const ALL_MARKS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/;
const SUKUN = "\u0652";
const INVISIBLE = /[\u0640\u200B-\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const LETTERS: Record<string, string> = {
  ی: "ي", // ی Persian yeh → ي
  ے: "ي", // ے Urdu yeh barree → ي
  ک: "ك", // ک keheh → ك
  ڪ: "ك", // ڪ swash kaf → ك
  ە: "ه", // ە ae → ه
  ہ: "ه", // ہ heh goal → ه
  ھ: "ه", // ھ heh doachashmee → ه
  ۀ: "ه", // ۀ heh with yeh above → ه
  "،": ",", // ،
  "؛": ";", // ؛
  "؟": "?", // ؟
};
const ARABIC = /[ء-يٱ-ۓ]/;

/** Does the text contain Arabic letters? */
export const hasArabic = (s: string) => ARABIC.test(s);

/** NFKC, Persian/Urdu letter shapes, Western digits, no tatweel or direction marks, single spaces. Harakat kept. */
function normalizeAr(s: string): string {
  return s
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(/[یےکڪەہھۀ،؛؟]/g, (c) => LETTERS[c]!)
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFC");
}

/** Without harakat (hamza seats kept): "كِتَابٌ" → "كتاب". */
export function stripHarakat(s: string): string {
  return normalizeAr(s).replace(HARAKAT, "").normalize("NFC");
}

/** One letter after the lenient folds (alef variants, ة, ى); marks are handled by the caller. */
const foldLetter = (c: string) => (c === "ٱ" ? "ا" : c === "ة" ? "ه" : c === "ى" ? "ي" : c);

/** Lookup / identity key: no harakat, hamza seats and alef variants folded, ة → ه, ى → ي. */
export function matchKeyAr(s: string): string {
  let out = "";
  for (const c of normalizeAr(s).normalize("NFD")) if (!ALL_MARKS.test(c)) out += foldLetter(c);
  return out.normalize("NFC");
}

/** Letters (as in matchKeyAr) each with its sorted harakat (sukun dropped). */
function skeleton(s: string): { letters: string[]; marks: string[] } {
  const letters: string[] = [];
  const marks: string[] = [];
  for (const c of normalizeAr(s).normalize("NFD")) {
    if (ALL_MARKS.test(c)) {
      // madda / hamza belong to the letter (folded away like in matchKeyAr)
      if (c >= "\u0653" && c <= "\u0655") continue;
      if (c !== SUKUN && marks.length) marks[marks.length - 1] += c;
    } else {
      letters.push(foldLetter(c));
      marks.push("");
    }
  }
  return { letters, marks: marks.map((m) => [...m].sort().join("")) };
}

const subset = (a: string, b: string) => [...a].every((c) => b.includes(c));

/**
 * Same word as far as harakat tell: true when either side has none, or no letter carries
 * contradicting marks (one side's marks a subset of the other's). Marks on a word's last letter
 * (case endings, tanwin) are ignored. عِلْم / عَلَم → false; كتاب / كِتَابٌ → true.
 */
export function sameShapeAr(a: string, b: string): boolean {
  const x = skeleton(a);
  const y = skeleton(b);
  if (x.letters.join("") !== y.letters.join("")) return true;
  for (let i = 0; i < x.letters.length; i++) {
    const last = i === x.letters.length - 1 || x.letters[i + 1] === " ";
    if (last) continue;
    const m = x.marks[i]!;
    const n = y.marks[i]!;
    if (m && n && !subset(m, n) && !subset(n, m)) return false;
  }
  return true;
}

/** Does the text carry any harakat? */
export const hasHarakat = (s: string) => stripHarakat(s) !== normalizeAr(s);

/**
 * Identity of an Arabic word: pos + the word with its harakat (letters folded as in matchKeyAr,
 * sukun dropped). Two notes with the same letters and pos differ only when their harakat do;
 * the store also matches a form without harakat to them (WordLang.identity.qualified).
 */
export function formKeyAr(lemma: string, pos?: string | null): string {
  const { letters, marks } = skeleton(lemma);
  return `${pos ?? ""}|${letters.map((l, i) => l + marks[i]).join("")}`;
}

const POS_AR: Record<string, string> = {
  n: "noun",
  noun: "noun",
  nom: "noun",
  اسم: "noun",
  v: "verb",
  verb: "verb",
  verbe: "verb",
  فعل: "verb",
  adj: "adjective",
  adjective: "adjective",
  adjectif: "adjective",
  صفة: "adjective",
  adv: "adverb",
  adverb: "adverb",
  adverbe: "adverb",
  ظرف: "adverb",
  prep: "preposition",
  preposition: "preposition",
  "حرف جر": "preposition",
  conj: "conjunction",
  conjunction: "conjunction",
  pron: "pronoun",
  pronoun: "pronoun",
  ضمير: "pronoun",
  interj: "interjection",
  interjection: "interjection",
  num: "numeral",
  numeral: "numeral",
  particle: "particle",
  part: "particle",
  حرف: "particle",
  phr: "phrase",
  phrase: "phrase",
  expr: "phrase",
  expression: "phrase",
  عبارة: "phrase",
};
/** "adj." / "Noun" / "فعل" → "adjective" / "noun" / "verb"; unknown values lowercased (dots trimmed). */
export function normPosAr(p: string | null | undefined): string | null {
  const v = (p ?? "").normalize("NFC").toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  if (!v) return null;
  return POS_AR[v] ?? v;
}

/** m / f; masc., fem., مذكر, مؤنث accepted; null when not given; undefined when not understood. */
export function normGenderAr(g: string | null | undefined): "m" | "f" | null | undefined {
  const v = stripHarakat(g ?? "").replace(/\./g, "");
  if (!v) return null;
  if (["m", "masc", "masculine", "masculin", "مذكر", "مذ"].includes(v)) return "m";
  if (["f", "fem", "feminine", "féminin", "feminin", "مؤنث", "مونث", "مؤ"].includes(v)) return "f";
  return undefined;
}

/**
 * Compact phonetic key for near misses (learners and speech-to-text mix up close sounds):
 * ص/ث → س, ض → د, ظ/ذ → ز, ط → ت, ح → ه, ق → ك, ع/ء → ا; repeats collapsed. "" for non-Arabic text.
 */
export function phoneticAr(s: string): string {
  const k = matchKeyAr(s).replace(/[^ء-ي]/g, "");
  if (!k) return "";
  const map: Record<string, string> = {
    ص: "س",
    ث: "س",
    ض: "د",
    ظ: "ز",
    ذ: "ز",
    ط: "ت",
    ح: "ه",
    ق: "ك",
    ع: "ا",
    ء: "ا",
  };
  return [...k]
    .map((c) => map[c] ?? c)
    .join("")
    .replace(/(.)\1+/g, "$1");
}

/**
 * Transliteration key: no diacritics (ā → a, ḥ → h), no ʿ ʾ ' marks or hyphens, chat-alphabet
 * digits (3 = ع, 7 = ح, 2 = ء, 5 = kh) read, a leading al- / el- dropped, e → i, o → u, repeats
 * collapsed: "kitāb", "kitaab", "Kitab" → "kitab".
 */
export function translitKey(s: string): string {
  const chat: Record<string, string> = { "2": "", "3": "", "5": "kh", "6": "t", "7": "h", "8": "gh", "9": "s" };
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()
    .replace(/^(al|el|il)[-\s]+/, "")
    .replace(/[2356789]/g, (d) => chat[d]!)
    .replace(/[^a-z]/g, "")
    .replace(/e/g, "i")
    .replace(/o/g, "u")
    .replace(/(.)\1+/g, "$1");
}
