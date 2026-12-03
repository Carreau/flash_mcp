# flash-mcp: plan

Done work lives in git history and in docs/ (store-core.md for the store design). This file keeps
the goal, what is open, and ideas not started.

## Main goal (owner, 2026-11-22): the teaching agent's memory

flash-mcp exists first for an **AI teacher using it over MCP**. At the start of a lesson the agent
must learn from the MCP alone what to reinforce now; at the end it records what happened and sees
how the learner improved. It should never need earlier lesson transcripts. The browser UI and
self-review are secondary: they produce review data, they don't drive the design.

Every MCP change is judged by one question: does it let a fresh agent with no transcript run a good
lesson in a few calls? Keep results compact and ranked (the agent's context is the scarce resource):
top items with counts, ids to drill down, never full dumps by default.

Connectors: one per language at `/mcp/<code>` (ja, de, en, pt, ar), and `/mcp` serving all of the
user's languages with a `language` parameter (deployed 2 Dec, not yet tried by a teacher).

## Open work

### All-language connector (/mcp)

What claude.ai loads (the teacher, 2 Dec): tool schemas are deferred (names listed; a schema loads
on first use and stays in the chat); every enabled connector's instructions are always loaded;
connectors can be switched off per chat, not per project.

`/mcp` (src/mcp-unified.ts): merged schemas, each call validated by the language's own schema;
short instructions; session_start returns `language_rules` and `tool_notes_for`; language-specific
tool text is read on demand with `tool_notes(language, tools)`. Size: ~21k tokens of schemas for
all five languages (ja alone ~18k); session_end 5.8k (ja 4.8k).

1. Run one Japanese lesson with only `/mcp` enabled and get the teacher's report (instructions,
   language_rules, tool_notes, passing `language` on every call).
2. If it works: retire `/mcp/<code>` (breaking changes are fine), keeping one tools_hash.
3. Shrink session_end (its review fields cover every language).
4. Optional: session_end / rate / nudges with a session_id could take the language from the session.

### Teacher requests (3 Dec list, after lesson 47)

Small, next:

