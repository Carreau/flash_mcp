# flash-mcp: Japanese-aware flashcard service as a remote MCP server

## Main goal (2026-11-22, from the owner): the teaching agent's memory

flash-mcp exists first for an **AI teacher using it over MCP**. At the start of a lesson the agent must learn from the MCP alone what to reinforce now; at the end it records what happened and sees how the learner improved. The agent should never need to read previous lesson transcripts to decide where to go next. The browser UI and self-review are secondary: they produce review data, they don't drive the design.

So every MCP change is judged by one question: does it let a fresh agent with no transcript run a good lesson in a few calls? Concretely:

- **Start (session_start)** should be a lesson brief: what to reinforce (struggling notes, error patterns such as "wrong article on die-nouns 4×" or "past participle of irregular verbs", answers graded by the teacher since last time), what is due, what was introduced recently and not yet stable, the previous lessons' own notes and planned next steps. Already there: due counts, struggled_since, hardest notes, reviews by source, pending grading, first prompts. Missing: the teacher's own notes from earlier lessons, error patterns from `parts`, nudges, recently introduced words.
- **End (session_end)** should record the lesson for the next agent: reviews (already), new words (already), nudges (now a separate tool; could also be accepted here), and a short **lesson note**: what was covered, what went wrong, what to do next. It should return a **progress summary**: notes that moved out of "struggling", retention in this session vs the previous ones, new words now stable, cards that lapsed.
- **Between lessons**: a cheap `progress` / `lesson_history` call (last N sessions: date, kind, cards reviewed, retention, the lesson note) so the agent can see trends without transcripts.
- Keep results compact and ranked (the agent's context is the scarce resource): top items with counts, ids to drill down, never full dumps by default.

Status 2026-11-22: items 1–4 below are done and deployed (lesson_note/next_steps + recent_lessons, patterns, progress + lesson_history, nudges in session_end). Ideas left: struggling-list entries/exits between lessons, a learner profile note (one per language, edited by the teacher), recently introduced words not yet stable in session_start.

Proposed next work, in this order:

1. `lesson_note` (+ `next_steps`) on session_end, stored on study_sessions (additive column or a small table); session_start returns the last 3 lessons' notes.
2. Error patterns in session_start: aggregate `parts` failures (de: article/plural, en: past/participle) and recurring "again" directions (e.g. meaning>kanji) per deck since the last session and over 30 days.
3. Progress summary returned by session_end and by a `lesson_history` tool: per session retention, new/stable/lapsed counts, notes that left or entered the struggling list.
4. Accept `nudges` inside session_end so a voice lesson can write everything in one atomic call.

## Teacher requests of 2026-12-02 (from the Japanese teacher's request document)

The teacher keeps a request document in its claude.ai project ("flash_MCP: requests for the
implementing agent"); the owner pastes it here. Done in this round: session bookkeeping (append keeps
the lesson's `ended_at`, stored `appended_at`; empty sessions don't set `since`), `search_notes
suspended`, `word_candidates` when `front_contains` / `back_contains` finds no basic note, per-deck
`new_order`, and one home-screen icon + manifest per language with a due-count badge (issue #5 wording
fixed too). Left for later, highest priority first:

1. **Teaching state on the server** (Em agreed). First slice done (migration 0020, `src/db/teaching.ts`,
   `src/model/teaching.ts`): `teach_items`, `teach_item_results`, `teach_plans` shared by all languages;
   session_end `items` / `item_results` / `plan` / `accept_status_proposals` in the same batch (status
   rules only proposed unless accepted or set explicitly); session_start `teaching` (plan, queue, red
   thread, counts); `teaching_items` tool (upsert + list); read-only debug page `#/<lang>/teaching`
   (Settings › Teacher). Teaching writes make a session non-empty. Still to do:
   - `exercises` (prompt ja + en, answer, result, hint step, by ear / screen), searchable, so a prompt
     is never reused; replaces the daily log.
   - Word status from existing data: "new" until seen or reviewed in lessons of two sessions.
   - `teaching_export`: compact markdown views (queue + plan, solid items + well-known words, word
     notes by topic tag) so the project documents can be regenerated or dropped.
   - Maybe: let the teacher delete or rename an item (today: set it solid, or keep it).
2. **Shorter results: done.** Lean by default, `verbose: true` for the full result (src/lean.ts, at
   the MCP layer; stores and the web UI unchanged): search_notes (note_id, deck, faces, tags, cards as
   one line per direction "state, due <local>, suspended (card_id)"), rate (card_id, rating, local
   next_due), update_notes (note_id, the named fields, furigana_problems / waiting_for_face),
   get_pending_grading (card_id, direction, shown_text, accept / expected without display forms, parts,
   trap, notes, answer, local answered_at), session_end dry_run nudges (one line each, "would be
   skipped (why)"). session_start's hardest_notes leaves out notes already in struggled_since (the
   in_struggled_since flag is gone). update_note (single) still returns the whole note.
3. **Small server items.**
   - Done (with item 2): session_end dry_run shows a nudge on a new card as "would be skipped (why)".
   - A pending answer keeps the card's front as the learner saw it (cards edited before grading).
   - Done: furigana auto-link only when the text after the span continues the word (okurigana in
     full, its stem, or for 行く / 高い the next kana inflects the ending); per occurrence, so
     {私|わたし}は stays unlinked while {私|わたし}たち links to 私たち. Side effect: {上|あ}がります now
     links to 上がる (was ambiguous with 上げる).
   - Done: line breaks in fronts were already shown (pre-wrap) and grading already ignored line
     breaks, spaces and punctuation; now said in add_basic's description and the Japanese instructions.
   - Done (owner: grade them as independent directions): "いぬ/犬" (either order, / or ／) on a
     meaning>kana card grades the reading for that card; the kanji is checked against the note
     (kanji, alt_kanji) and, when the note has an active meaning>kanji card, the app sends a review
     for it (good / again). /check returns `kanji: {answer, correct, expected, card_id}`.
   - Done: kana faces already graded hiragana = katakana (normalizeJa); now said in the
     instructions and rate's description.
   - Done (owner: yes): basic-note `extra.retire_after_good: N` suspends a card after N good / easy
     reviews in a row (checked in the write batch of rate / session_end / UI; logged in card_nudges
     with reason "retired"); session_start lists `retired_cards` since the last lesson.
4. **UI.**
   - Card faces: show `\n` in fronts as line breaks (white-space: pre-line; test cards in deck "Test",
     tag test-newline); move sentence-card instructions to Japanese on their own line (content, teacher).
   - After answering: the back and accepted answers (extra.alt_backs) as a list, one per line.
   - 🔊 text-to-speech (speechSynthesis, lang ja-JP), speaking readings built from furigana markup and
     kana (never the kanji), Japanese only, spaces kept. Always on the answer side; on the question side
     only when sound doesn't give the answer away (kana>meaning, Japanese>English; optional "listen
     only" mode hiding the text). Slow toggle (rate ≈ 0.7); message when no Japanese voice exists.
   - Review progress (position, count left) in the nav bar instead of its own line above the card.
   - Still open from 22 Nov: accept IME kanji on kana-only notes, mixed kana / kanji spellings,
     extra.alt_*, small meaning typos, an "I was right" button; a shared saved filter (tag + directions)
     for kanji / katakana reading practice.
5. **Possibly drop**: set_schedule (migration only), ask_mode "grouped" if the UI doesn't need it.

## Consolidation roadmap (advisor review, 2026-12-02)

R0 done: `test/mcp.test.ts` pins every connector's full tool surface (`test/__snapshots__/tools-*.json`);
refactors must keep them byte-identical (no tools_hash change, no reconnect). Next, in order:

- **R2 language registry: done.** `src/languages.ts` (codes, names, html lang, dir, meaning language,
  articles, keyboard glyph, note form; no runtime imports, so scripts use it) and `src/connectors.ts`
  (schema, store factory, MCP server, edit fields / faces / directions read from each store's
  `WordLang`; `satisfies Record<LangCode, …>`). index.ts, web/api.ts, routes.ts and make-icons.ts
  derive from them; the app page gets the UI config as a JSON `<script id="languages">` injected at
  serve time. Checklist below.
- **R1 word-connector factory: done.** `src/mcp-word.ts` registers the 24 shared tools from a
  `WordConnectorConfig`; `src/mcp-{de,en,pt,ar}.ts` are ~120-line configs (2652 → 1176 lines, tool
  surface snapshots unchanged). Japanese (src/mcp.ts) stays separate. New word language: copy
  `src/mcp-pt.ts` (article languages) or `src/mcp-ar.ts` / `src/mcp-en.ts` (pos identity) to
  `src/mcp-xx.ts`, then set code / language / meaningLanguage, INSTRUCTIONS, the store's direction and
  ask-mode constants, rules, parts, and the word-field shapes spliced into each tool (wordFields,
  noteEdit, review, seen, bulk, lookupWord, nudge) plus the description fragments; export
  `buildServerXx = xx.build` (and TOOLS_HASH_XX / SERVER_VERSION_XX), route it in index.ts, and add
  `buildServerXx` to the snapshot test (`vitest -u` once to create `tools-xx.json`).
- **R3 test helpers and word-language contract: done.** `test/helpers.ts` (`testClock`, `count`,
  `makeUser`, `workerFetch` / `login` / `apiGet`, HOUR / DAY) replaces the per-file copies.
  `test/word-languages.test.ts` runs one `describe.each` over the registry's word languages (decks and
  default directions, homographs, table / deck isolation, bulk_import schedules, get_due faces and parts,
  session_end by content, session isolation, instructions) with a per-language fixture table (a missing
  language is a type error); german / english / portuguese / arabic.test.ts keep only language-specific
  rules. New word language: add its fixture there.
