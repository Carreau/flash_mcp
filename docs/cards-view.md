# Cards view (learner UI)

**Before.** `#/<lang>/cards` was a search box, type and single-tag selects, then 50 notes per page,
newest first (`GET /notes`). Each note row had one text chip per card (`漢→か review · 5d`). The
detail page had a schedule table (state, due, reps, lapses, stability, recall) and the raw history.

**Problems.** There was only one order (newest first), so you couldn't answer "what's weak?" or
"what comes up next?". You could pick only one tag, the tags were in a plain `<select>` sorted A–Z,
and there was no "untagged" option. Text chips don't show strength: "review · 5d" looks the same
for a 2-day card and a 200-day card. On a phone, 4–6 chips per note wrapped into a wall of text.
Sorting on the client would have meant shipping thousands of notes to the phone.

## Layout (phone first, same on desktop at max 860px)

```
[ Search kanji, kana, meaning…                 ]
[ Sort: Due (soonest first)       ▾] [Filters 2]
 #animals ×   weak < 7 d ×   Clear all            ← active filters, one tap removes one
 812 notes · showing 50   (?) [Directions|One line] ← "?" opens the legend; per-direction rows / one line per note
┌───────────────────────────────────────────────┐
│ 犬  いぬ  dog                     overdue 2d  │ ← note header + earliest due
│ 漢→か ▕██████████░░│░░│░▏ 30 d      in 5 d    │
│ 意→か ▕██░░░│░░░░│░░│░▏  2 d  overdue 2 d    │ ← weak direction is easy to spot
│ か→意 ▕ · · · · · · · ·▏ new                  │
│ #animals #pets                                │
└───────────────────────────────────────────────┘
```

The Filters button opens an inline sheet with tag pills (each with a count, sorted by count
or A–Z, a quick filter box once there are more than 15 tags, plus **any / all**, _Untagged_ and
_Clear_), then state pills (new / learning / review / suspended), due pills (due now / today /
overdue), _Weak (< 7 d)_, type and deck.

## Sorting and filtering (server side)

`GET /api/<lang>/browse` filters, sorts and pages the notes in SQL and returns
`{total, sort, limit, offset, notes}`. The notes have the same shape as `/notes`; each card now
also has `difficulty` and `last_review`. Every query is scoped by `user_id`. A note's keys come
from its active (not suspended) cards:

- **Due** (default): the earliest `due` among the note's started cards. Overdue notes come first;
  notes with only new cards go last. `cards.due` _is_ the next review time (FSRS writes it after
  every rating), so "next review" and "due" are the same thing. There is one **Due** sort, plus
  **Last reviewed** for the other end of the timeline.
- **Weakest / Strongest**: the note's stability is the stability of its weakest started card. A
  note is only as solid as its worst direction.
- **Most lapses** (all cards), **Recently added**, **A–Z**: kana (ja), the folded lemma (de:
  ä sorts as "ae") or the word (en). Sentence notes sort by their front.
- Ties are broken by note id, so offset paging stays stable.

Filters: `tag` (repeatable) with `tag_mode=any|all` (default **any** = OR, because on a phone you
usually pick several related tags to widen the list; **all** = AND narrows it), `untagged=1`,
`state`, `due=now|today|overdue` (local day boundaries in `tz`), `weak=<days>`, `type`, `deck`,
`query`, and (Japanese) `links=missing|any`: notes whose furigana markup links a word that has no
word note, or any note with markup. Markup is parsed in JS, so this filter first reads the notes
with a `{` in a marked field and looks up their linked words in one batched query (2 queries),
then hands the matching ids to the SQL filter. The Filters sheet shows it as _Missing word links_. The sort and the list layout are saved in localStorage. The sort and all filters are
also in the hash (`#/ja/cards?sort=weakest&tag=animals`), written with `replaceState`, so the
back link from a note returns to the same list and a link can be shared.

## Stability meter

There is one mini-row per card (direction), so "reads 犬 well, weak at producing" shows at a
glance. The compact layout shows a single row per note: the weakest active card.

- **Length**: stability on a **log scale from 1 day to 1 year**. Hairline ticks mark 1 week,
  1 month and 3 months; they are drawn over the track and the fill (not as gaps), so the bar reads
  as one length. Below 1 d it is a stub; past 1 y the bar is full.
- **Colour** = state, the same palette as the review screen's chips and rating buttons: review
  green, learning / relearning amber, new blue (empty outlined track, labelled "new"). Suspended rows are
  grey and hatched. A suspended card of a switched-off direction isn't listed.
- **Opacity** = retrievability now (`recall_now` from the server, computed by ts-fsrs, FSRS-6).
  A card you're about to forget fades. The opacity stays at 35% or more, so the colour is always
  readable.
- **Text** beside the bar: stability (`30 d`) and when the card is due (`in 5 d`, `due now`,
  `overdue 2 d` in red). Information never relies on colour alone: each meter has
  `role="img"` and an `aria-label` with direction, state, stability, recall % and due date.
- The direction label colours each side with the per-face colours (kanji violet, kana teal,
  word teal, meaning magenta).

## Detail page

There is one panel per direction: state, a larger meter, stability, recall now, difficulty
(1–10), due (relative and absolute), last review, reps and lapses, and a **history strip**: the
last 30 ratings as small squares coloured and lettered A / H / G / E, oldest on the left. Early
(volunteered) answers are faded; regraded ones are left out. The data comes from the existing
`GET /notes/<id>` (`noteHistory`; Japanese: `noteDetail`), so no new endpoint is needed.

Japanese notes also get `links`: one entry per word linked from the markup in front, back, notes,
trap and extra (`{base, reading, word, note_id, kana, meaning, field}`; `note_id` null when no
word note exists, plus `candidates` when several fit). The lookup runs in parallel with the
history query. The page lists them under _Words in this note_ (ruby reading, meaning, link to the
word's page; missing ones muted with "no card"), and the ruby words of the sentence title link to
their word notes. The editable form, the directions
and the full history table stay below it.

## Mobile, dark mode

Everything is a single column with 40–44px tap targets. The meter column takes whatever width is
left. Dark mode reuses the CSS variables (`--ok`, `--warn`, `--accent`, `--face-*`), and the
ticks and hatching use `--card` / `--line`, so they follow the theme.