- session_end: resolve items' `note_refs` after the call's own add_words / add_basic (today they
  are resolved before the batch, so a word created in the same call can't be linked).
- teaching_items / session_end items: `add_note_ids` (note_ids replaces the list; note_refs already
  add to it when note_ids is left out).
- session_end `ended_at` (or the last reviewed_at as the default end of a voice lesson): lessons 46
  and 47 were stored 5–6 min late (the end of the update call).
- session_start flags "Grade later" answers older than a few days.
- Furigana auto-link: fixed 2 Dec (841dfba) for new writes; links written before stay (私 → 私たち).
  Re-link the existing notes once (a script or a re-resolve over every note with links).

Already done, tell the teacher: front_contains with no basic note lists `word_candidates` in
problems; append keeps the lesson's ended_at; empty sessions don't set `since`; line breaks shown
in fronts; いぬ/犬 graded as two directions.

Bigger:

- **Topic summary** (Em): one topic tag per word note (people, places, food, …); per topic in
  session_start (or stats by tag): word count, share known by ear (kana>meaning stable ≥ 7 days),
  share known in production (meaning>kana), the 3 weakest words. Listening and production stay
  separate (fail share 18% vs 40%). Teaching items may carry the same tags.
- **Look-alike groups** (Em): tag notes with a group; a kanji card suspended because nothing
  similar existed comes back when a new note joins its group.
- `exercises` (prompt ja + en, answer, result, hint step, by ear / screen), searchable so a prompt
  is never reused; replaces the daily log. See the exercises proposal below.
- `teaching_export`: markdown views (queue + plan; solid items + well-known words; words by topic).
- Word status: "new" until seen or reviewed in two different lesson sessions.
- Smaller tool surface: drop or merge set_schedule, update_note → update_notes, stats, stale_words
  (session_start has them; the UI uses /api, not MCP); ask_mode "grouped" and include_held_cards
  only if the UI uses them.

Ours (not on the teacher's list):

- `format: "md"`: done (src/format-md.ts) on session_start, teaching_items, get_pending_grading,
  lesson_history, stale_words, search_notes. Waiting for the teacher's verdict; maybe the default.
- Lean output for session_start, get_due, teaching_items, lesson_history (done for search_notes,
  rate, update_notes, get_pending_grading, session_end dry_run).
- Write tools return counts, ids and problems: open for teaching_items upsert, nudge_cards, dry_run
  reviews / add entries.
- A pending answer keeps the card's front as the learner saw it.
- Maybe: delete or rename a teaching item.

### UI

- After answering: the back and accepted answers (extra.alt_backs) as a list, one per line.
- Move sentence-card instructions to Japanese on their own line (content, teacher).
- 🔊 text-to-speech (speechSynthesis, ja-JP) from readings (furigana markup and kana, never the
  kanji). Always on the answer side; on the question side only when sound doesn't give the answer
  away (kana>meaning, Japanese>English; optional "listen only" mode). Slow toggle (rate ≈ 0.7);
  message when no Japanese voice exists.
- Review progress (position, count left) in the nav bar instead of its own line.
- A deck-free practice view: saved filter (tag + directions), e.g. kanji / katakana reading.
- Grading: accept IME kanji on kana-only notes, mixed kana / kanji spellings, extra.alt_*, small
  meaning typos; an "I was right" button.
- From the design review: highlight differing letters between the answer and the expected one;
  "next due in 3h" / "done today" on the home cards; one "reviewed today" line; check that iOS
  raises the keyboard after Next.
- Arabic: check the RTL UI on a phone (prompt, answer box with an Arabic keyboard, note list, edit
  form, home-screen icon, mixed Arabic / English lines).
- Lenient spelling option for word languages; per-part stats (article accuracy etc.) from
  review_log.parts.

### Code

- R5 (optional, high risk): one endSession skeleton with hooks shared by all stores.
- Not recommended: Japanese as a WordStore subclass (two written faces, no fold columns, furigana).
- Schema: keep per-language tables; maybe a generator for a new language's migration and a test that
  copied tables match across languages.

### Arabic, open questions (the teacher may decide)

The owner is the learner, a complete beginner: lenient on diacritics (missing harakat fine,
contradicting ones reported, never graded).

- Should a transliterated answer ever be "good" (no Arabic keyboard)? Today: hard.
- Should contradicting harakat lower good to hard, or be graded as a part?
- Dual forms, verb forms (I–X) and the masdar are not modelled; add columns only if lessons need them.
- Maybe: search transliterations, an Arabic stats view of plural / present parts.

## Adding a word language

1. `migrations/00NN_<xx>.sql`: copy the `en_*` / `ar_*` tables with the language's columns.
2. `src/lang/<xx>/` (parse, fold, answers), `src/db/schema.ts` (`XX_SCHEMA`), `src/db/store-<xx>.ts`
   (exported `WordLang` config + `WordStore` subclass): see docs/store-core.md "Adding a language".
3. `src/mcp-<xx>.ts`: copy `src/mcp-pt.ts` (article languages) or `src/mcp-ar.ts` / `src/mcp-en.ts`
   (pos identity); set code / language / meaningLanguage, INSTRUCTIONS, direction and ask-mode
   constants, rules, parts, the word-field shapes (wordFields, noteEdit, review, seen, bulk,
   lookupWord, nudge) and description fragments; export `buildServerXx`.
4. `src/languages.ts`: one `LANGUAGE_META` entry (names, html lang, dir, meaning, articles, note form).
5. `src/connectors.ts`: one `CONNECTORS` entry (a missing one is a type error). This wires
   `/mcp/<xx>`, `/mcp`, `/api/<xx>/…`, the home page counts and the UI.
6. `scripts/make-icons.ts`: an icon, then `npx tsx scripts/make-icons.ts`.
7. Tests: `vitest -u` once writes `test/__snapshots__/tools-<xx>.json` (and updates tools-all.json);
   add the TOOLS_HASH to the version test in `test/mcp.test.ts`, a fixture in
   `test/word-languages.test.ts`, and language-specific tests.
8. Only if the script needs it: fonts / size in app.html's CSS (`[lang="ar"]`) and script sniffing
   in `langFor`.

## Ideas (not started)

### Source and target language as a pair

Each connector fixes both languages today (ja, de, ar meanings in English; en, pt in French). Later:
expose both sides (`/mcp/fr/en`) or make the meaning language a per-user or per-deck preference. If
the Arabic learner wanted French glosses, `src/lang/ar/answers.ts` would switch to the French helpers
(`meaningPartsFr`, `checkAnswerEn("meaning")`).

### One-time exercises and skill notes

Goal: fresh prompts from the teacher, answered once and graded later, so the learner produces
language instead of reciting memorised sentences.

- **Exercise**: prompt, optional hints and model answers (furigana for ja), `targets` (note ids,
  word or skill notes). No FSRS schedule: `max_shows` (default 1) retires it, `expires_at` (7 days)
  is the backstop; retired exercises are kept as history. One shared `exercises` table with a
  `language` column; answers in their own table (answer, answered_at, graded_at, rating, feedback).
- **MCP**: `add_exercises` (also inside session_end); answers appear in get_pending_grading;
  `grade_exercises` (rating, feedback, optional per-target ratings). Word targets get a nudge
  (good → later, wrong → sooner); skill targets get a scheduling review (source `exercise`).
  session_start reports open / ungraded / retired exercises and skills due.
- **Skill notes** (te-form, dative after mit / aus / bei, present perfect vs past …): note type
  `skill` with one `practice` card on a normal FSRS schedule, never served as a prompt (not in get_due,
  UI review or due counts); moved only by exercise grades and teacher nudges. session_start lists
  `skills_due`. Error patterns (review_log.parts) could later suggest skills.
- **UI**: "Exercises (3)" on the language card; free-text answer sent to the teacher; a match with a
  model answer shows as correct straight away.
- Open: one `practice` direction is probably enough; prefer max_shows 1 plus refill over repeats.

### Listening ("audio") face

Mainly graded by the teacher in voice lessons, to track listening (kana>meaning measures reading,
not hearing). A face `audio` spoken by TTS (no stored files): `audio>meaning` mainly, maybe
dictation. Only in `kind: voice` sessions (text sessions and the UI skip it, not hold it as due);
off by default, per deck. Pitfalls: homophones (かみ: 紙 / 髪 / 神; their / there) need an "any
homophone" accept list; pitch accent and TTS quality keep ratings coarse. Open: a separate card
(honest but ~25% more cards, opt-in) or a "heard" flag on reviews; voice reviews of kana>meaning
logged as audio>meaning; interaction with the daily new-card budget.
