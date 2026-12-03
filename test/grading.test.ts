import { describe, expect, it } from "vitest";
import { acceptedAnswers, acceptedWithWarning, splitDirection, type Direction } from "../src/model/directions";
import { checkAnswer, imeReading, normalizeJa, partlyKana } from "../src/model/grading";

type Note = Parameters<typeof acceptedAnswers>[0];
/** What POST /api/ja/check does for one card. */
function check(note: Note, direction: Direction, answer: string) {
  const [show, face] = splitDirection(direction);
  const shown = (note as unknown as Record<string, string | undefined>)[show];
  const marked = face === "front" || face === "back" ? [note[face]].filter((x): x is string => !!x) : [];
  return checkAnswer(
    face,
    answer,
    acceptedAnswers(note, face, show),
    shown,
    marked,
    acceptedWithWarning(note, face, show),
  );
}

describe("grading", () => {
  it("kana: katakana/hiragana, width and spaces don't matter", () => {
    expect(normalizeJa("イヌ")).toBe("いぬ");
    expect(checkAnswer("kana", " イヌ ", ["いぬ"])).toEqual({ correct: true, close: false });
    expect(checkAnswer("kana", "ｶﾒﾗ", ["カメラ"]).correct).toBe(true);
    expect(checkAnswer("kana", "もう いちど", ["もういちど"]).correct).toBe(true);
  });

  it("kana: kanji typed via IME is accepted when listed", () => {
    expect(checkAnswer("kana", "犬", ["いぬ", "犬"]).correct).toBe(true);
    expect(checkAnswer("kana", "犬", ["いぬ"]).correct).toBe(false);
  });

  it("sentences: explanations in parentheses and ' / ' alternatives are optional", () => {
    const back = "にちようび、りょうしんは うちに きました。 (plain past; きていました = were over at the house)";
    expect(checkAnswer("back", "にちようび りょうしんは うちに きました", [back]).correct).toBe(true);
    expect(
      checkAnswer("back", "ドキュメントの こうしんを おねがいします", [
        "ドキュメントを こうしんして ください。 / ドキュメントの こうしんを おねがいします。",
      ]).correct,
    ).toBe(true);
  });

  it("sentences with furigana: kanji or kana per marked word, any mix", () => {
    const back = "{今日|きょう}は{寿司|すし}を{食|た}べます。";
    const accept = ["今日は寿司を食べます。", "きょうはすしをたべます。"];
    const check = (a: string) => checkAnswer("back", a, accept, undefined, [back]);
    expect(check("今日は寿司を食べます").correct).toBe(true);
    expect(check("きょうはすしをたべます").correct).toBe(true);
    expect(check("きょうは寿司を食べます。").correct).toBe(true);
    expect(check("今日はスシをたべます").correct).toBe(true);
    expect(check("今日は寿司を食べました").correct).toBe(false);
    // Text outside the spans must be as written; a wrong reading is wrong.
    expect(check("こんにちは寿司を食べます").correct).toBe(false);
    // ' / ' alternatives keep working with markup.
    const alt = "{猫|ねこ}が{好|す}きです / {猫|ねこ}は{好|す}きです";
    expect(checkAnswer("back", "ねこは好きです", ["猫が好きです"], undefined, [alt]).correct).toBe(true);
    // Unmarked kanji only match as kanji.
    expect(checkAnswer("back", "きょうは寿司", ["今日は寿司"], undefined, ["{今日|きょう}は寿司"]).correct).toBe(true);
    expect(checkAnswer("back", "きょうはすし", ["今日は寿司"], undefined, ["{今日|きょう}は寿司"]).correct).toBe(false);
  });

  it("kana: one slip is close, not correct", () => {
    expect(checkAnswer("kana", "きて", ["きって"])).toEqual({ correct: false, close: true });
    expect(checkAnswer("kana", "ねこ", ["いぬ"])).toEqual({ correct: false, close: false });
  });

  it("meaning: alternatives, articles, parentheses, case", () => {
    expect(checkAnswer("meaning", "Dog", ["dog"]).correct).toBe(true);
    expect(checkAnswer("meaning", "wife", ["(my) wife"]).correct).toBe(true);
    expect(checkAnswer("meaning", "meal", ["cooked rice, meal"]).correct).toBe(true);
    expect(checkAnswer("meaning", "to walk", ["walk"]).correct).toBe(true);
    expect(checkAnswer("meaning", "cold", ["cold (weather)"]).correct).toBe(true);
    expect(checkAnswer("meaning", "bok", ["book"])).toEqual({ correct: false, close: true });
    expect(checkAnswer("meaning", "cat", ["dog"]).correct).toBe(false);
    expect(checkAnswer("meaning", "", ["dog"]).correct).toBe(false);
  });

  it("romaji for a kana answer is accepted with a warning", () => {
    const v = checkAnswer("kana", "neko", ["ねこ", "猫"]);
    expect(v).toMatchObject({ correct: true, warning: expect.stringMatching(/romaji/) });
    expect(checkAnswer("kana", "kamera", ["カメラ"]).correct).toBe(true);
    expect(checkAnswer("kana", "onna", ["おんな"]).correct).toBe(true);
    expect(checkAnswer("kana", "onnna", ["おんな"]).correct).toBe(true);
    expect(checkAnswer("kana", "kaado", ["カード"]).correct).toBe(true);
    expect(checkAnswer("kana", "benkyō", ["べんきょう"]).correct).toBe(true);
    expect(checkAnswer("kana", "tōi", ["とおい"]).correct).toBe(true);
    expect(checkAnswer("kana", "kitte", ["きって"]).correct).toBe(true);
    expect(checkAnswer("kana", "shinbun", ["しんぶん"]).correct).toBe(true);
    expect(checkAnswer("kana", "sinbun", ["しんぶん"]).correct).toBe(true);
    expect(checkAnswer("kana", "kin'en", ["きんえん"]).correct).toBe(true);
    expect(checkAnswer("kana", "tomodachi", ["ともだち"]).correct).toBe(true);
    expect(checkAnswer("kana", "ryoushin", ["りょうしん"]).correct).toBe(true);
    expect(checkAnswer("kana", "kite", ["きって"])).toMatchObject({ correct: false, close: true });
    expect(checkAnswer("kana", "inu", ["ねこ"]).correct).toBe(false);
  });

  it("IME kanji for a kana answer is accepted with a warning; plain kana has none", () => {
    expect(checkAnswer("kana", "猫", ["ねこ", "猫"])).toMatchObject({
      correct: true,
      verified: false,
      warning: expect.stringMatching(/kanji/),
    });
    expect(checkAnswer("kana", "neko", ["ねこ"]).verified).toBeUndefined();
    expect(checkAnswer("kana", "ねこ", ["ねこ", "猫"]).warning).toBeUndefined();
  });

  it("a meaning typed with the Japanese keyboard on is read back as romaji", () => {
    expect(checkAnswer("meaning", "どg", ["dog"])).toMatchObject({
      correct: true,
      warning: expect.stringMatching(/keyboard/),
    });
    // "ca" became か, so this reads back as "kat": close, not correct.
    expect(checkAnswer("meaning", "かt", ["cat"])).toMatchObject({
      correct: false,
      close: true,
      warning: expect.any(String),
    });
    expect(checkAnswer("meaning", "いぬ", ["dog"]).correct).toBe(false);
  });

  it("kanji>kana: the shown kanji typed back (IME completion) is accepted with a warning", () => {
    expect(checkAnswer("kana", "犬", ["いぬ"], "犬")).toMatchObject({
      correct: true,
      verified: false,
      warning: expect.stringMatching(/reading can't be checked/),
    });
    expect(checkAnswer("kana", "猫", ["いぬ"], "犬").correct).toBe(false);
  });

  describe("teacher cases (answers typed on a phone IME)", () => {
    const kanaOnly = (kana: string, meaning: string, extra?: Record<string, unknown>): Note => ({
      type: "word",
      kana,
      meaning,
      extra: extra ?? null,
    });

    it("kana-only word typed in kanji is unverifiable, never plain wrong", () => {
      for (const [kana, typed] of [
        ["よる", "夜"],
        ["わすれました", "忘れました"],
        ["こうしん", "更新"],
      ] as const) {
        expect(check(kanaOnly(kana, "x"), "meaning>kana", typed)).toMatchObject({
          correct: false,
          unverifiable: true,
          verified: false,
          warning: expect.stringMatching(/teacher/),
        });
      }
      // Plain kana answers are still judged normally.
      expect(check(kanaOnly("よる", "night"), "meaning>kana", "あさ")).toEqual({ correct: false, close: false });
    });

    it("kanji face with some kanji written in kana is correct, unverified", () => {
      const note: Note = { type: "word", kanji: "お茶碗", kana: "おちゃわん", meaning: "rice bowl" };
      for (const typed of ["お茶わん", "おちゃ碗", "お茶碗"]) {
        expect(check(note, "meaning>kana", typed)).toMatchObject({ correct: true, verified: false });
      }
      expect(check(note, "meaning>kana", "お茶わん").warning).toMatch(/Mixed/);
      // Kana must be consistent with the reading.
      expect(check(note, "meaning>kana", "お茶わ").correct).toBe(false);
      expect(check(note, "meaning>kana", "お茶ばん").correct).toBe(false);
      // Also on kanji>kana (the shown kanji is the kanji form).
      expect(check(note, "kanji>kana", "お茶わん")).toMatchObject({ correct: true, verified: false });
      // Okurigana: 食べる / たべる.
      const taberu: Note = { type: "word", kanji: "食べる", kana: "たべる", meaning: "eat" };
      expect(check(taberu, "meaning>kana", "食べる").correct).toBe(true);
      expect(check(taberu, "meaning>kana", "食る").correct).toBe(false);
    });

    it("alt_kana and alt_kanji are honoured on kana faces", () => {
      const nomu: Note = {
        type: "word",
        kanji: "飲む",
        kana: "のむ",
        meaning: "to drink",
        extra: { alt_kana: ["のみます"], alt_kanji: ["飲みます"] },
      };
      expect(check(nomu, "meaning>kana", "のみます")).toEqual({ correct: true, close: false });
      expect(check(nomu, "meaning>kana", "飲みます")).toMatchObject({ correct: true, verified: false });
      expect(check(nomu, "meaning>kana", "飲む")).toMatchObject({ correct: true, verified: false });
      expect(check(nomu, "kanji>kana", "のみます")).toEqual({ correct: true, close: false });
      // kanji>kana: the alt kanji typed back is accepted like the shown kanji.
      expect(check(nomu, "kanji>kana", "飲みます")).toMatchObject({ correct: true, verified: false });
      // Mixed spelling of the alt kanji against the alt kana.
      expect(check(nomu, "meaning>kana", "飲まない").correct).toBe(false);
      // meaning>kanji uses alt_kanji too.
      expect(check(nomu, "meaning>kanji", "飲みます")).toEqual({ correct: true, close: false });
    });

    it("alt_meanings are honoured on meaning faces", () => {
      const oshii = kanaOnly("おしい", "regrettable", { alt_meanings: ["almost", "nearly right"] });
      expect(check(oshii, "kana>meaning", "almost")).toEqual({ correct: true, close: false });
      expect(check(oshii, "kana>meaning", "nearly right")).toEqual({ correct: true, close: false });
      expect(check(oshii, "kana>meaning", "regrettable")).toEqual({ correct: true, close: false });
    });

    it("alt_backs and alt_fronts are honoured on basic notes", () => {
      const note: Note = {
        type: "basic",
        front: "Good morning",
        back: "おはようございます",
        extra: { alt_backs: ["おはよう"], alt_fronts: ["Morning"] },
      };
      expect(check(note, "front>back", "おはよう").correct).toBe(true);
      expect(check(note, "back>front", "Morning").correct).toBe(true);
    });

    it("meaning: small typos on longer words are accepted with a warning", () => {
      const kaisha: Note = { type: "word", kanji: "会社", kana: "かいしゃ", meaning: "company" };
      expect(check(kaisha, "kanji>meaning", "companie")).toMatchObject({
        correct: true,
        warning: "typo accepted: company",
      });
      expect(checkAnswer("meaning", "frend", ["friend"])).toMatchObject({
        correct: true,
        warning: "typo accepted: friend",
      });
      // 5-6 letters: one edit only.
      expect(checkAnswer("meaning", "fiend", ["friend"]).correct).toBe(true);
      expect(checkAnswer("meaning", "fiendd", ["friends"]).correct).toBe(true);
      expect(checkAnswer("meaning", "fend", ["friend"]).correct).toBe(false);
      // Short words keep the old "close" behaviour.
      expect(checkAnswer("meaning", "bok", ["book"])).toEqual({ correct: false, close: true });
    });
  });
});

describe("parenthesised words are optional in meanings", () => {
  const kaburu = { type: "word" as const, kanji: "被ります", kana: "かぶります", meaning: "to wear (a hat)" };
  const acc = acceptedAnswers(kaburu, "meaning", "kana");

  it("accepts the answer with or without the words in parentheses", () => {
    expect(checkAnswer("meaning", "wear a hat", acc).correct).toBe(true);
    expect(checkAnswer("meaning", "wear", acc).correct).toBe(true);
    expect(checkAnswer("meaning", "wear (a hat)", acc).correct).toBe(true);
  });

  it("never turns a Japanese note in parentheses into an answer", () => {
    const a = acceptedAnswers({ type: "word" as const, kana: "ぼうし", meaning: "hat (帽子)" }, "meaning", "kana");
    expect(a.some((x) => x.includes("帽子") && !x.includes("("))).toBe(false);
  });
});

describe("imeReading", () => {
  it("uses the kana shown, completed by the letters typed", () => {
    expect(imeReading("ほn", "", ["ほん"])).toBe("ほん");
    expect(imeReading("べn", "benkyou", ["べんきょう"])).toBe("べんきょう");
    expect(imeReading("こn", "konnnichiha", ["こんにちは"])).toBe("こんにちは");
    expect(imeReading("こn", "konnichiha", ["こんにちは"])).toBe("こんにちは");
    expect(imeReading("ほ", "honn", ["ほん"])).toBe("ほん");
    expect(imeReading("がっこ", "gakkou", ["がっこう"])).toBe("がっこう");
  });
  it("is null when the reading isn't known in full", () => {
    expect(imeReading("きょ", "kyo", ["きょう"])).toBeNull();
    expect(imeReading("", "kyou", ["きょう"])).toBeNull();
    expect(imeReading("ky", "", ["きょう"])).toBeNull();
  });
  it("ignores keys that don't match what was shown (kana-layout keyboard)", () => {
    expect(imeReading("いぬ", "e1", ["いぬ"])).toBe("いぬ");
    expect(imeReading("いぬ", "ka", ["いぬ"])).toBe("いぬ");
  });
  it("partlyKana: some kanji left in kana", () => {
    expect(partlyKana("お茶わん", ["お茶碗"], "おちゃわん")).toBe(true);
    expect(partlyKana("お茶碗", ["お茶碗"], "おちゃわん")).toBe(false);
    expect(partlyKana("戌", ["犬"], "いぬ")).toBe(false);
  });
});
