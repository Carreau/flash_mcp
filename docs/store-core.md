# Store core / adapters

Phase 0 of multi-language support (see "Multi-language support" in `plan.md`).
The store is split into a language-neutral core and one store class per language.
Each language uses its own tables in the same D1.

```
src/db/schema.ts   LanguageSchema, LanguageTables, NoteAdapter, JA_SCHEMA
src/db/writes.ts   Writes<NI, NU>: set-based batch writer for one LanguageSchema
src/db/core.ts     StoreCore<D, NI, NU>: everything that doesn't depend on note faces
src/db/core/       its layers: base, notes, reviews, due, lessons (each uses only the ones before it)
src/db/store.ts    Store extends StoreCore: the Japanese store (unchanged public API)
src/db/store-word.ts WordStore extends StoreCore: shared store for word languages + WordLang adapter
src/db/store-de.ts StoreDe extends WordStore: the German adapter (de_* tables, DE_SCHEMA)
src/db/store-en.ts StoreEn extends WordStore: the English adapter (en_* tables, EN_SCHEMA)
src/db/store-pt.ts StorePt extends WordStore: the Brazilian Portuguese adapter (pt_* tables, PT_SCHEMA)
src/db/store-ar.ts StoreAr extends WordStore: the Modern Standard Arabic adapter (ar_* tables, AR_SCHEMA)
```

Japanese behaviour is pinned by `test/golden.test.ts` (snapshots in `test/__snapshots__/`).
`test/core.test.ts` runs the core against throwaway `xx_*` tables. It is the smallest
example of a second language.

## What is shared and what is per language

| Core (`StoreCore`)                                                                                                                                      | Language store (ja: `Store`)                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| FSRS planning and replay (`planRatings`), `rate`, `setSchedule`                                                                                         | note columns, parsing (`parseWord`), validation of directions                            |
| grade later (`gradeLater`, grading inside `planRatings`), `markFeedbackSeen`                                                                            | identity keys (`wordKey`, `basicKey`), `existingWords`, merge rules                      |
| decks: `listDecks`, `getDeck`, `loadDecks`, `deckResolver`, `insertDeck`, `updateDeck` (see "Shared with hooks")                                        | direction validation (`wordDirections`), default directions, `cardPlan`                  |
| due rows, sibling-gap hold-back, due counts (`loadDue`, `dueRowsQuery`, `dueCounts`, `dueSummaryQuery`, `latestFeedback`)                               | prompts and grouping (`groupPrompts`), `acceptedAnswers`, furigana                       |
| sessions: `openSession` (auto-close, open/recent, since, insert), `beginSessionEnd` (idempotent hash, append, guard), `savedReviewKeys`, `closeSession` | session_end content matching (`NoteIndex`), creating notes from reviews, `problems`      |
| `deckOverview` (session_start per-deck counts, struggled_since, hardest_notes, sources, pending)                                                        | `getDue`, `sessionStart`, `sessionEnd`, `lookup`, `noteHistory` composed from core parts |
| `stats`                                                                                                                                                 | notes CRUD, search, `pendingGrading`, `feedbackInbox`, settings                          |
| `cardsByIds`, `cardsOf`, `cardsOfNotes`, `cardSummaries`, `reviewHistory`                                                                               | `uniqueReason` for the language's identity index                                         |
| helpers: `iso`, `clean`, `parseJson`, `intervalDays`, `groupBy`, `dedupe`, `round2`, `stableJson`, `sha256Hex`, `endedBy`, `uniqueMessage`              |                                                                                          |

## The interface

