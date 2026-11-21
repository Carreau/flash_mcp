# Store core / adapters

Phase 0 of multi-language support (see "Multi-language support" in `plan.md`).
The store is split into a language-neutral core and one store class per language.
Each language uses its own tables in the same D1.

```
src/db/schema.ts   LanguageSchema, LanguageTables, NoteAdapter, JA_SCHEMA
src/db/writes.ts   Writes<NI, NU>: set-based batch writer for one LanguageSchema
src/db/core.ts     StoreCore<D, NI, NU>: everything that doesn't depend on note faces
src/db/store.ts    Store extends StoreCore: the Japanese store (unchanged public API)
src/db/store-de.ts StoreDe extends StoreCore: the German store (de_* tables, DE_SCHEMA)
```

Japanese behaviour is pinned by `test/golden.test.ts` (snapshots in `test/__snapshots__/`).
`test/core.test.ts` runs the core against throwaway `xx_*` tables. It is the smallest
example of a second language.

## What is shared and what is per language

| Core (`StoreCore`) | Language store (ja: `Store`) |
|---|---|
| FSRS planning and replay (`planRatings`), `rate`, `setSchedule` | note columns, parsing (`parseWord`), validation of directions |
| grade later (`gradeLater`, grading inside `planRatings`), `markFeedbackSeen` | identity keys (`wordKey`, `basicKey`), `existingWords`, merge rules |
| decks: `listDecks`, `getDeck`, `loadDecks`, `deckResolver` | `createDeck` / `updateDeck` (direction validation, apply_to_existing) |
| due rows, sibling-gap hold-back, due counts (`dueRows`, `dueCounts`, `unknownDecks`, `latestFeedback`) | prompts and grouping (`groupPrompts`), `acceptedAnswers`, furigana |
| sessions: `openSession` (auto-close, open/recent, since, insert), `beginSessionEnd` (idempotent hash, append, guard), `savedReviewKeys`, `closeSession` | session_end content matching (`NoteIndex`), creating notes from reviews, `problems` |
| `deckOverview` (session_start per-deck counts, struggled_since, hardest_notes, sources, pending) | `getDue`, `sessionStart`, `sessionEnd`, `lookup`, `noteHistory` composed from core parts |
| `stats` | notes CRUD, search, `pendingGrading`, `feedbackInbox`, settings |
| `cardsByIds`, `cardsOf`, `cardsOfNotes`, `cardSummaries`, `reviewHistory` | `uniqueReason` for the language's identity index |
| helpers: `iso`, `clean`, `parseJson`, `intervalDays`, `groupBy`, `dedupe`, `round2`, `stableJson`, `sha256Hex`, `endedBy`, `uniqueMessage` | |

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
  planRatings(w, entries: RatingEntry<D>[]) → { final, entries };
  dueRows<F>(q: DueQuery<D>, now) → { gap, ahead, results, held };  // rows carry F (face columns)
  dueCounts(due, now); unknownDecks(names); latestFeedback(cardIds);
  openSession({since, tz, kind, decks}, now) → { sessionId, since, sinceSource, openSessions, recentlyClosed };
  deckOverview(decks, since, now, defaultDirections);
  beginSessionEnd(sessionId, request, append) → { session, requestHash, appending, duplicate };
  savedReviewKeys(sessionId); closeSession(w, session, summary, requestHash, now);
  getDeck(name); loadDecks(); deckResolver(w, decks); cardsByIds/cardsOf/cardsOfNotes; cardSummaries; reviewHistory;
}
```

`Writes` builds its note INSERT and UPDATE from `BaseNoteInsert` (id, deck_id, type,
enabled_directions, notes, extra, external_id, trap) plus `faceColumns`.
`patchNote` may set any of those columns, plus `extra_merge`.

## Adding a language

German (`src/db/store-de.ts`, `migrations/0007_german.sql`) is the worked example.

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
   `summaryFaces` (what struggled_since / hardest_notes / held_back show for a note) and
   `uniqueReason` for the identity index.
4. **`class GermanStore extends StoreCore<DeDirection, DeNoteInsert, DeNoteUpdate>`** with:
   - input parsing and validation, identity/match keys, the existing-note lookup and the
     add/merge rules (ja: `parseWord`, `existingWords`, `planWords`, `planNewNote`, `planReconcile`);
   - `getDue`: `dueRows<DeFaces>` → group rows per note into prompts → `latestFeedback` →
     `dueCounts`;
   - `sessionStart`: `openSession` + `deckOverview` (+ the language's `getDue`);
   - `sessionEnd`: `beginSessionEnd` → validation and matching of reviews (by card_id or
     content) → `planRatings` → `closeSession(w, …)` → `commit(w)`. Append mode uses `savedReviewKeys`;
   - lookup, notes CRUD/search and any language-specific grading.
   `rate`, `gradeLater`, `setSchedule`, `markFeedbackSeen`, `listDecks` and `stats` come
   with the core.

## Not extracted (on purpose)

- Note CRUD (`updateNotes`, `deleteNotes`, `searchNotes`, `presentNote`), `lookup`,
  `bulkImport`, `pendingGrading` and `feedbackInbox` stay in the Japanese store. They're
  mostly about note columns, identity rules or accept lists, and their shape for German isn't settled.
  Their SQL still names the ja tables directly. They can move to the core once a second
  language shows what is really common.
- `getSettings` / `updateSettings` (`user_settings` is shared, but its only setting is
  furigana).
- `createDeck` / `updateDeck` validate word directions and `apply_to_existing` reconciles
  word cards, so they are language-specific (they use the ja `decks` table name).
