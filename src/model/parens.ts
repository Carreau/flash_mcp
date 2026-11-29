// Parenthesised words in a stored meaning are optional: "wear (a hat)" accepts "wear" and "wear a hat".

const CJK = /[ぁ-ゖァ-ヺ㐀-鿿豈-﫿]/;
const PARENS = /\(([^)]*)\)|（([^）]*)）/g;

/**
 * The meaning with its parentheses removed but their words kept: "wear (a hat)" → "wear a hat".
 * "" when there are none, or when one holds Japanese (a reading or kanji note, not part of the answer).
 */
export function unwrapParens(v: string): string {
  let found = false;
  let cjk = false;
  const out = v.replace(PARENS, (_, a?: string, b?: string) => {
    const inner = a ?? b ?? "";
    found = true;
    if (CJK.test(inner)) cjk = true;
    return ` ${inner} `;
  });
  if (!found || cjk) return "";
  return out
    .replace(/\s+([,;])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}
