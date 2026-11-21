// Folding English text for comparison: case, spacing and curly quotes don't matter.

export function foldEn(s: string, opts?: { verb?: boolean }): string {
  let t = s
    .normalize("NFC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .replace(/[‘’‛ʼ]/g, "'")
    .replace(/[“”„]/g, '"');
  if (opts?.verb) t = t.replace(/^to\s+(?=\S)/, "");
  return t;
}

/** Keeps "record" (noun) and "record" (verb) apart when pos is given. */
export function formKeyEn(word: string, pos?: string | null): string {
  return `${foldEn(word)}|${pos ?? ""}`;
}

/** foldEn without a leading "to ": "To give up" → "give up". */
export function matchKeyEn(word: string): string {
  return foldEn(word, { verb: true });
}