```ts
interface LanguageTables {
  decks: string; notes: string; noteTags: string; cards: string;
  reviewLog: string; pendingAnswers: string; studySessions: string;
}
interface NoteAdapter {
  faceColumns: readonly string[];     // ja: kanji, kana, meaning, front, back
  summaryColumns: readonly string[];  // ja: kanji, kana, meaning, front
  summaryFaces(row: { type: string } & Record<string, unknown>): Record<string, unknown>;
  uniqueReason?(msg: string): string | null;
}
interface LanguageSchema {
  language: string;                   // "ja", "de"
  tables: LanguageTables;
  notes: NoteAdapter;
  sessionLanguage: string | null;     // value of study_sessions.language, or null = no filter
  reviewParts?: boolean;              // review log has a parts JSON column (de)
}

class StoreCore<D extends string, NI extends BaseNoteInsert, NU extends BaseNoteFieldUpdate> {
  constructor(db: D1Database, userId: string, clock: () => number, defaultTz: string, schema: LanguageSchema);
  // public tools
  listDecks(); rate(reviews, {tz}); gradeLater(items, {tz, source}); setSchedule(items, {tz});
  markFeedbackSeen(ids); stats({deck, days});
  // protected building blocks
  writes(now?): Writes<NI, NU>; commit(w); id(); tz(tz?);
  parseReviewTime(v, now, tz); parseSchedule(s, tz, what?);
  planRatings(w, entries: RatingEntry<D>[], {tz, context?}) → { final, entries, siblings };  // siblings: Easy pushes
  loadDue<F>(q: DueQuery<D> & {tz, new_today?, inbox_counts?}, now) → { settings, budget, due, unknownDecks, inbox };  // ONE batch
  dueRowsQuery<F>(q, now, slim?) → { stmts, finish(rs) → { gap, ahead, results, held } };  // rows carry F (face columns) + note_started
  newToday(now, tz) → NewToday; newTodayQuery(now, tz) → { stmts, finish(rs, settings) };  // daily new-note budget
  dueSummaryQuery(now?) → { stmts, finish(rs) → { due_reviews, new_cards } };  // home page counts, no note text
  pickDueNotes(results, {limit, new_limit, include_new}, budget, now) → { notes, newCardsAvailable };
  dueCounts(due, now, newCardsAvailable?); latestFeedback(cardIds); latestFeedbackQuery(cardIds);
  settingsStatement() / parseSettings(r); pendingScope(deck?); unseenFeedbackStatement();
  openSession({since, tz, kind, decks}, now) → { sessionId, since, sinceSource, openSessions, recentlyClosed };
  deckOverview(decks, since, now, defaultDirections);
  beginSessionEnd(sessionId, request, append) → { session, requestHash, appending, duplicate };
  savedReviewKeys(sessionId); closeSession(w, session, summary, requestHash, now);
  getDeck(name); loadDecks(); deckResolver(w, decks); cardsByIds/cardsOf/cardsOfNotes; cardSummaries; reviewHistory;
}
```

## Daily new-note budget and Easy sibling pushes (2026-11-29, issue #3)

Both live in the core, so every language behaves the same.

**Budget** (`newToday`, `pickDueNotes`, settings `getNewCardSettings` / `updateNewCardSettings`):

- Settings per user and language in `user_settings.settings.new_cards.<language>` =
  `{new_per_day, new_min}` (defaults 8 / 3; 0 <= new_min <= new_per_day <= 200). ja's `settings`
  tool takes them next to `furigana_known_days`; de / en got a `settings` tool with just these two.
- **Introduced today** = distinct notes whose first scheduling review (`affects_schedule = 1`, or
  a regraded row) falls on today's local date in the learner's tz, whatever the source (ui,
  lesson, chat, self). Words added in a lesson and quizzed therefore count. Early answers, nudges,
  seen marks and bulk imports write no such row and don't count. A sibling push (below) is a
  nudge, so it doesn't count either; the Easy review that caused it does.
- **Backlog**: due reviews now (all decks, held-back siblings included, cards waiting for grading
  excluded) > 2 x the typical daily load → budget = new_min (at least 1 unless new_per_day is 0),
  `reduced_by_backlog: true`. Typical daily load = scheduling reviews per studied local day over
  the 14 days before today, at least 10; 20 with no history.
- `remaining = max(0, budget - introduced)`. A "new note" for the budget is a note with no
  started card (`note_started` in `dueRows`); new cards of an already started note (a sibling
  direction was reviewed) are served like reviews and don't use the budget.
- `pickDueNotes`: new notes = the first `remaining` new notes (creation order), further capped by
  `new_limit`; none with `include_new: false`. Up to `min(remaining, new_min)` slots (at most half
  the batch) stay reserved for new notes when reviews would fill the batch, and the new notes are
  spread evenly among the due reviews (new note i after ceil((i+1) x reviews / (news+1)) reviews,
  so a review comes first). Practice-ahead reviews (not due yet) come last.
- get_due returns `new_today {introduced, budget, remaining, reduced_by_backlog?}`;
  `new_cards_available` counts the new cards askable today (within the budget). session_start
  returns `new_today` once at the top level (also in compact mode).

**Easy pushes siblings** (`planSiblingPushes`, called at the end of `planRatings`, so rate,
session_end and UI reviews all get it; `regradeReviews` undoes them):