- **R4: done.** The Japanese store uses `this.t.*` everywhere. Moved into StoreCore with hooks
  (docs/store-core.md "Shared with hooks"): createDeck's insert (`insertDeck`), `updateDeck`,
  `planReconcile` (hook `cardPlan`: ja keeps `planCards`, which skips directions whose face the note
  lacks), set_directions (`changeDirections`, hook `checkNoteDirection`), delete_notes (`removeNotes`),
  the feedback inbox (`feedbackItems`), `searchWhere` / `searchRows`, session_start (`startSession`,
  hook `defaultWordDirections`). Public methods stay as one-line wrappers per store so their return
  types keep each language's note shape (presentNote, brief faces). browseNotes stays per store
  (ja adds the furigana-links filter; both use core `browseIds`). Not moved: note CRUD, lookup,
  bulkImport, pendingGrading (note columns / identity rules), endSession (R5). Fixed on the way:
  word-language updateDeck(apply_to_existing) now rewrites enabled_directions only where it changes,
  and Japanese createDeck `clean()`s the description (test/r4-fixes.test.ts).
- **R5 (optional, high risk)** one endSession skeleton with hooks, after R4.
- Not recommended: Japanese as a WordStore subclass (two written faces, no fold columns, furigana).
- Schema: keep per-language tables; instead a generator for a new language's migration and a test that
  copied tables match across languages.

Finding (R3), fixed: Portuguese lookup {lemma: "capital", meaning: "capitale"} was ambiguous between
o capital and a capital, because meanings compared by substring. matchWord now prefers an exact meaning
alternative over a partial one (shared `meaningMatch` in store-word.ts; languages give `meaningSet`).

