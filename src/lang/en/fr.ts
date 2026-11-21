// The French gloss side: splitting alternatives and normalising what a learner types.

/** Parts of a multi-answer meaning, split on , ; / (each also without parentheticals). */
export function meaningPartsFr(m: string): string[] {
  const out: string[] = [];
  const add = (v: string) => {
    const t = v.replace(/\s+/g, " ").trim();
    if (t && !out.includes(t)) out.push(t);
  };
  const strip = (v: string) =>
    v
      .replace(/\([^)]*\)|（[^）]*）/g, " ")
      .replace(/\s+([,;])/g, "$1")
      .replace(/\s{2,}/g, " ")
      .trim();
  const parts = m.split(/[,;/、；]/);
  if (parts.length > 1) parts.forEach(add);
  add(strip(m));
  if (parts.length > 1) parts.forEach((p) => add(strip(p)));
  return out;
}

const LEAD_RE = /^(?:de la |de l'|du |des |les |le |la |l'|un |une |se |s')\s*/;

/** Lowercase, straight apostrophes, no leading article/pronoun: "Le chat" → "chat", "s'asseoir" → "asseoir". */
export function normalizeMeaningFr(s: string): string {
  let t = s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[‘’‛ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  t = t.replace(/^[\s.,;:!?"«»…-]+|[\s.,;:!?"«»…-]+$/g, "");
  for (let i = 0; i < 3; i++) {
    const n = t.replace(LEAD_RE, "");
    if (n === t || !n) break;
    t = n;
  }
  return t;
}

/** normalizeMeaningFr without accents: "Écrire" → "ecrire", "cœur" → "coeur". */
export function foldFr(s: string): string {
  return normalizeMeaningFr(s)
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC");
}