- For each card whose latest scheduling review in the batch is a verified Easy (not early, not
  `verified: false`), the note's other cards are pushed at the Easy review's time with weight 0.5:
  a NEW sibling gets half of what an Easy would give it (stability and interval; it becomes a
  review card with reps 0, since a Good on a new card only starts the 10-minute learning steps); a
  started sibling whose stability is below half the Easy card's new stability gets the usual
  `later` (half of a Good's gain, never earlier than its due date).
- Skipped: suspended siblings, siblings rated in the same batch, siblings whose last_review is on
  or after the start of the Easy review's local day, siblings the teacher nudged later/sooner in
  the last 24 h. Cards created in the same session_end batch count as siblings. An explicit nudge
  in the same session_end on a pushed card is skipped.
- Each push is a `card_nudges` row: action `later`, weight 0.5, reason
  `sibling rated easy (<direction>)`, `review_id` = the Easy review, and its `event` (see below).
- Regrades follow: a review regraded TO easy pushes (as of its own time, same rules); one
  regraded AWAY from easy drops its pushes' events and replays those cards, logged as an `undo` nudge.
- Reported as `siblings_pushed` (rate: on the Easy entry; session_end: in summary; regrade:
  `siblings_pushed` / `siblings_restored`). Patterns count them as `sibling_later` /
  `sibling_undo`.

**Replay** (`replay` in src/model/scheduler.ts): a late or regraded review rebuilds the card from its
reviews and its nudges together, in time order. A nudge that changes the schedule stores what it did in
`card_nudges.event` (later, sooner, due, reset; migration `0024_nudge_events.sql`). `cards.initial_state` is
an imported schedule (bulk import, set_schedule), which replaces everything before it; nudges made before
0024 are part of it too.

## D1 round trips and rows read (2026-11-29)

Every `.first/.all/.run` outside `db.batch` is one round trip to D1; a `db.batch([...])` is one.
The Worker runs with smart placement (`"placement": { "mode": "smart" }` in `wrangler.jsonc`) so
it sits near D1 (WEUR) instead of near the caller (claude.ai's MCP servers, likely in the US).
Targets, guarded by `test/perf.test.ts` (auth is the first trip of every web request):

| Web request                       | Trips | How                                                                                                                                                                                                                                                        |
| --------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /due`                        | 3     | `loadDue`: settings + the 3 `newTodayQuery` counts + `dueRowsQuery` (+ recent sibling reviews) + unknown decks + `pending` / `unseen` (web only, `inbox_counts`) in one batch; then furigana + `latestFeedback` in one batch                               |
| `POST /rate`                      | 3     | `ratingReadQuery`: cards (all siblings when an Easy may push), waiting answers, 24 h nudges, existing `review_id`s in one batch → `planRatings({context})` → one write batch. A past `reviewed_at` older than the card's last review adds the history read |
| `POST /grade-later`               | 2     | one batch: card check, existing ids, DELETE + INSERT guarded by "all cards are the user's" (nothing is written when one is missing)                                                                                                                        |
| `GET /api/languages`              | 2     | one batch: note counts + `dueSummaryQuery` per language (slim due rows, no note text)                                                                                                                                                                      |
| `/pending`, `/feedback`, `/check` | 2     | list + count (+ settings) in one batch                                                                                                                                                                                                                     |

Rows read: id lookups are driven by the id list, `FROM (SELECT DISTINCT value FROM json_each(?)) j
CROSS JOIN <table> c ON c.id = j.value WHERE c.user_id = ?`, so they use the primary key /
`note_id` / `card_id` index instead of scanning the user's rows through `cards_user_due`. Where the
inner table also has a `user_id` index, the user check is written `+c.user_id = ?` (the unary `+`
keeps the planner off that index; same in `Writes`' `UPDATE … FROM json_each`). `held_since` is
computed in JS from one read of the reviews inside the sibling gap (`review_log_user_time`)
instead of a correlated subquery per due card. The furigana lookup matches
`COALESCE(n.kanji, '')` so it uses `notes_word_unique`. Migration `0017_perf_indexes.sql` adds
partial indexes `<lang>review_log(user_id, feedback_seen_at, created_at) WHERE feedback IS NOT NULL`
for the feedback inbox and unseen count.

**Idempotent retries** (web UI): each `/rate` review and each `/grade-later` answer may carry
`review_id`, a client-generated UUID (36 chars, any case; stored lowercased). `/rate`: it becomes the
`review_log` id; a review whose id is already logged for the user (or repeated in the call) is
skipped and returned as `{card_id, direction, rating, review_id, duplicate: true,
schedule_changed: false, state, next_due}` (the card's current schedule); other entries echo
`review_id`. `/grade-later`: it becomes the `pending_answers` id; an id already stored is neither
deleted nor inserted again and is returned as `{card_id, answer, answered_at, review_id,
duplicate: true}` with the stored answer. HTTP 200 in both cases; a malformed id is a 400. An answer
replaced by a later grade-later (its row deleted) is no longer known, so a very late retry of it
would be stored again.

Follow-ups: `dueRows` still returns up to 2000 rows with note text; selecting slim rows and
fetching text only for the picked notes would add a round trip for ja (furigana needs the text),
so it is not done. `listDecks` (~25k rows read for 1.6k cards) and `due_forecast` (~11k) still
scan; the backlog count in `newToday` reads every due card.

`Writes` builds its note INSERT and UPDATE from `BaseNoteInsert` (id, deck_id, type,
enabled_directions, notes, extra, external_id, trap) plus `faceColumns`.
`patchNote` may set any of those columns, plus `extra_merge`.

## Word languages: `WordStore` + `WordLang`

German, English, Portuguese and Arabic share one store, `WordStore<D, NI, NU, WI, RI, BR, UI, LQ>`
(`src/db/store-word.ts`): word notes are one written form (the _word column_: `lemma` / `word`)
plus grammar columns, and basic notes are front/back. Everything the two languages
did identically lives there: decks (create/update, apply_to_existing), add_words
(skip/update/merge), add_basic, bulk_import (rows/CSV, `entry` column, schedule → recognition
card), lookup and content matching (`matchWord`), search, update/delete, set_directions,
get_due prompts, pending grading, session_start / session_end (content reviews, unknown words
created with meaning, fuzzy and qualifier mismatches flagged).

The language supplies a `WordLang<D>` object (~100 lines):

| Field                                                                                                                                  | de                                                               | en                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `schema`, `name`, directions, `recognitionDirection`, `targetFace`                                                                     | `DE_SCHEMA`, de>meaning / meaning>de, `de`                       | `EN_SCHEMA`, en>meaning / meaning>en, `en`                                          |
| `cols.word / fold / phon`                                                                                                              | lemma, lemma_fold, lemma_phon                                    | word, word_fold, word_phon                                                          |
| `cols.qualifier`: keeps homographs apart, part of `form_key`                                                                           | article (der See / die See)                                      | pos (record noun / verb)                                                            |
| `cols.variants` (JSON array also matched in SQL)                                                                                       | –                                                                | variants                                                                            |
| `parseWord(input)` → `{word, fields, meaning, extra, warnings}`                                                                        | parseGermanEntry, article/plural normalisation                   | parseEnglishEntry, pos normalisation                                                |
| `keys(word, qualifier)` → fold / phon / form_key columns                                                                               | matchKeyDe, Kölner Phonetik, formKeyDe                           | matchKeyEn, `phoneticEn`, formKeyEn                                                 |
| `splitQuery`, `queryKeys`, `noteKeys`, `phonetic`, `fuzzyLimit`, `meaningOverlaps`                                                     | "die See"; edit distance ≤1 (≤2 from 8 letters); English glosses | "record (n.)", leading "to"; UK/US variants; ≤1 (≤2 from 6 letters); French glosses |
| faces: `dueFaces`, `wordInfo`, `afterAnswer`, `presentFaces`, `briefFaces`, `lookupExtra`                                              | `{de: "der Schlüssel", meaning}`, full                           | `{en, meaning}`, full, ipa, verb_forms                                              |
| `accept`, `parts`                                                                                                                      | acceptedAnswersDe, answerPartsDe (article/word/plural)           | acceptedAnswersEn (+ UK/US spellings), answerPartsEn (word/past/participle)         |
| field lists: `wordFields`, `bulkWordFields`, `reviewCreateFields`, `updateFields`, `fillIfEmpty`, `searchColumns`, `qualifierMismatch` |                                                                  |                                                                                     |

Arabic (`src/db/store-ar.ts`, rules in `src/lang/ar/`) uses `pos` as the qualifier like English,
and `identity: {secondary: "pos", sameCase: sameShapeAr, differs: "harakat differ", qualified: true}`:
`form_key` is `pos|letters with harakat`, and `qualified` makes add_words / session_end creation also
match a note with the same folded letters, the same pos (or none stored) and compatible harakat when
the pos is given, so كتاب, كِتَاب and كِتَابٌ are one noun while عِلْم and عَلَم stay two. Without
`qualified` (de, en, pt) a given qualifier only matches through `form_key`.

Input objects (tool arguments) use the column names (`lemma`/`article`, `word`/`pos`), and so do
outputs (`matched_lemma` / `matched_word`, `article_mismatch` / `pos_mismatch`). The subclass only
fixes the type parameters and passes its adapter. Japanese stays on its own `Store` (kanji + kana
faces don't fit "one written form + qualifier").

English phonetic fallback: a compact Metaphone subset (`phoneticEn` in `store-en.ts`), always
combined with a small edit distance like German, so a code collision alone (cat/cut) never matches.
Double Metaphone was judged too heavy for what is only a candidate filter; edit distance alone
would match unrelated short words.

## Adding a language

For a word language, write a migration copying the `en_*` tables of `migrations/0001_init.sql`, a `LanguageSchema`, and a
`WordLang` adapter + `WordStore` subclass (`src/db/store-en.ts` is the shortest example). Wiring it
into the MCP routes, web API, UI and icons: plan.md "Adding a word language" (`src/languages.ts`,
`src/connectors.ts`).
The steps below describe the lower-level route (a store directly on `StoreCore`).

1. **Migration** creating `de_decks`, `de_notes`, `de_note_tags`, `de_cards`,
   `de_review_log`, `de_pending_answers` with the columns listed on `LanguageTables`
   in `src/db/schema.ts` (copy the types and constraints from the ja migrations; `test/core.test.ts`
   has a compact version). `notes.type` stays `'word' | 'basic'`. Add the language's
   face columns (e.g. `lemma, article, plural, pos, meaning, front, back`) and its own
   unique identity index.
2. **Sessions**: either a `de_study_sessions` table, or add
   `language TEXT NOT NULL DEFAULT 'ja'` to the shared `study_sessions` and set
   `sessionLanguage: "de"`. If you share the table, also set `sessionLanguage: "ja"` in
   `JA_SCHEMA`; until then, Japanese sees every session.
3. **`DE_SCHEMA: LanguageSchema`** with those table names, `faceColumns`, `summaryColumns`,
   `summaryFaces` (what struggled_since / hardest_notes / held_back show for a note), `topicDirections` and
   `uniqueReason` for the identity index.
4. **`class GermanStore extends StoreCore<DeDirection, DeNoteInsert, DeNoteUpdate>`** with:
   - input parsing and validation, identity/match keys, the existing-note lookup and the
     add/merge rules (ja: `parseWord`, `existingWords`, `planWords`, `planNewNote`, `planReconcile`);
   - `getDue`: `loadDue<DeFaces>` (one batch) → group rows per note into prompts → `latestFeedback` →
     `dueCounts`;
   - `sessionStart`: `openSession` + `deckOverview` (+ the language's `getDue`);
   - `sessionEnd`: `beginSessionEnd` → validation and matching of reviews (by card_id or
     content) → `planRatings` → `closeSession(w, …)` → `commit(w)`. Append mode uses `savedReviewKeys`;
   - lookup, notes CRUD/search and any language-specific grading.
     `rate`, `gradeLater`, `setSchedule`, `markFeedbackSeen`, `listDecks` and `stats` come
     with the core.

## Shared with hooks (R4, 2026-12-02)

Both `Store` (ja) and `WordStore` use these core pieces; the language supplies small hooks.
All store SQL uses `this.t.*` (the schema's table names), the Japanese store included.

| Core                                                                       | Hook / what the language passes                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `insertDeck` (create_deck; description `clean`ed)                          | `wordDirections(dirs)` validation; the store returns `getDeck` (ja) or the `listDecks` entry      |
| `updateDeck` (apply_to_existing writes enabled_directions only if changed) | `wordDirections`, `defaultWordDirections` (ja: `DEFAULT_WORD_DIRECTIONS`, word: the `WordLang`'s) |
| `planReconcile` → `cardPlan(note, enabled, existing)`                      | ja: `planCards` (no card for a face the note lacks); default: one card per enabled direction      |
| `changeDirections` (set_directions, one batch)                             | `checkNoteDirection(d, type)`                                                                     |
| `removeNotes` (delete_notes)                                               | a `brief(note)` callback                                                                          |
| `feedbackItems` (feedback inbox)                                           | a callback giving each item's `{type?, direction, faces}`                                         |
| `searchWhere` (default: LIKE on `faceColumns` + notes, = ja), `searchRows` | word languages override `searchWhere` (searchColumns + folded word); ja adds its links filter     |
| `startSession` (session_start)                                             | the language's `getDue` (with its ask_mode), `defaultWordDirections`                              |

The public methods (`deleteNotes`, `feedbackInbox`, `searchNotes`, `browseNotes`, `sessionStart`,
`setDirections`, `createDeck`) stay one-line wrappers in each store so their return types keep the
language's note shapes.

## Not extracted (on purpose)

- Note CRUD (`updateNotes`, `presentNote`), `lookup`, `bulkImport` and `pendingGrading` stay per
  store: they're about note columns, identity rules or accept lists.
- `endSession` (planned as R5).
- `getSettings` / `updateSettings` (`user_settings` is shared, but the ja settings add furigana).