(Fixed with R2: app.html faceLabel now names the language's meaning language.)

### Teacher's updated list (pasted 2 Dec, after the first deploy)

Status against today's work; open items first.

- 1a. Write `plan` outside session_end: done (teaching_items `plan`, no session opened).
- 1b. Queue order: done (priority first, status as tie-break; queue entries show priority).
- 1c. `note_refs` on items: done (content references resolved by the language's matchNudgeNotes,
  added to note_ids; misses in problems), in teaching_items and session_end.
- 1d. exercises, teaching_export, word "new" status: open (as in item 1 above).
- 2a. `format: "md"` on read tools (session_start brief, teaching_items, get_pending_grading,
  lesson_history, stale_words, search_notes): one markdown line per entry, ids inline: open.
- 2b. Furigana once (no display / ruby unless asked), local time only (no ISO twin), no empty or
  default values: done for the lean tools (item 2); open for session_start, get_due, teaching_items,
  lesson_history and the rest. hardest_notes dedupe: done.
- 2c. Write tools return counts, ids and problems (verbose for the echo): done for rate,
  update_notes, session_end (already compact) and dry_run nudges; open for teaching_items upsert,
  nudge_cards, dry_run reviews / add entries as one line each.
- 3. Smaller tool surface: shorter descriptions with shared rules in the instructions; drop or merge
     set_schedule, update_note, bulk_import, stats, stale_words / lesson_history (session_start has
     them; check the UI); ask_mode "grouped" and include_held_cards only if the UI uses them. Open;
     one endpoint with a `language` parameter is a bigger question (see the source / target idea).
- 4. Session bookkeeping: done (deployed 2 Dec).
- 5. front_contains word candidates, furigana links, line breaks: done. Pending answer keeps the
     front as seen: open (needs a column on pending answers).
- 6. UI: いぬ/犬 split: done. Line breaks shown: already (pre-wrap). Open: alt_backs as a list, TTS,
     progress in the nav bar, deck-free tag + direction practice view.

### Adding a word language (as of R2)

1. `migrations/00NN_<xx>.sql`: copy the `en_*` / `ar_*` tables with the language's columns.
2. `src/lang/<xx>/` (parse, fold, answers), `src/db/schema.ts` (`XX_SCHEMA`), `src/db/store-<xx>.ts`
   (exported `WordLang` config + `WordStore` subclass): see docs/store-core.md "Adding a language".
3. `src/mcp-<xx>.ts`: a config for the shared factory (`src/mcp-word.ts`, see R1 above), exporting `buildServerXx`.
4. `src/languages.ts`: one `LANGUAGE_META` entry (names, html lang, dir, meaning, articles, note form).
5. `src/connectors.ts`: one `CONNECTORS` entry (`wordConnector(XX_LANG, factory, buildServerXx)`); a
   missing one is a type error. This alone wires the MCP route `/mcp/<xx>`, `/api/<xx>/…`, the home
   page counts and the UI.
6. `scripts/make-icons.ts`: an icon (a type error until added), then `npx tsx scripts/make-icons.ts`.
7. `test/__snapshots__/tools-<xx>.json` is written by the first test run (check it in); add the
   language's TOOLS_HASH to the per-language version test in `test/mcp.test.ts`, and its own tests.
8. Only if the script needs it: fonts / size in app.html's CSS (`[lang="ar"]`), and script sniffing in
   `langFor` (Arabic text in a mixed field). Japanese-only features stay `LANG === "ja"` checks.

## Tool surface: sharing or a language parameter (analysis, 2 Dec)

Measured from test/**snapshots**/tools-*.json (chars / 4 ≈ tokens):

- Each connector: 26 tools, ~16–18k tokens (ja ~18k). session_end alone is ~4.6k.
- With ja + de + en + ar all enabled in a chat: ~66k tokens of tool definitions before a word.
- Description text is 54% of the size; the rest is schema structure.
- Already identical in every language: lesson_history, regrade_reviews, stale_words,
  teaching_items; identical across the word languages: session_start, get_pending_grading,
  delete_note, note_history, set_schedule, settings, stats. The rest differ only in content fields
  (kanji / kana vs lemma / article / plural vs word / pos ...) and wording.
- One connector with a `language` parameter, schemas merged (union of the content fields): ~19k
  tokens for all five languages, i.e. about one language's cost today.

Feasible: servers are already built per request with the user's stores (connectors.ts), so

1. **Trim descriptions** (independent, low risk): one or two lines per tool; the shared rules
   (rating scale, content addressing, voice lessons, times) once in the instructions, the
   per-language grading rules returned by session_start (paid only when a lesson starts).
   Estimate: each connector ~8–9k.
2. **One endpoint, `language` on every tool** (bigger):
   - The tool list is built per user: the `language` enum lists only the languages that user
     studies (the English learner never sees Japanese fields).
   - Merged input schemas for the model; the handler re-validates with that language's own zod
     schema, so errors stay as precise as today.
   - session_end / rate / nudges with a session_id take the language from the session (no
     mismatch possible); other tools require it.
   - Instructions: a short common text; the language's teacher rules come with session_start.
   - Costs: one tools_hash for all languages (a change anywhere asks every teacher to reconnect);
     a wrong `language` writes to the wrong language (mitigated by the session_id rule and by
     each language's own content fields); the per-language snapshots become one.
   - Migration: keep /mcp/<lang> during the switch or drop them (breaking changes are fine).
3. Merging / dropping tools (teacher list item 3): set_schedule, update_note → update_notes,
   bulk_import → add_words, stats; stale_words / lesson_history only if the UI needs them (it
   uses /api, not MCP, so they're MCP-only and session_start already has both).

What claude.ai actually loads (the teacher, 2 Dec): tool schemas are deferred (names listed,
a schema loads when the tool is first used and then stays in the chat); every connector's
instructions are always loaded; connectors can be switched off per chat ("+" → Connectors), not
per project. So the always-paid cost is instructions + tool names, and a lesson also pays for the
few schemas it loads (session_start, session_end, teaching_items, rate ...).

Prototype of 2, done: `/mcp` (src/mcp-unified.ts) serves the user's languages (those with a deck)
in one connector, next to the unchanged /mcp/<code>. Tools are the per-language tools, merged:
`language` required, fields of only some languages marked "[ja]", each call validated with the
language's own zod schema. Instructions are one short paragraph; session_start returns the
language's rules as `language_rules`. Snapshot: test/**snapshots**/tools-all.json.

Measured: always-loaded cost drops (one short instruction text instead of 4–5 rule texts; 26 names
instead of ~100), but merged schemas are bigger once loaded: session_end 4.8k → 7.8k tokens,
rate 0.8k → 2.4k, session_start 1.1k → 1.6k, because tool descriptions embed each language's
grading text and the merge keeps one paragraph per language. Fixed in /mcp only (the
per-language connectors are unchanged): each merged tool takes the most common description with
the language's names made generic; a language whose own description says more keeps that text as
tool notes, read on demand with the `tool_notes(language, tools)` tool (session_start lists them in
`tool_notes_for`). Result: all five languages ~21k tokens (ja alone today ~18k); session_start 0.9k
(ja 1.1k), rate 0.9k (ja 0.8k), session_end 5.8k (ja 4.8k: its review fields cover every language).
Tool notes per language if all read: ja ~4.5k, others 1–2k. Next: one lesson with only /mcp on,
and the teacher's report.

## Idea (not now): source and target language as a pair

Today each connector fixes both languages: /mcp/ja, /mcp/de and /mcp/en teach to an English speaker (en
meanings in French for a French learner), /mcp/pt to a French speaker. At some point we may want to expose
both sides, e.g. routes like `/mcp/fr/en`, `/mcp/fr/ja` (learner's language / studied language), or keep one
route per studied language and make the meaning language a per-user (or per-deck) preference if it turns out
to be only a UI / grading concern. TBD; no change needed now.

## Context

Kuliko stores each card as a flat question/answer pair ("Read: 妻 → つま: (my) wife"). That doesn't fit Japanese, where one word has three faces (kanji, kana, meaning) and each face→face link is a separate skill to schedule. The original brief asked for a personal flashcard service on Cloudflare (Workers + McpAgent + D1 + ts-fsrs) that works as a claude.ai custom connector. Scope for this project: **storage, scheduling and recall over MCP**. The review web UI is a later, separate project, so the data model must already support it (show 犬, the user types `いぬ, dog`, and each part gets its own grade).

Decisions so far:

- Two note types: `word` (triangle) and `basic` (front/back, optionally reversible) for sentences and grammar.
- A word gets 4 directions by default: kanji→kana, kanji→meaning, kana→meaning, meaning→kana. Any of them can be disabled per note or per deck. The schema allows all 6 (kana→kanji and meaning→kanji exist in the enum but aren't generated) so they can be turned on later without a migration.
- Each direction has its own independent FSRS schedule. Directions that share the same prompt face are grouped so they can be asked and graded together.
- Login is this Worker's own email/password page (PBKDF2 hashes in D1). There's no Google or GitHub app to register. Users are created with `npm run add-user`. Every row is keyed by `user_id` from day one.
- Kana answers may be typed as kanji (IME autocomplete). `get_due` lists the accepted forms per asked face, except when the kanji is the prompt.
- Few users, probably just me; data is isolated per user.

## Data model (D1, `migrations/0001_init.sql`)

On 2026-11-29 migrations 0001–0014 were folded into a single `0001_init.sql` holding the final
schema (deployed databases had applied all of them). The migration file names below are historical;
new migrations start at `0015`.

- `users(id, email UNIQUE, name, created_at)`
- `decks(id, user_id, name, description, default_directions JSON, created_at)`, UNIQUE(user_id, name)
- `notes(id, user_id, deck_id, type 'word'|'basic', kanji NULL, kana NULL, meaning NULL, front NULL, back NULL, reversible, notes, extra JSON (alt readings/meanings, part of speech, example), external_id (kuliko id), created_at, updated_at)`
- `note_tags(note_id, tag)`, PK(note_id, tag)
- `cards(id, user_id, note_id, direction, suspended, due, stability, difficulty, elapsed_days, scheduled_days, reps, lapses, state, last_review)`, UNIQUE(note_id, direction), index (user_id, due)
  - direction enum: `kanji>kana, kanji>meaning, kana>meaning, meaning>kana, kana>kanji, meaning>kanji, front>back, back>front`
- `review_log(id, user_id, card_id, rating 1-4, reviewed_at, source 'chat'|'lesson'|'self'|'ui', answer TEXT NULL, session_id NULL, created_at)`

Rules (in `src/model/directions.ts`):

- A word with no kanji (e.g. さとう, カメラ) gets only kana>meaning and meaning>kana.
- Adding kanji to a note later creates the missing cards. Removing a face suspends the dependent cards rather than deleting them, so their history is kept.
- Disabling a direction sets `suspended=1`; history is kept.
- Words are deduplicated on (user_id, kanji, kana); adding one again returns the existing note.

## Scheduling (`src/model/scheduler.ts`, ts-fsrs)

- Card state is a cache: the review log is the source of truth.
- `rate` accepts `reviewed_at` in the past (lesson ratings are recorded afterwards). If `reviewed_at` ≥ `last_review`, apply it incrementally. Otherwise replay the card's whole log in time order to rebuild its state.
- Grouping for recall: `get_due` returns one item per note, listing that note's due directions grouped by prompt face. Example: `{note: 犬, prompts: [{show: "kanji", ask: ["kana","meaning"], card_ids: {...}}]}`. The caller (Claude in chat, or the future UI) shows one face, collects every answer, and rates each card separately.
- Daily new-note budget (2026-11-29, issue #3; details in docs/store-core.md): per user and language `new_per_day` (default 8) and `new_min` (default 3) in user_settings (`settings` tool in every language). A note is introduced on the local day of its first scheduling review, any source (lesson-added and quizzed words count; imports, nudges, seen marks and early answers don't). Due reviews > 2x the typical daily load (scheduling reviews per studied day over 14 days, min 10, 20 without history) shrink the day's budget to new_min. get_due serves at most the remaining budget (new_limit caps further), keeps up to new_min slots (at most half a batch) for new notes even under a backlog and spreads them among the reviews; `new_today {introduced, budget, remaining, reduced_by_backlog?}` in get_due and session_start. Before this, new cards came strictly after due reviews and new_limit capped each call, not the day.
- Easy pushes siblings (same date): a verified, non-early Easy moves the note's other cards forward through the nudge machinery: new siblings get half of what an Easy would give (they become review cards), started siblings weaker than half the Easy card's stability get a `later` with weight 0.5. Suspended siblings and siblings reviewed that day are left alone. Logged in card_nudges with `review_id` and `undo` (migration `0016_sibling_push.sql`); regrade_reviews follows (to easy → push, away from easy → undo on unchanged cards). Results report `siblings_pushed`. This is the "soft coupling between sibling directions" listed below as out of scope, now done for Easy only.

## MCP tools (`src/mcp.ts`)

- `list_decks`, `create_deck(name, default_directions?)`
- `add_words(deck, words[{kanji?, kana, meaning, notes?, tags?, directions?, extra?}])`: returns created and deduplicated items
- `add_basic(deck, cards[{front, back, reversible?, notes?, tags?}])`
- `update_note(id, fields)`, `delete_note(id)`, `set_directions(note_id, enable[], disable[])`
- `search_notes(query?, deck?, tag?, limit)`: substring match on kanji/kana/meaning/front/back
- `get_due(deck?, tag?, directions?, limit)`: grouped as described above
- `rate(reviews[{card_id, rating: again|hard|good|easy, reviewed_at?, source?, answer?}])`
- `stats(deck?)`: due counts and retention **per direction** (e.g. "reads kanji well, weak at producing"), plus hardest notes by lapses
- `note_history(note_id)`: reviews per direction

## Auth (`src/auth/authorize.ts`, `src/index.ts`)

- `OAuthProvider` (workers-oauth-provider) makes the Worker its own OAuth server, with DCR and CIMD so claude.ai can register itself. `/mcp` is protected.
- `/authorize` is a single page. It shows which app is asking and where the tokens go (MCP consent requirements), and takes email + password. The consent handle is bound to the browser by a cookie. A wrong password re-issues a fresh handle. Failed logins are counted in D1, with an atomic upsert per email+IP (10) and per IP (30), over 15-minute windows.
- props `{userId}` reach the MCP layer, and `Store` scopes every query by it.
- MCP: stateless `createMcpHandler` from `agents/mcp/server` with `@modelcontextprotocol/server` v2. `McpAgent` is deprecated and we don't need sessions or Durable Objects.
- No secrets needed. KV binding `OAUTH_KV`. Var `MCP_RESOURCE` = the exact public `/mcp` URL.

## Layout

```
package.json, tsconfig.json, wrangler.jsonc, vitest.config.ts
migrations/0001_init.sql
src/index.ts            OAuthProvider wiring
src/auth/authorize.ts   login + consent page
src/auth/password.ts    PBKDF2 hashing
scripts/add-user.ts     create a login (prints wrangler command)
src/mcp.ts              MCP tool definitions (zod)
src/model/directions.ts direction rules, prompt grouping
src/model/scheduler.ts  ts-fsrs wrapper, incremental + replay
src/db/store.ts         D1 queries (all user-scoped)
scripts/import-kuliko.ts
test/*.test.ts
```

## Kuliko import (`scripts/import-kuliko.ts`)

I already have all 292 cards from the Kuliko connector as JSON. The script has two steps:

1. **Classify** the cards into a reviewable `import.json`:
   - "Read: X" → "kana: meaning" becomes a word with kanji.
   - "Say in Japanese: <short gloss>" → a single-word answer (optional `(漢字)`) becomes a word.
   - Everything else (sentences, "What does this mean?", grammar) becomes `basic`.
   - Kuliko tags (lesson-N, kanji-reading) are kept, and `external_id` = kuliko id.
2. **Load** the reviewed file through `wrangler d1 execute` (generated SQL).
   - Duplicates such as 友達 coming from two sources are merged.
   - Scheduling starts fresh: only 19 cards were ever reviewed, and they don't map cleanly to one direction.

## Setup prerequisites

- Development happens in the Linux VM. Node 22 is installed under `~/.local` and tests/`wrangler dev` run there.
- Cloudflare-facing wrangler commands are run **by you, outside the VM**:
  - `wrangler login`
  - `wrangler d1 create flash-mcp`, then put the database id in `wrangler.jsonc`
  - `wrangler kv namespace create OAUTH_KV`, then put the id in `wrangler.jsonc`
  - `wrangler d1 migrations apply flash-mcp --remote`
  - `wrangler deploy`
  - The exact list lives in `README.md`.

## Verification

- `vitest` (with `@cloudflare/vitest-pool-workers`) covers:
  - direction generation (kanji and kanji-less words, enable/disable, adding kanji later)
  - prompt grouping
  - backdated rating replay giving the same state as in-order rating
  - user isolation
- `wrangler dev` plus MCP Inspector against `http://localhost:8788/mcp`: log in, add 犬, get_due, rate kana and meaning separately, check stats.
- `wrangler deploy`, add the connector in claude.ai (Settings → Connectors → Add custom connector → `https://<worker>.workers.dev/mcp`), then run a short quiz in chat that ends with ratings being written.
- Run the import on the live D1 and check that the counts match (words vs basic).

## Teaching-agent features

The main client is Claude acting as a Japanese teacher: one call opens a session, one closes it.

- `session_start(decks?, kind?, since?, tz?)` creates a `study_sessions` row (migration `0003_study_sessions.sql`) and returns per deck: due counts per direction, cards rated again/hard since `since` (default: `ended_at` of the last ended session, else 7 days ago), up to 15 hardest notes, reviews since by source, plus the first due prompts.
- `session_end(session_id, reviews[], add_words?, add_basic?, deck?, tz?)` writes everything in **one** `db.batch`. Reviews name a card by `card_id` or by content (`{kanji?, kana, direction}` / `{front}`), matched after NFKC+trim (`src/model/match.ts`): kanji+kana exact; kana alone → the kana-only note, else the single note with that kana, else narrowed by meaning, else ambiguous. Unknown words with a meaning are created (deck defaults + the reviewed direction). Validation errors abort the whole call; ambiguous/unmatched/not-applicable entries are skipped and returned in `problems` with candidates. `Store.planRatings` is the shared core of `rate` and `session_end` (per-card time order, replay for backdated reviews) and only produces writes.
- A deck in a review entry (or lookup) only narrows: if nothing matches in that deck, matching is retried across all decks (`deck_mismatch` reported); before creating a note, existence is checked per user like the unique index, so a wrong deck never re-creates a word.
- `session_end` closes the session as the first statement of its batch, followed by a guard that re-inserts the session's primary key when `changes() = 0`: a concurrent or retried call fails the whole batch ("already ended") instead of duplicating reviews.
- Writes are set-based (`src/db/writes.ts`): notes, cards, tags, review_log rows and card states are each one `INSERT/UPDATE ... FROM json_each(?)` statement (chunked at 500 rows / ~900 KB of JSON; text fields are capped at 2000 chars, extra at 4000), so the statement count doesn't grow with rows (D1: 100 bound params per statement, queries per invocation are limited). `add_words`, `add_basic`, `bulk_import` (≤1000 rows, JSON or CSV), `update_notes` and `lookup` (≤500 words, 2 queries) use it.
- `get_due ask_mode`: `grouped` (default), `same_script` (never mix a kana/kanji answer with a meaning answer; prompts sharing the shown face are returned together), `single`. `include_not_due` practices ahead.
- Counts reconcile: get_due reports `held_back` (due cards held back by the sibling gap, with `until`); `due_review_cards + held_back.due_review_cards` = session_start's `due_reviews` (= `available_now + held_back`). `returned_cards` = cards in the returned prompts (limit/new_limit cut the rest).
- Meaning answers: `accept` holds the whole meaning plus each part split on `,`/`;` (and without parentheticals), plus `alt_meanings`. kanji>kana prompts carry `accept_with_warning: [kanji]` (IME output).
- Hardest notes (stats, session_start) only list struggling notes: lapses > 0, rated again/hard in the window, or reps >= 2 with stability < 1 day; may be empty.
- Review flags (migration `0004_review_flags.sql`): `verified: false` (correct but unverifiable IME kanji) schedules normally and is counted apart in stats; `early: true` (volunteered answer to a card not asked) is logged with `affects_schedule = 0`, never changes the schedule and is skipped by replay. Both are returned in note_history.
- `SERVER_VERSION` (src/mcp.ts, also the McpServer version) is returned by session_start; bump it whenever tools change. claude.ai caches tools/list and the stateless server can't push list_changed, so the instructions tell Claude to ask for a reconnect when it changes.
- Trap notes: `notes.trap` column; get_due items carry `after_answer: {trap, notes}` to show only after the answer.
- Decks: `update_deck(default_directions, apply_to_existing)` reconciles existing word notes (suspend, never delete).
- Tags merge on update (`replace_tags`, `remove_tags`); `add_words on_conflict: "update"` upserts (extra merged with json_patch, schedule kept).
- `delete_note(note_ids, confirm: true)` reports what was deleted.
- Times: the MCP layer adds `<field>_local` ("2026-11-20 15:04 (Europe/Paris)") next to every ISO timestamp; tz param, default `DEFAULT_TZ` var or Europe/Paris. `reviewed_at`/`since` accept ISO with offset or local "YYYY-MM-DD HH:mm".

## Out of scope (later)

Review web UI, audio/sound directions, kanji-component (single-character) tracking, soft coupling between sibling directions (beyond Easy pushing siblings, see Scheduling).

### TBD: listening ("audio") face (idea, 2026-11-29, owner)

Scope (owner): mainly **graded by the teaching agent** in voice lessons. The point is to let the agent track listening, not to build an audio player. The UI may skip these cards, so no TTS in the UI is required.

Can the learner understand a word **by ear**? None of today's faces measures that: kana>meaning measures reading kana, not hearing it.

- **What it would be.** A fourth face, `audio`: the word's reading spoken by the teaching agent's text-to-speech (voice lessons) or by the browser's `speechSynthesis` in the UI. No audio files are stored: the reading (kana / German lemma with article / English word) is the source.
- **Candidate directions.**
  - `audio>meaning`: listening comprehension, the main one.
  - Maybe `audio>kana` / `audio>de`: dictation, i.e. spelling what you heard.
  - Production stays `meaning>kana`. In voice lessons it is already spoken production, so no new direction is needed there.
- **Where it can be asked.**
  - Only where sound is available: `get_due` with `kind: voice` (the agent speaks; UI playback is optional and can come later). Text sessions and the UI must skip these cards, not hold them back as due.
  - Off by default; enabled per deck through `default_directions`, like the other optional directions.
- **Today's voice reviews are partly this already.** When the teacher says a word aloud and the learner gives its meaning, it is logged as kana>meaning but is really audio>meaning. Decide whether voice-session reviews of kana>meaning should be logged as audio>meaning once the face exists. That would make kana>meaning purely about reading.
- **Japanese pitfalls.**
  - Homophones (かみ: 紙 / 髪 / 神). Any meaning of a homophone counts as correct, or the teacher says the word inside a short phrase. The prompt needs an "accept any homophone" list built from notes sharing the kana.
  - Pitch accent and TTS quality vary, so ratings stay coarse.
- **German / English.** German: the article is heard, so it can be a part, as in meaning>de. English: homophones (their / there) as in Japanese; IPA is already stored.
- **Open.**
  - Is it a separate card, or a "heard" flag on reviews, used only in stats?
  - A separate card is more honest: reading and hearing really are separate skills that drift apart. But it adds about 25% more cards per word, so it should be opt-in.
  - How it interacts with the daily new-card budget.

### Teacher feedback round 3

- `held_back.cards` (get_due, session_start's due) lists only held-back due reviews; held-back new cards are only counted in `held_back.new_cards`. Counts still reconcile (due_reviews = available_now + held_back).
- `server_version` = `${SERVER_DATE}+${tools_hash}`; `tools_hash` = first 12 hex of sha-256 over tool names, descriptions, annotations and input JSON schemas (computed once per isolate from a probe server, `src/mcp.ts`). session_start returns both; the instructions tell the agent to ask for a connector reconnect when it changes (no tools/list_changed in a stateless server).
- Unclosed sessions (migration `0005_session_closed_by.sql`, `study_sessions.closed_by`): session_start auto-closes the user's open sessions older than 12 h (`ended_at` = last review logged with that session_id, else `started_at`; `closed_by = 'auto'`) and returns `open_sessions` (younger than 12 h, excluding the new one). `since` default = latest `ended_at` of any closed session. session_end accepts an auto-closed session once (sets `closed_by = 'session_end'`); the single-shot guard rejects a second call.
- Meaning accept list: alt_meanings get the same normalisation as the main meaning (split on , ; and strip parentheticals, no un-stripped whole); entries with a parenthetical containing kana/kanji are never emitted (DB data untouched).

### Teacher feedback round 4 (migration `0006_grading_furigana.sql`)

- Grade later: `pending_answers` (card, answer, answered_at, graded_at, review_id). A card with an ungraded answer is excluded from get_due and from every due count (listDecks, session_start); session_start reports `pending_grading` (total and per deck), `get_pending_grading` lists them. The latest scheduling review of such a card in rate/session_end grades it; its reviewed_at/answer/source default to the waiting answer's. `review_log.feedback` (+ `feedback_seen_at`) carries teacher feedback: get_due items show it in `after_answer.feedback`, the UI has a feedback inbox (`#/feedback`).
- Furigana (`src/model/furigana.ts`): `{base|reading}` or bare `{漢字}` (only spans containing a kanji, so literal `{noun}` stays text). Resolved at write time (add_words/add_basic/bulk_import/update_note(s)/session_end) against word notes whose kanji face equals the base (exactly one → reading written in; else kept bare + `furigana_problems`; words added in the same call count). Rendering: `display` and `ruby` per marked-up field in get_due / get_pending_grading; a reading is hidden when some word note with that kanji has kanji>kana in state review with stability ≥ `user_settings.furigana_known_days` (default 7). accept lists and basic-note dedupe/matching use the text without markup; the all-kana reading is accepted too. The word kanji face itself is never marked up (its reading is the kana face).
- `on_conflict: "merge"`: exact kanji+kana match, or for kana-only input the single note with that kana (lookup rule) → switch on the given directions (else the target deck's defaults), merge tags, fill empty notes/trap; several matches → `ambiguous` with candidates.
- bulk_import rows: `directions`, `accept` (basic → extra.alt_backs), `schedule` (imported FSRS state; stored in `cards.initial_state`, replays start from it and skip reviews older than its last_review). `set_schedule` does the same for existing cards (`discard_existing_reviews` marks earlier placeholder reviews affects_schedule = 0).
- Fixes: `interval_days` = next_due − the card's last scheduling review (was − now). `enabled_directions` in note output lists only directions the faces allow; the rest are in `waiting_for_face` (stored intent unchanged, so adding kanji later still creates the cards).
- Sessions: the unexplained "already ended" was most likely a retried session_end (the first one committed, its response was lost). session_end now stores a hash of the request: an identical retry returns `duplicate_request: true` and writes nothing; a different call on an ended session errors with `ended_by`/`ended_reason` and what was saved, or applies with `append: true` (exact duplicate reviews skipped). session_start lists `recently_closed_sessions` (24 h) with ended_by/ended_reason. The close guard is now optimistic (the session row must still be as read).
- UI: header is tabs + ⚙; deck, question mode (ask_mode), practice, furigana threshold and account moved to `#/settings`. Review shows ruby + a per-card ふりがな toggle, the trap, last teacher feedback, and "Grade later" (prominent and preselected for unmatched basic answers; key 5).

## Multi-language support (phase 1 built)

Goal: German decks first (from a German-teaching agent's handoff: move ~87 Kuliko German cards plus lesson words into a `German` deck), designed so English (for non-native learners) and Modern Standard Arabic can follow. Originally framed with the hard constraint that Japanese output and old tool calls stay unchanged. **Relaxed 2026-11-21: not production-ready, breaking changes are OK** (tool schemas, paths, output shape; claude.ai just reconnects). Still required: **no loss of existing cards or review history**. Golden tests of Japanese output stay useful to catch _accidental_ changes, but intentional ones are fine.

### Revision (2026-11-21): German gets its own tables. Preferred route

Owner: "we can make a new German specific DB … or a german specific table". Both remove most constraints below (no CHECK widening, no shared unique index, no `kana`→`word` aliasing). The three ways to store it:

|                                           | A. German tables in the same D1 (**recommended**)                                   | B. Separate D1 `flash-mcp-de`                         | C. Detail table on shared `notes`                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Shape                                     | `de_notes`, `de_cards`, `de_review_log`, `de_pending_answers` next to the ja tables | the same tables in a second database                  | `de_word_details(note_id PK → notes, article, plural, pos, …)`; cards/review_log shared |
| Japanese tables touched                   | no                                                                                  | no                                                    | yes: identity index and lang column; directions stored as `kana>meaning` with aliasing  |
| FK to `users`, cascades on account delete | yes                                                                                 | no (cross-DB)                                         | yes                                                                                     |
| Ops                                       | one binding, one migration chain, one deploy                                        | a second binding, migrations dir and `--remote` apply | one                                                                                     |
| Code cost                                 | store core extraction (below)                                                       | same, plus routing between two DBs                    | lowest: branches in the existing Store                                                  |
| Risk to Japanese                          | none (separate tables)                                                              | none                                                  | moderate (shared queries change)                                                        |

**A** gets B's isolation without its ops cost. **C** is the quick option if we want German this week and accept touching shared code paths. `study_sessions` and `user_settings` can be shared with a `language` column on sessions, since they have no FK to cards. Everything else is per language.

**Decision (2026-11-21): one connector per language, same worker.** Each teacher's claude.ai Project enables only its own language's connector, so it gets small, exact tool schemas and instructions, and releases (`tools_hash`) are independent per language. Same login, D1 and deploy for all of them.

**OAuth routing (checked in `@cloudflare/workers-oauth-provider` 1.2.4):**

- Replace `apiRoute`/`apiHandler` with `apiHandlers: {"/mcp": jaHandler, "/mcp/de": deHandler}`. Routing is longest-match (`dist` ~line 3289), so `/mcp/de` doesn't fall into the Japanese handler.
- In legacy (non-role-based) mode, every handler shares the one `resourceMetadata.resource`, and each route must be that path or a descendant of it (`assertRouteCoveredByResource`). Keeping the resource at `…/mcp` and putting languages under it (**`/mcp/<lang>`**, not `/<lang>/mcp`) therefore needs no change to `MCP_RESOURCE`.
- Consequence: tokens have audience `…/mcp` and are valid on every language path. That's acceptable: same user, same data owner, and each handler still scopes by `userId`.
- **To verify with a real connector before building on it:** claude.ai connecting to `…/mcp/de` gets the protected-resource metadata saying `resource: …/mcp`. If claude.ai insists that the resource equal the URL it connects to, switch to role-based mode (`authorizationServer.resources: ["…/mcp", "…/mcp/de"]`, one resource per language). That would change the index.ts setup and needs a check that existing Japanese tokens survive (`legacyGrantResource`). This is the first task of phase 1: a stub `/mcp/de` handler (`list_decks` only), deploy, connect from claude.ai.
- **Paths (2026-11-21, owner): every language gets its own subpath: `/mcp/ja`, `/mcp/de`, later `/mcp/en`, `/mcp/ar`.** The OAuth resource stays `…/mcp` (the parent), so `MCP_RESOURCE` and the token audience don't change; every subpath is a descendant and is covered. Migration of the live Japanese connector:
  - flash-mcp is **not production-ready, so breaking changes are fine** (owner, 2026-11-21): no alias. Ship `apiHandlers: {"/mcp/ja": ja, "/mcp/de": de}`; bare `/mcp` returns 404 (optionally a JSON hint listing the language paths), and the Japanese connector is re-added on claude.ai with `…/mcp/ja`.
  - Also update: README connector URLs (lines 55, 73, 88, 93), the `index.ts` startup error text, `test/e2e.test.ts` (calls `/mcp`; add `/mcp/ja` and `/mcp/de` cases plus "unauthenticated `/mcp/de` gets a 401 pointing at the same resource metadata"). `.dev.vars.example` and `wrangler.example.jsonc` keep `…/mcp` as the resource.
  - The claude.ai resource check (above) now applies to `/mcp/ja` too: test it with the stub before moving the Japanese connector.
- Code layout: `src/mcp.ts` stays the Japanese server; `src/mcp-de.ts` builds the German server (its own tool schemas, INSTRUCTIONS and `tools_hash`/`server_version`); `src/index.ts` maps `/mcp/ja` (+ the `/mcp` alias) to `buildServer` and `/mcp/de` to `buildServerDe`.

Details of the German schema (they apply to A and B; for A, read "`de_` tables in `DB`" wherever it says `DB_DE`):

- **New D1 `flash-mcp-de`** (binding `DB_DE`) with its own `migrations-de/`. German-native schema, no Japanese columns:
  - `decks` (+ `settings` JSON: spelling strict|lenient, default directions).
  - `notes`: `type CHECK IN ('word','basic')`; word columns `lemma NOT NULL, article CHECK IN ('der','die','das') NULL, plural, pos CHECK IN ('noun','verb','adj','adv','phrase',…), verb_forms, separable, meaning`; basic `front, back`; plus `notes, trap, extra` (alt_meanings, example), `external_id`. Unique `(user_id, COALESCE(article,''), lemma_fold)` (keeps der See / die See apart); index on `lemma_fold` for lookup (casefold + ä/ö/ü/ß folding).
  - `cards.direction CHECK IN ('de>meaning','meaning>de','front>back','back>front')`. Readable names that say what is asked.
  - `review_log` with `parts` JSON from the start; `study_sessions`, `pending_answers`, `user_settings` copied from the ja schema.
  - `user_id` without a foreign key (users stay in the main DB; D1 has no cross-database FK). The Kuliko/doc import goes straight into this DB.
- **Japanese DB, schema, tools, INSTRUCTIONS and `tools_hash` are untouched.** That's the strongest possible "Japanese behaves exactly as before" guarantee.
- **Separate MCP endpoint** `/mcp/de` (see the decision above) with its own tool set and German-only INSTRUCTIONS (no romaji/IME/furigana text, German rules inline), added on claude.ai as a second connector ("flash German"). Each teacher only sees its language's tools, so no extra schema tokens and no language branches in tool descriptions. Auth stays shared: same login, same `users` table in `DB`, same OAuth KV.
  - Routing is settled in the decision above (`apiHandlers`, `/mcp/de` under the existing resource).
- **Code sharing is the real cost.** `src/db/store.ts` (~2,600 lines) is written against kanji/kana columns. Plan:
  - **Phase 0**: extract the language-neutral core from store.ts: FSRS/replay (`planRatings`), sessions (start/end, idempotency, auto-close), pending grading, held_back/sibling gap, set-based writes, time/tz output. It's parameterised by a small per-language adapter: note columns, directions, `parseWord`, identity key, `acceptedAnswers`, `answerParts`, prompt faces, `checkAnswer`. The ja adapter is today's code, guarded by **golden snapshot tests written first**.
  - **Phase 1**: the German adapter + `migrations-de/` + `src/mcp-de.ts` (tool schemas with `lemma/article/plural/pos/...` as real fields and German INSTRUCTIONS) + the import script. Everything else in this section (partial grading = hard, ae/oe/ue/ss folding, Kölner Phonetik lenient mode, voice judging by Claude, fuzzy-but-never-silent content matching) still applies as written, minus the `kana`-slot aliasing and `language_notes`.
  - Alternative if the extraction proves too big: fork store.ts into `store-de.ts`. Faster now, but two copies of session/FSRS logic to keep in sync; not recommended.
- **English / Arabic later**: same pattern, one DB + endpoint + adapter each (e.g. Arabic columns `word_vocalised, word_bare, root, pattern, gender, plural, verb_form`). Alternatively, the German DB schema is made generic later if per-language DBs multiply. Decide when English starts.
- Trade-off accepted: no cross-language session_start or stats (each connector reports its own language). Fine for separate teachers.

The analysis below (written for the shared-DB design) stays for reference; where it conflicts with this revision, the revision wins.

### Constraints found in the code

- `notes.type CHECK IN ('word','basic')` and `cards.direction CHECK` (8 directions) in `0001_init.sql`. Widening a CHECK means rebuilding the table, and `review_log.card_id` / `pending_answers.card_id` are `ON DELETE CASCADE`, so a botched `cards` rebuild deletes review history. **Avoid table rebuilds.**
- `notes_word_unique (user_id, COALESCE(kanji,''), kana) WHERE type='word'` is global per user: "Gift" (de) would collide with "gift" (en), and der See / die See with each other. It's only an index, so it's cheap to replace.
- The Japanese rules are keyed on **face names**, not language: `acceptedAnswers` (`src/model/directions.ts`), `checkAnswer` (`src/model/grading.ts`: the romaji path fires for any Latin answer on a `kana` face), `NoteIndex` keyed on `kana` (`src/model/match.ts`), `wordKey` (`src/db/store.ts:240`), the INSTRUCTIONS text, and UI labels (`src/ui/app.html:343-365`, keyboard hint ~560).
- The MCP path doesn't grade (Claude judges from `accept`); only the web UI calls `checkAnswer`.

### Recommended design: generic word note + per-language profile + `grammar` JSON

- **Keep one `word` type and the 3 storage slots**, read generically: `kana` = primary form (required, matched on), `kanji` = optional secondary written form, `meaning` = gloss. German stores the lemma in the primary slot. Arabic: vocalised form primary, bare (unvocalised) form secondary, so the existing `kanji>kana` direction becomes "read without harakat". English: spelling primary, optional IPA secondary.
- **Public face names are per language**: a profile maps `word` → `kana` slot. Clients of a `de` deck see `word>meaning` / `meaning>word` and never "kana". Directions are stored as `kana>meaning` / `meaning>kana`, so there's no CHECK change, and FSRS, replay, sibling gap, held_back and pending grading work as they are.
- **`src/lang/{index,ja,de}.ts` profile**: faces map, directions + defaults, `grammarSchema` (zod), `parseInput` ("der Kuchen, die Kuchen" → word/article/plural), `formKey` (uniqueness), `matchKey` (lookup folding), `renderFace` ("der Schlüssel"), `acceptedAnswers`, `answerParts`, `checkAnswer`, `notes` (rules text for Claude), UI labels, script lang/dir. The **ja profile wraps today's functions unchanged**.
- Language-specific fields go in a new `notes.grammar` JSON column, not in `extra` (`update_note.extra` replaces the whole object, so an edit could wipe the article). German: article, plural, pos, verb_forms, separable. Later: en particle/verb_forms; ar root, pattern, gender, broken plural, verb_form I–X.

### Migration `0007_languages.sql` (additive only)

```sql
ALTER TABLE decks ADD COLUMN language TEXT NOT NULL DEFAULT 'ja';
ALTER TABLE decks ADD COLUMN settings TEXT;      -- JSON: spelling strict|lenient, meaning_language, …
ALTER TABLE notes ADD COLUMN lang TEXT NOT NULL DEFAULT 'ja';  -- copied from deck; cross-language moves rejected
ALTER TABLE notes ADD COLUMN grammar TEXT;
ALTER TABLE notes ADD COLUMN form_key TEXT;      -- NULL for ja
ALTER TABLE notes ADD COLUMN match_key TEXT;     -- NULL for ja
DROP INDEX notes_word_unique;
CREATE UNIQUE INDEX notes_word_unique ON notes(user_id, COALESCE(kanji,''), kana) WHERE type='word' AND lang='ja';
CREATE UNIQUE INDEX notes_word_form_unique ON notes(user_id, lang, form_key) WHERE type='word' AND lang<>'ja';
CREATE INDEX notes_match ON notes(user_id, lang, match_key) WHERE match_key IS NOT NULL;
ALTER TABLE review_log ADD COLUMN parts TEXT;    -- {"word":true,"article":false}
```

Uniqueness: de `article|fold(lemma)` (keeps der See / die See and das Essen / essen apart); en spelling (+ optional sense); ar normalised vocalised form. `match_key` (de casefold + umlaut fold; ar consonantal skeleton) is used only for lookup, and several hits go to the existing "narrow by meaning, else ambiguous" rule. `uniqueMessage` (store.ts:2555) learns the new index name.

### Tool surface: optional fields only, no new tools

- `create_deck`/`update_deck`: `language` (enum, default `ja`) and `settings`. `language` is frozen once the deck has word notes. `list_decks` and session_start decks show `language`.
- `add_words`, session_end.add_words, bulk_import rows, update_note(s): `kana` becomes schema-optional (the store still requires it for ja), and new fields `word` and `grammar {article, plural, pos, verb_forms, separable}` are added. CSV gets flat columns `word,article,plural,pos,verb_forms,separable`.
- The direction enum gains `word>meaning` and `meaning>word` once, shared by all non-ja languages.
- session_end reviews and lookup: `word` and `article` to identify a card; `parts` on reviews (`{article:false}`) → `review_log.parts`.
- get_due: de items return faces `{word, meaning}`, and a noun's `meaning>word` ask carries `parts` (article / word / plural with their own accept lists). The response adds a top-level `language_notes: {de: "…"}` only when non-ja items are present, so **Japanese output stays byte-identical**.
- INSTRUCTIONS: the opening changes to "Japanese and German". The current Japanese paragraphs move word for word under "Japanese decks (language ja)", plus one paragraph: "other languages: follow `language_notes` from get_due". Per-language rules travel with the data, so a new language costs no schema or instruction tokens until it's used.
- Rejected alternatives: per-language note types (`de_word`: CHECK rebuild, a branch at every `type==='word'`) and `add_de_words`-style tools or language-tagged unions (they roughly double schema tokens per language, and the LLM picks the wrong branch).

### Partial grading

One card, one rating. The article and plural are **parts** of the `meaning>word` card, not separate cards. Word wrong → again. Word right but article or plural wrong or missing → **hard** (a pass in FSRS: no lapse, slower growth). All right → good/easy. A plural of "–" accepts "kein Plural" or "–"; a plural that isn't stored isn't asked. The UI already maps `close` → hard (`app.html:587-589`); the de verdict returns `close:true, parts:{article:false}`. `review_log.parts` makes "article accuracy" available later in stats and struggled_since without extra cards.

### Fuzzy and speech-to-text matching

- Typed answers (UI, server side in `profile.checkAnswer`): NFC, lowercase (capitalisation never graded), fold ä/ö/ü/ß ↔ ae/oe/ue/ss with a one-line warning (same pattern as romaji), and ignore spaces and hyphens in compounds. A `spelling: lenient` deck setting adds ≤1–2 edits **plus** the same Kölner Phonetik code → correct with a warning; strict mode → `close` → hard.
- Voice: Claude judges what it heard (`language_notes`: spelling, capitals and umlauts in the transcript don't matter; article and plural do). Server side, session_end and lookup try the exact folded `match_key`, then the phonetic key, and a phonetic-only hit is returned as `fuzzy:true`, never silently, so a mangled transcript doesn't create duplicates.

### Phases

0. **Profile seam, no behaviour change** (~300 lines): add `src/lang/` with the ja profile and route store, api and mcp through `profileFor(lang)`. Before touching anything, add **golden snapshot tests** of Japanese get_due / session_start / lookup / session_end problems / checkAnswer. There are no such tests today, and the INSTRUCTIONS text isn't covered either.
1. **Minimal German** (~1,000–1,300 lines with tests): migration 0007, de profile (folding, input split, keys, parts), schema fields, face aliasing in every output, `language_notes`, the split INSTRUCTIONS, session_end matching by `{word, article?, direction}`, UI labels and `lang="de"` with no romaji/IME hints. Tests: folding table; wrong article → parts + hard; der See and die See both insert; no ja/de collision; `getDue(deDeck)` JSON has no "kana", "romaji" or "IME"; old `add_words {kanji,kana,meaning}` still parses; cross-language move rejected.
   - **Import** `scripts/import-kuliko-de.ts`: reuse `toSql`/`stableId` from `import-kuliko.ts` with a new German classifier. Kuliko schedules map onto `word>meaning` (bulk_import `schedule`); `meaning>word` is switched on as new via merge. Shaky items become traps (immer, will, bekommen, glücklich, mein Freund). 18/21 Nov doc words go through `bulk_import`. Kuliko is never modified.
   - 1b (~300 lines): Kölner Phonetik + lenient setting, `parts` in stats, per-direction schedules in bulk_import.
2. **English** (~600 lines): spelling primary, opt-in IPA secondary; phrasal verbs (`word: "give up"`, `grammar.particle`, accept "give it up"); irregular verb forms graded as parts; gloss normaliser by `meaning_language` (e.g. French: strip le/la/les/un/une/se), since today's `normalizeMeaning` is English-only.
3. **Arabic** (~1,000 lines): normaliser (strip tashkeel U+064B–U+0652, U+0670 and tatweel; fold أ إ آ ٱ → ا, ى/ي, final ة/ه with warnings; ؤ/ئ → ء for matching only); answers with or without harakat unless `require_harakat`; transliteration input (ALA-LC, Buckwalter, chat alphabet 3/7/2) as the romaji analogue; bare>word reading direction; `show_harakat` fading like furigana; grammar root/pattern/gender/verb_form, broken plural as a part; UI `dir="rtl"`.

Risks: an output path that forgets aliasing and leaks "kana" (the no-"kana" test); the romaji path running on Latin answers if `api.ts` dispatch is missed; stale cached schemas on claude.ai (one hash bump plus the existing reconnect instruction); `search_notes` must also search `grammar`/`match_key`.

### Progress (2026-11-21)

- Done on branch `multi-language`: per-language routes (`/mcp/ja`, stub `/mcp/de`, bare `/mcp` 404); pure German logic in `src/lang/de/` (folding, entry parsing, parts grading, Kölner Phonetik); phase 0 store core (`src/db/schema.ts` `LanguageSchema`/`NoteAdapter`, `StoreCore`, golden tests; design in **`docs/store-core.md`**); review UI (session size, progress, Stop, summary, due forecast `/api/due_forecast`).
- Sessions: German shares `study_sessions` via a new `language` column (`sessionLanguage`), not a separate table.
- Next: phase 1 integration: `de_*` tables, German Store, full `/mcp/de` tools, import script.

### Phase 1 status (2026-11-21)

Done (branch of `multi-language`):

- `migrations/0007_german.sql` (additive): `de_decks`, `de_notes` (lemma, `lemma_fold`, `lemma_phon` = Kölner code, `form_key` = article|fold(lemma) with a unique index per user for words, article CHECK, plural, pos, verb_forms, separable, meaning, front/back, notes, trap, extra, external_id), `de_note_tags`, `de_cards` (direction CHECK de>meaning / meaning>de / front>back / back>front), `de_review_log` (+ `parts`), `de_pending_answers`; `study_sessions.language` (default 'ja'). Decks are a separate `de_decks` table because `LanguageTables` takes one decks table per language (shared decks would need a language filter in every core query).
- Core: `JA_SCHEMA.sessionLanguage = 'ja'`, `DE_SCHEMA` (sessions shared with language 'de'), `LanguageSchema.reviewParts` (Writes/planRatings/rate/reviewHistory carry `parts`). Japanese golden snapshots unchanged.
- `src/db/store-de.ts` (`StoreDe`): decks, add_words (raw teacher entries via parseGermanEntry; skip/update/merge; no article given → the single note with that lemma), add_basic, bulk_import (rows/CSV, `entry` column, schedule → recognition card only), lookup (folded lemma, then Kölner Phonetik + edit distance, `fuzzy: true`), search, update/delete, set_directions, get_due (faces `de`/`meaning`, `parts` on meaning>de nouns, `after_answer.full`), session_start/end (content reviews `{lemma, article?, direction, rating, parts?}`, unknown words created with meaning, fuzzy and article mismatches flagged), pending grading, note_history with parts. rate/stats/set_schedule from the core.
- `src/mcp-de.ts`: full German tool set and instructions (no Japanese wording; e2e checks tools/list).
- `scripts/import-kuliko-de.ts` (`npm run import:de`): Kuliko dump → bulk_import JSON for the German connector.

Gaps:

- Web UI / `/api/*` stay Japanese-only (German cards aren't served there).
- `scripts/data/german-21-nov.json` not written: the 21 Nov word table wasn't in the handoff. Send those words with add_words (raw entries are fine) or a small bulk_import.
- The Kuliko dump format has no known schedule field; the script maps `due`/`next_review(_at)` + `stability`/`last_review` when present, otherwise cards start new.
- No `spelling: lenient|strict` deck setting yet (Claude judges; checkAnswerDe is used by nothing server-side). No article-accuracy stats from `parts` yet (1b).
- Basic-note matching loads all of the user's German basic notes (fine for hundreds).

Deploy / import:

1. `npx wrangler d1 migrations apply flash-mcp --remote` (applies 0007; additive).
2. `npm run deploy`.
3. claude.ai → Settings → Connectors → add `https://<worker>/mcp/de` (same login) in the German teacher's Project; check the OAuth resource check with claude.ai on first connect.
4. Dump Kuliko German cards (Kuliko connector) to `import/kuliko-de-raw.json`, run `npm run import:de -- import/kuliko-de-raw.json import/german-bulk.json`, review the warnings, then have Claude call `bulk_import` on the German connector with the file's content (re-runnable: external_id + merge).

### Defaults taken for unanswered questions (2026-11-21, implementation started; overrule any)

0 → A (`de_*` tables in the same D1). 3 → extract a shared core from store.ts (golden tests first). 4 → production cards active, not suspended. 5 → lesson sentences as basic notes, phrases as words with pos phrase. 6 → wrong article = hard, logged in `parts`. 7 → ~~MCP-only in phase 1~~ answered 2026-11-22: web UI for German and English done (see below). 8 → kanji reading filter is separate work.

### Questions for the owner

0. **Storage**: German tables in the same D1 (A, recommended), a separate D1 (B), or a detail table on the shared notes (C, fastest, touches Japanese paths)?
1. ~~One connector or two?~~ Decided: one connector per language, same worker, `/mcp/de` (see above).
2. ~~Same worker or separate worker?~~ Same worker; `apiHandlers` supports it. Only the claude.ai resource check is still open (stub test).
3. **Code sharing**: OK to spend phase 0 extracting a shared core from store.ts (safer long term, golden tests first), rather than forking a German copy?
4. **Production cards**: the recommendation is _not_ to start suspended. Recognition (`de>meaning`) keeps its Kuliko schedule; `meaning>de` starts as new, limited by `new_limit`. Or recognition-only until speaking lessons start (or a later `unlock_production_after_days` setting)?
5. **Lesson sentences**: basic notes, German front → English back, with `accept` for alternative translations; fixed phrases (zu Hause) as words with `pos: phrase`. Agree?
6. **Wrong article = hard**, tracked in `review_log.parts`. Or should repeated article errors eventually get their own card?
7. ~~**Web UI** for German in phase 1, or MCP-only first?~~ Done 2026-11-22 (web UI section below).
8. **Kanji reading filter** (the teacher's earlier request): do it separately on the Japanese side, independent of this work?

### English (/mcp/en) status (2026-11-21)

For a French native learning English (meanings in French). Done on a branch of `multi-language`:

- **Shared word store**: `src/db/store-word.ts` (`WordStore` + `WordLang` adapter, documented in `docs/store-core.md`). StoreDe is now the German adapter (~200 lines); German tests and e2e unchanged and green, Japanese golden snapshots unchanged.
- `migrations/0008_english.sql` (additive): `en_decks`, `en_notes` (word, `word_fold` = matchKeyEn, `word_phon`, `form_key` = fold|pos unique per user for words, pos, ipa, verb_forms, particle, variants JSON, meaning (French), front/back, notes, trap, extra, external_id), `en_note_tags`, `en_cards` (en>meaning / meaning>en / front>back / back>front), `en_review_log` (+ parts), `en_pending_answers`. Sessions: `study_sessions.language = 'en'`.
- `src/db/store-en.ts` (`StoreEn`): raw teacher text via `parseEnglishEntry` ("go, went, gone", "give up (phrasal)", "colour (US color)", "record (n.)"); pos normalised (n./v./adj. → noun/verb/adjective) and part of the identity; UK/US spellings found by lookup/session_end and added to accept lists (primary spelling first); stored `variants` also matched; phonetic fallback `phoneticEn` (compact Metaphone) + edit distance, flagged fuzzy; meaning>en prompts of verbs with verb_forms carry parts word/past/participle; after_answer has full ("go, went, gone"), ipa, verb_forms.
- `src/mcp-en.ts` (`buildServerEn`): same tool set as /mcp/de with English fields; INSTRUCTIONS from `ENGLISH_RULES` + session workflow; own `TOOLS_HASH_EN` / `SERVER_VERSION_EN`. Route `/mcp/en`, listed in the bare `/mcp` 404 hint; README connector section.
- Tests: `test/english.test.ts` (phonetic key, decks, parsing, variants, record n./v., de/en isolation, bulk import, get_due wording, parts, sessions EN/DE/JA isolated, re-keying), e2e `/mcp/en` tools/list + add_words → session_start → session_end.

Gaps:

- Web UI / `/api/*` stay Japanese-only.
- `checkAnswerEn` is not used server side (Claude judges from accept/parts), same as German.
- No `spelling: strict|lenient` deck setting; no per-part stats from `parts` yet.
- Phrasal verb particle is stored but not graded separately (the whole "give up" is the word).

Deploy: `npx wrangler d1 migrations apply flash-mcp --remote` (applies 0008), `npm run deploy`, then add `https://<worker>/mcp/en` as a connector in the English teacher's claude.ai Project.

### Web UI for German and English (2026-11-22)

- API: `/api/<lang>/...` with lang `ja`, `de` or `en`; `/api/...` without a language stays Japanese. `/api/me` and `/api/languages` (notes and due cards per language) are language-neutral. Settings (furigana) are Japanese only.
- New store methods: `StoreCore.listTags`, `WordStore.checkAnswers` (strict spelling, per-part verdicts through a new `WordLang.check` hook) and `WordStore.feedbackInbox`.
- UI: a language switch in the header (short codes, only languages with notes, hidden during a review) and in Settings (all languages). The deck choice is stored per language. Faces, keyboard hints (DE/EN/FR), directions, the note edit form (German: article select, plural, verb forms, separable; English: pos, IPA, verb forms, particle, spellings) and stats follow the language.
- Part-graded answers show ✓/✗ per part (article/word/plural, word/past/participle); "almost" defaults to Hard, and the parts are logged with the rating.
- The first language on a new device is the one with the most due cards, so the fr/en user lands on English.
- Still open: a lenient spelling option; "Grade later" works but the teacher grades it over MCP only.

### UI design pass (2026-11-22, after a design review)

Done: home `#/` with one card per language, sorted by work to do ("Review N" / "Learn N new" start a session in one tap via `#/<lang>/review/start`; a user with one language skips the home page); session header keeps only Review and Stop; session top bar shows only progress; consistent counts (forecast "now" = what the review offers); forecast shows a week on phones; "Grade later" only on free answers or single-question cards; keyboard badge always a language code (あ for Japanese).

Not done yet (ideas from the review): highlight the differing letters between "you" and the answer; "next due in 3h" / "done today" on the home cards (needs a next_due field); one global "reviewed today" line; check that iOS raises the keyboard after Next (the focus happens after an await).

### Proposal: one-time exercises (not started, 2026-11-22; revised 2026-11-29)

Goal: fresh prompts from the teacher, answered once and graded later, so the learner produces language instead of reciting memorised sentences. Variation is the point: the same grammar point should come back in a new sentence each time.

History: on 2026-11-22 this was postponed. The teacher grades sentence work in conversation and nudges the word cards (`nudge_cards`: `later` = weight × a good review's gain, `sooner` = due now without a lapse). That stays; exercises build on it.

**Exercises (disposable prompts)**

- An exercise is:
  - a prompt ("Say in Japanese: I went to the station yesterday"; "Fill in: Ich fahre ___ dem Bus");
  - optional hints and model answers (with furigana for ja);
  - `targets`: the note ids it practises, either word notes or skill notes (below).
- No FSRS schedule of its own.
  - `max_shows` (default 1): after that many answers it leaves circulation automatically, with no delete needed.
  - `expires_at` (default 7 days) is the backstop.
  - Retired exercises are kept (prompt, answer, grade, feedback) as lesson history, never deleted.
- Storage: one shared `exercises` table with a `language` column, like study_sessions. Columns: prompt, hints, model_answers JSON, targets JSON, max_shows, shows, created_at, expires_at, retired_at, session_id. Answers go in their own table (several per exercise when max_shows > 1): answer, answered_at, graded_at, rating, feedback.
- MCP:
  - `add_exercises` (batch, also accepted inside session_end).
  - Answers show up in `get_pending_grading`.
  - `grade_exercises` takes a rating and feedback, plus optional per-target ratings, e.g. tense wrong but vocabulary fine.
- Grading moves the targets:
  - word targets get a nudge (good → `later`, wrong → `sooner`);
  - skill targets get a real scheduling review (source `exercise`). This is honest because each exercise is new, so it can't be recalled by heart.
- Refill loop: session_start reports `exercises: {open, answered_ungraded, retired_since}` and the skills due (below). The teacher grades, then writes fresh exercises for what's due or weak.
- UI:
  - "Exercises (3)" on the language card, or a few at the end of a session.
  - Free-text answer, always sent to the teacher.
  - A match with a model answer (span-by-span for ja) shows as correct straight away; the teacher sees it in a summary.

**Skill notes (grammar points that are never asked directly)**

Some things shouldn't be a flashcard because a fixed card gets memorised:

- the て-form, た-form, ～てから;
- dative after mit / aus / bei, two-way prepositions, Perfekt with sein vs haben;
- present perfect vs simple past, in / on / at.

They still need a memory schedule, to know _when_ to practise them again.

- New note type `skill`:
  - title ("te-form"), description and examples for the teacher;
  - optional link to the catalog of patterns from error analysis;
  - one card, direction `practice`, with a normal FSRS schedule.
- Never served as a prompt:
  - excluded from get_due, the UI review and the due counts;
  - visible in Cards (marked "practised through exercises") and in Stats.
- Its schedule moves only through exercise grades, teacher nudges (e.g. "used the te-form wrong in conversation" → `sooner`) and per-target ratings.
- session_start lists `skills_due`: skill notes whose practice card is due or weak, with recent mistakes. That's the teacher's cue for what to write exercises about.
- Word cards can still mention the skill (tags or notes), but the skill's own schedule lives only on the skill note.
- Error patterns (review_log.parts, the `patterns` block, e.g. article accuracy for de) could later suggest skills automatically, e.g. "article wrong 6 times on dative nouns".

**Open**

- Does `practice` need several directions per skill (recognise vs produce)? Probably not: the exercise prompt sets the direction.
- When max_shows > 1, should the UI show the same prompt again or a teacher-written variant? A variant is better, which means max_shows = 1 plus a refill.
- Phone answers for ja: span-by-span matching only works against model answers, so free variation always goes to the teacher. That's fine: the teacher is the grader.

### Deploy checklist (branch `multi-language`, prepared 2026-11-21)

`npm run check` is green locally (typecheck, ESLint, Prettier, knip, 242 tests). CI (`.github/workflows/ci.yml`) has not run yet; it runs on the first push.

1. Merge `multi-language` into `main` (or deploy from the branch).
2. `npx wrangler d1 migrations apply flash-mcp --remote`. Pending: `0007_german.sql`, `0008_english.sql`. Both are additive: new `de_*`/`en_*` tables plus one column, `study_sessions.language` (default `'ja'`). `test/migrations.test.ts` guards against destructive SQL.
3. `npm run deploy`.
4. claude.ai connectors (one per language, same login):
   - Japanese: re-add as `https://<worker>.workers.dev/mcp/ja`. **Bare `/mcp` now returns 404**, so the old connector stops working.
   - German: `…/mcp/de` in the German teacher's Project.
   - English (fr→en user): `…/mcp/en` in that user's Project.
   - **Check on the first connect** that claude.ai accepts the OAuth resource `…/mcp` (the parent path) for a `…/mcp/<lang>` connector. If it doesn't: switch `src/index.ts` to role-based `authorizationServer.resources` (one resource per language).
5. Second user: `npm run add-user -- them@example.com "Name"` (interactive password prompt; piped input doesn't work), then run the printed `wrangler d1 execute … --remote` command.
6. German import: `npm run import:de -- <kuliko-dump.json> import/german-bulk.json`, review the warnings, send it through `bulk_import` on the German connector, then `scripts/data/german-21-nov.json` the same way.
7. Smoke test per connector: `session_start` returns its own `server_version`; `list_decks`; one `get_due`.

### Brazilian Portuguese (/mcp/pt) status (2026-12-02)

For a French native learning Brazilian Portuguese (meanings in French), for a second user.

- `migrations/0018_portuguese.sql` (additive): `pt_*` tables shaped like `de_*` (lemma, article o/a/os/as, plural "os pães", pos, verb_forms, meaning in French; directions pt>meaning / meaning>pt). Sessions, nudges, seen marks: shared tables with language 'pt'.
- `src/lang/pt/`: folding (accents and case ignored in match and identity keys; the article keeps o avô / a avó apart), a small phonetic key, teacher-entry parsing ("o pão, os pães", "a flor, -es", "uma mesa", "fazer (fiz, feito)"), noun parts article / word / plural (plural only when the note has one), accents not graded but reported. French glosses reuse the English connector's checks.
- `src/db/store-pt.ts` (`StorePt`), `src/mcp-pt.ts` (own INSTRUCTIONS and tools hash), route `/mcp/pt`, web UI language "Português".

### Arabic (/mcp/ar) (in progress, 2026-12-02)

Modern Standard Arabic for an **English-speaking** learner (meanings in English). First slice built
on branch `worktree-agent-a42eb3ada05cebea1`, mirroring the Portuguese connector:

- `migrations/0021_arabic.sql` (additive): `ar_*` tables shaped like `pt_*` without an article:
  `lemma` (as the teacher wrote it, harakat optional), `lemma_fold`, `lemma_phon`, `form_key`, `pos`,
  `gender` (m / f), `plural` (often broken; "–" none), `present` (verbs), `root` ("ك ت ب"),
  `translit` ("kitāb"), `meaning` (English); `ar_decks.new_order` included. Directions ar>meaning /
  meaning>ar. Sessions, nudges, seen and teaching state: shared tables with language 'ar'.
- `src/lang/ar/`: folding (`matchKeyAr`: NFKC presentation forms, harakat / Quranic marks / tatweel /
  bidi marks removed, أ إ آ ٱ → ا, ؤ → و, ئ → ي, ة → ه, ى → ي, ی ک ە ہ → ي ك ه, Arabic-Indic and Persian
  digits → 0-9), `sameShapeAr` (harakat compatibility per letter; case endings and sukun ignored),
  a phonetic key (ص/ث→س, ض→د, ظ/ذ→ز, ط→ت, ح→ه, ق→ك, ع/ء→ا), `translitKey` (ā→a, ʿ/ʾ dropped,
  chat digits 3/7/2/5, al- dropped, e→i, o→u), entry parsing ("كِتَاب ج كُتُب", "كتاب، كتب",
  "كِتَاب (ج كُتُب)", "كَتَبَ، يَكْتُبُ (ك ت ب)", "كَتَبَ - يَكْتُبُ", "بَيْت (bayt, m)"), answers.
- `src/db/store-ar.ts` (`StoreAr`), `src/mcp-ar.ts` (same registrations in the same order as
  `src/mcp-pt.ts`; own INSTRUCTIONS / tools hash), route `/mcp/ar`, web API `/api/ar/...` (word stores
  now picked from an exhaustive map), UI language "العربية" (RTL, Arabic font stack, keyboard badge ع,
  edit form with gender / plural / present / root / translit), home-screen icon "ع".
- Shared changes: `WordLang.identity.qualified` + `differs` (store-word planWords / existingDeck);
  `writes.ts` patchNote qualifies note columns (json_each has a hidden `root` column that made
  `root` ambiguous); `meaningParts` exported from `src/model/directions.ts`.

Decisions taken (overrule any):

- **Identity** = pos + the word, harakat optional: a form without harakat (or partly vowelled) is the
  same word; contradicting harakat on a non-final letter make another word (عِلْم knowledge / عَلَم flag
  can both exist; a bare علم is then ambiguous unless pos / meaning narrow). Case endings and tanwin
  never matter. Gender is a plain attribute, not identity.
- **Grading** (`checkAnswerAr`, web UI; the MCP teacher judges from accept / parts): letters compared
  after folding; missing harakat are fine, contradicting harakat reported (`harakat: كِتَاب`), hamza /
  ة / ى / Persian-letter slips reported (`spelling: …`), a leading ال accepted (`without ال: …`); none
  of these lower the rating. Near misses (same phonetic key, edit distance 1, 2 from 8 letters) are
  close (Hard by default). Parts on meaning>ar: word + plural (when stored, not "–") or word + present
  (verbs with a present); a wrong part = hard.
- **Transliteration**: stored in `translit`, shown in after_answer and listed last in the ar accept list.
  A Latin-letter answer to meaning>ar is compared with it and is at best _close_ (Hard): it shows the
  word but not the script. Lookup / content matching does not use transliterations (the teacher writes
  Arabic script).
- No article column: ال is not stored in the lemma (lookup and answers accept it); words that start
  with ال by themselves (الآن, الذي) are stored as written.

Owner's answers (2026-12-02): the owner is the Arabic learner, a complete beginner who prefers the
teacher to decide the details; be lenient on diacritics in writing (as implemented: missing harakat are
fine, contradicting ones are only reported, never graded). Meanings stay in English for now.

Still open (the teacher may decide):

- Meaning language: English assumed. If the Arabic learner is French (see "source and target language
  as a pair"), the glosses and checks would switch to the French helpers used by en / pt (`meaningPartsFr`,
  `checkAnswerEn("meaning")`), a small change in `src/lang/ar/answers.ts` and the tool texts.
- Should a transliterated answer ever be "good" (a learner without an Arabic keyboard)? Today: hard.
- Should contradicting harakat lower good to hard (like German articles), or be graded as a part?
- Dual forms, verb forms (I–X) and the masdar are not modelled; add columns only if lessons need them.

Left to do:

- Deploy: `npx wrangler d1 migrations apply flash-mcp --remote` (0021), `npm run deploy`, then add
  `https://<worker>/mcp/ar` as a connector in the Arabic teacher's claude.ai Project.
- Check the RTL UI on a phone (review prompt, answer box with an Arabic keyboard, note list, edit form)
  and the home-screen icon; mixed Arabic / English lines in the card list.
- Maybe: search transliterations through the fold (a `variants`-style column), an Arabic stats view of
  plural / present parts, and a `teaching_export` for Arabic once that exists.
