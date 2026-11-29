# Stats view (learner UI)

**Before.** `#/<lang>/stats` showed three plain tables from the MCP `stats` tool: "By direction"
(cards, new, learning, review, due, lapses, average stability, reviews, retention), "Reviews by
source" and "Hardest notes" (word, reading, meaning, lapses per direction). The client guessed the
shape of `reviews_by_source` and `by_direction` in three different ways.

**Problems.** It answered none of the questions a learner (or the teacher looking over their
shoulder) actually asks:

- _What's coming?_ Only "due now" was shown, with no view of the next days.
- _Am I keeping up?_ There was no activity over time: a reviews total for 30 days looks the same
  whether you studied every day or once.
- _How strong is my memory?_ An **average** stability is dominated by a few very old cards. It
  can't show "half my production cards are still under a week".
- _Is retention right?_ The percentage had no count beside it (3 reviews and 300 reviews looked the
  same) and no target. The verified-only figure was computed but never shown.
- _What's weak?_ The hardest notes showed lapse counts only, with no strength and no way to act.
- Ten numeric columns on a phone turned into a wall of labelled numbers. The source split was given
  a whole table.

## Layout (phone first, same on desktop at max 860px)

```
 All decks                       [30 d|90 d|1 y] (?)   ← window (saved per device), "?" = legend
┌ Due now ──┐┌ Next 7 days ┐┌ Days studied ┐┌ Retention ┐ ← 2×2 on a phone, 4 in a row on desktop
│ 23        ││ 107         ││ 24/30        ││ 88%       │
│ + 10 new  ││ reviews     ││ run: 6 days  ││ target 90%│
└───────────┘└─────────────┘└──────────────┘│ · 820 rev │
Coming due                                   └───────────┘
│▆ ▃▅▂▇▁▄ …  30 columns: now, then one per local day     │ tap a column → "Tue 1 Dec: 12 reviews"
│ 10 new cards available · 340 reviews due after 30 days│
Activity
│ ▅▆ ▇▆▅▃  per day (per week for 1 y); red cap = "again"  │
│ 820 reviews (98 again) · 34 a day when studying · 12 early answers · by app 600 · lessons 200 │
Memory by direction                         (one panel per direction, a grid on desktop)
┌ 漢→か  kanji → kana (reading)           120 cards ┐
│ ▂▂▂▃▅▇▆▄▃▁ ▁   stability histogram, ticks 1w/1mo/3mo │
│ <1d        1w   1mo  3mo        1y+                  │
│ Cards      91 review · 9 learning · 20 new · 2 susp. │
│ ≥ 21 d     40% (40 of 100)                           │
│ Retention  87% of 300 · verified 85% of 288          │
│ Early      3 answers (not scheduled) · Lapses 30     │
└──────────────────────────────────────────────────────┘
Struggling notes                         All weak cards →
 (the Cards list rows: word, one stability meter per direction, due)
```

## Data

`GET /api/<lang>/stats?deck=&days=30&tz=` returns `store.statsView()` plus `forecast` (the
existing `due_forecast` query, 30 days). The MCP `stats` tool is unchanged: it stays compact for
agents and its snapshots didn't move. `statsView` runs one D1 batch of six queries, all scoped by
`user_id` and the optional deck:

- **Window**: whole local days in `tz` (the browser's zone), today included. `since` is local
  midnight `days - 1` days ago, the same boundary logic as the Cards `due=today` filter, DST
  included. `days` is clamped to 7…365.
- **Activity**: reviews are grouped in 15-minute UTC slots in SQL (every zone offset is a multiple
  of 15 min), then mapped to local dates in JS. This is exact for any zone and returns few rows. Per
  day: `reviews` (scheduled), `again`, `early`. **Run** (`streak_days`) = consecutive days with any
  review up to today, or up to yesterday when today is still empty. It looks back up to 366 days,
  whatever the window.
- **Per direction**: active card counts by state, suspended, lapses, `stable` (stability ≥ 21 d,
  the same threshold as the progress reports), and `stability_bins` = `{review[], learning[]}`:
  12 bins, below 1 d, then ten log bins from 1 d to 1 y, then 1 y or more. The bin is computed in
  SQL against the edge list (`stability_edges`).
- **Retention**: counts, not ratios: `reviews`, `passed` (not "again"), `reviews_verified`,
  `passed_verified`, `early`, per direction and in total. `target_retention` is 0.9 (the ts-fsrs
  default the scheduler uses).
- **Regraded reviews** (`superseded_by`) are left out everywhere. Early answers are counted apart
  and never as reviews.
- **Struggling notes**: the same `struggling` rule as the MCP tool (lapses, a repeated card under
  1 day, or "again" / "hard" in the window), the 10 worst by lapses then weakest card. They are
  presented exactly like the cards browser (`presentNotes`), so the UI reuses `noteRow`.

## Decisions

- **Kept**: per-direction counts, lapses, retention, hardest notes, the source split (now one line
  under Activity).
- **Cut**: average stability (misleading; replaced by the histogram and the ≥ 21 d share) and the
  per-direction "due" column (the forecast answers it better).
- **Added**: due forecast, reviews per day, days studied and the current run, the per-direction
  histogram, verified retention and the target.
- **No vanity metrics.** Every rate shows its count (`87% of 300`). The run is a plain number with
  no badge, and it says "not yet today" rather than pretending. "A day when studying" divides by the
  days you actually studied, not by the window.
- **Same visual language as Cards.** The histogram uses the meter's log axis and its hairline ticks
  at 1 w / 1 mo / 3 mo, green for review and amber for learning. Directions are labelled with
  `dirLabel` in the face colours. The pill-shaped segmented control and the "?" legend button are
  the Cards ones. The column charts reuse the review home's forecast styles (`.fc-*`, tap a column
  for a readout). The histogram scale is shared across directions, so they compare honestly.
- **Forecast.** It draws due reviews only. New cards aren't due, and a large batch of them would
  flatten every other column, so they are given as a count. The "later than 30 days" bucket is
  text for the same reason.
- **A year** of activity is drawn per week (53 columns), not per day.
- Charts are hand-built CSS (no library). Each chart column is a button with an `aria-label`, and
  the histograms have a `role="img"` summary.

## Left out

Hour-of-day breakdowns, time spent (not recorded), per-deck comparisons on one page (use the deck
switch), and an FSRS calibration plot (predicted vs actual recall), which would be the honest next
step for "is retention right?" once there is enough history.
