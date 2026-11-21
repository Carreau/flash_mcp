// Kölner Phonetik: German phonetic code, so "Mayer"/"Meier" collide but "Tisch"/"Fisch" don't.

const VOWELS = "AEIJOUY";

export function koelnerPhonetik(input: string): string {
  const s = input
    .toUpperCase()
    .replace(/Ä/g, "A")
    .replace(/Ö/g, "O")
    .replace(/Ü/g, "U")
    .replace(/[ßẞ]/g, "S")
    .normalize("NFD")
    .replace(/[^A-Z]/g, "");
  let joined = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const prev = s[i - 1] ?? "";
    const next = s[i + 1] ?? "";
    const nextIn = (set: string) => next !== "" && set.includes(next);
    const prevIn = (set: string) => prev !== "" && set.includes(prev);
    let code: string;
    if (VOWELS.includes(c)) code = "0";
    else if (c === "H") code = "";
    else if (c === "B") code = "1";
    else if (c === "P") code = next === "H" ? "3" : "1";
    else if (c === "D" || c === "T") code = nextIn("CSZ") ? "8" : "2";
    else if (c === "F" || c === "V" || c === "W") code = "3";
    else if (c === "G" || c === "K" || c === "Q") code = "4";
    else if (c === "C") {
      if (i === 0) code = nextIn("AHKLOQRUX") ? "4" : "8";
      else if (prevIn("SZ")) code = "8";
      else code = nextIn("AHKOQUX") ? "4" : "8";
    } else if (c === "X") code = prevIn("CKQ") ? "8" : "48";
    else if (c === "L") code = "5";
    else if (c === "M" || c === "N") code = "6";
    else if (c === "R") code = "7";
    else code = "8"; // S, Z
    joined += code;
  }
  let out = "";
  for (const ch of joined) if (ch !== out.slice(-1)) out += ch;
  // Vowel code 0 only survives at the start.
  return out.slice(0, 1) + out.slice(1).replace(/0/g, "");
}
