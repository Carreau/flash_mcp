// UK/US spelling pairs. Rules for the regular patterns, small explicit lists for the rest.
// Words that only look like a pattern (acre, genre, ogre, massacre, timbre, advise, size, …) are not touched.

type VariantDir = "US" | "UK";
export interface Variant {
  variant: string;
  /** Which spelling `variant` is. */
  dir: VariantDir;
}

const PAIRS: [uk: string, us: string][] = [
  ["grey", "gray"],
  ["greys", "grays"],
  ["greyer", "grayer"],
  ["greying", "graying"],
  ["aluminium", "aluminum"],
  ["tyre", "tire"],
  ["tyres", "tires"],
  ["programme", "program"],
  ["programmes", "programs"],
  ["licence", "license"],
  ["licences", "licenses"],
  ["defence", "defense"],
  ["offence", "offense"],
  ["pretence", "pretense"],
  ["jewellery", "jewelry"],
  ["ageing", "aging"],
  ["judgement", "judgment"],
  ["skilful", "skillful"],
  ["fulfil", "fulfill"],
  ["enrol", "enroll"],
  ["plough", "plow"],
  ["pyjamas", "pajamas"],
  ["sceptic", "skeptic"],
  ["kerb", "curb"],
  ["mum", "mom"],
  ["maths", "math"],
  ["cosy", "cozy"],
  ["aeroplane", "airplane"],
  ["manoeuvre", "maneuver"],
  ["speciality", "specialty"],
  ["sulphur", "sulfur"],
  ["mould", "mold"],
  ["moustache", "mustache"],
  ["smoulder", "smolder"],
  // -re / -er
  ["centre", "center"],
  ["theatre", "theater"],
  ["metre", "meter"],
  ["centimetre", "centimeter"],
  ["kilometre", "kilometer"],
  ["millimetre", "millimeter"],
  ["litre", "liter"],
  ["fibre", "fiber"],
  ["calibre", "caliber"],
  ["sombre", "somber"],
  ["spectre", "specter"],
  ["lustre", "luster"],
  ["sabre", "saber"],
  ["sceptre", "scepter"],
  ["mitre", "miter"],
  ["centred", "centered"],
  // -ogue / -og
  ["catalogue", "catalog"],
  ["dialogue", "dialog"],
  ["analogue", "analog"],
  ["catalogued", "cataloged"],
  ["cataloguing", "cataloging"],
];
for (const [uk, us] of [...PAIRS]) if (/(re|ogue)$/.test(uk)) PAIRS.push([uk + "s", us + "s"]);

// Doubled l in British -ed/-ing/-er forms.
for (const stem of [
  "travel",
  "cancel",
  "label",
  "model",
  "counsel",
  "level",
  "fuel",
  "signal",
  "marvel",
  "quarrel",
  "channel",
  "tunnel",
  "rival",
  "total",
  "equal",
  "panel",
  "pencil",
  "shovel",
  "dial",
]) {
  for (const suf of ["ed", "ing", "er", "ers"]) PAIRS.push([`${stem}l${suf}`, `${stem}${suf}`]);
}

const TO_US = new Map<string, string>();
const TO_UK = new Map<string, string>();
for (const [uk, us] of PAIRS) {
  if (!TO_US.has(uk)) TO_US.set(uk, us);
  if (!TO_UK.has(us)) TO_UK.set(us, uk);
}

const OUR_STEMS =
  "col|fav|hon|neighb|behavi|flav|lab|hum|rum|harb|savi|vap|od|rig|vig|val|parl|arm|cand|clam|endeav|ferv|splend|tum|sav|glam";
const OUR_SUF = "s|ed|ing|ful|less|able|ably|ite|ites|ist|ists|y|er|ers";
const OUR_UK = new RegExp(`^(${OUR_STEMS})our(${OUR_SUF})?$`);
const OUR_US = new RegExp(`^(${OUR_STEMS})or(${OUR_SUF})?$`);

const ISE_SUF = "e|ed|es|ing|ation|ations|er|ers";
const ISE_RE = new RegExp(`^(.{3,}?)is(${ISE_SUF})$`);
const IZE_RE = new RegExp(`^(.{2,}?)iz(${ISE_SUF})$`);
// -ise words that are not spelling variants.
const NOT_ISE = new Set(
  (
    "advertise advise apprise arise chastise circumcise comprise compromise demise despise devise disguise enfranchise enterprise " +
    "excise exercise expertise franchise improvise incise merchandise mortise premise promise raise revise supervise surmise " +
    "surprise televise treatise praise cruise bruise paradise precise concise noise tortoise turquoise chemise otherwise likewise"
  ).split(" "),
);
const NOT_IZE = new Set("size prize seize capsize resize downsize oversize undersize assize".split(" "));
const YSE_UK = /^(anal|paral|catal|dial)ys(e|ed|es|ing)$/;
const YSE_US = /^(anal|paral|catal|dial)yz(e|ed|es|ing)$/;

function tokenVariants(w: string): Variant[] {
  const out: Variant[] = [];
  const add = (variant: string, dir: VariantDir) => {
    if (variant !== w && !out.some((o) => o.variant === variant)) out.push({ variant, dir });
  };
  const us = TO_US.get(w);
  if (us) add(us, "US");
  const uk = TO_UK.get(w);
  if (uk) add(uk, "UK");
  let m: RegExpExecArray | null;
  if ((m = OUR_UK.exec(w))) add(`${m[1]}or${m[2] ?? ""}`, "US");
  if ((m = OUR_US.exec(w))) add(`${m[1]}our${m[2] ?? ""}`, "UK");
  if ((m = ISE_RE.exec(w)) && !NOT_ISE.has(`${m[1]}ise`) && !/wise$/.test(`${m[1]}ise`)) add(`${m[1]}iz${m[2]}`, "US");
  if ((m = IZE_RE.exec(w)) && !NOT_IZE.has(`${m[1]}ize`)) add(`${m[1]}is${m[2]}`, "UK");
  if ((m = YSE_UK.exec(w))) add(`${m[1]}yz${m[2]}`, "US");
  if ((m = YSE_US.exec(w))) add(`${m[1]}ys${m[2]}`, "UK");
  return out;
}

/** The other UK/US spelling(s) of a word or short phrase, with which spelling each one is. */
export function variantsDirEn(word: string): Variant[] {
  const parts = word
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .split(/([\s-]+)/);
  const lists = parts.map((p, i) => (i % 2 === 0 && p ? tokenVariants(p) : []));
  const changed = lists.filter((l) => l.length);
  if (!changed.length) return [];
  if (parts.length === 1) return lists[0]!;
  const dir = changed[0]![0]!.dir;
  const joined = parts.map((p, i) => lists[i]!.find((v) => v.dir === dir)?.variant ?? p).join("");
  return [{ variant: joined, dir }];
}

/** The other UK/US spelling(s) of a word: "colour" → ["color"], "acre" → []. */
export function spellingVariantsEn(word: string): string[] {
  return variantsDirEn(word).map((v) => v.variant);
}
