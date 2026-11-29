# Shared vocabulary between learners (design draft, 2026-11-29)

Status: proposal, nothing implemented. Written to think about flash-mcp as a multi-user service, starting from one concrete case: two friends learning Japanese want a common set of words so they can talk to each other, each learning at their own pace, with the words one of them already knows pushed to the other.

## What exists today

- Every row is keyed by `user_id`, and `Store` scopes every query by it. Users are created by hand (`npm run add-user`); login is the Worker's own email/password page. There is no notion of a group, an invitation, or one user seeing another's data.
- A note belongs to one user and one deck; each note has one card per direction with its own FSRS schedule; the review log is the source of truth.
- Japanese lives in `decks/notes/cards/review_log`, German and English in `de_*` / `en_*`. Shared tables (`study_sessions`, `card_nudges`, `note_seen`) carry a `language` column.
- The teacher agent works through one user's connector: session_start / session_end, nudges, `seen`, `stale_words`.

So "shared" has to be added as a new layer: the schedules must stay personal (two people never remember the same word equally well), only the _content_ and some _knowledge signals_ are shared.

## Goals

1. A **shared set** (call it a _circle_: two or more learners of one language) holds vocabulary and sentences that every member should eventually know.
2. Each member learns the set with **their own cards and schedule**. A word a member already has (same identity) is linked, not duplicated, and keeps its history.
3. **"What the other knows" drives the order**: words my partner knows well and I don't are introduced to me first, because I'll hear them in conversation. Words we both know are the material for conversations.
4. The teacher agent of each member can see the circle's common ground and plan conversation practice from it, without seeing the other member's private notes or answers.
5. Later: a joint lesson (both learners, one teacher, one session).

Non-goals for now: public deck marketplace, more than a handful of members, real-time collaboration.

## Model

### Circles and members

```
circles(id, language, name, created_by, created_at)
circle_members(circle_id, user_id, role 'owner'|'member', joined_at,
               share_progress INTEGER DEFAULT 1)          -- may others see my levels on shared items?
circle_invites(token_hash, circle_id, created_by, expires_at, used_by NULL)
```

One circle per language and group of friends; a user may be in several. `share_progress = 0` keeps the membership (receive the shared words) without exposing levels.

### Shared items: content owned by the circle

```
shared_items(id, circle_id, type 'word'|'basic',
             -- the language's identity and faces, same columns as that language's notes
             kanji, kana, meaning, front, back, extra, notes, trap,
             added_by, created_at, updated_at, removed_at NULL)
```

Per-language tables would be cleaner (`de_shared_items`, ...) and match the existing split; a single table with a `language` column and a JSON `faces` column is simpler. Recommendation: per-language tables, so the existing identity rules (kanji+kana, article+lemma, word+pos) and matchers apply unchanged.

### Link from a member's note to the shared item

```
notes.shared_item_id NULL   (and de_notes / en_notes)
```

A member's note is still theirs (their deck, their directions, their cards, their history). The link says "this note is my copy of that shared item".

## Flows

### Adding to the shared set

A member (or their teacher) calls `circle_add(circle, words[] / sentences[])`. For each item:

1. Match an existing shared item by identity: duplicate → nothing new.
2. Create the shared item.
3. For **each member**, match their notes with the same identity rules as `lookup`:
   - found → set `shared_item_id` on their note (history kept, nothing else changes);
   - ambiguous → leave unlinked and report to that member's teacher (next session_start: "circle item 橋 matches 2 of your notes");
   - not found → create a note in their circle deck (e.g. "Circle: Tokyo trip"), with the deck's default directions, cards **new**.

New cards are gated by a daily new-card limit (issue #3 asks for one anyway), so a big shared import doesn't flood anyone.

### Editing

Shared content and personal content diverge in practice (a member adds a trap that's only useful to them). Simple rule:

- Editing a **shared item** updates the faces of every linked note **whose field still equals the old shared value** (members who customised a field keep theirs).
- Editing **my note** never touches the shared item. A teacher can propose the change to the circle with `circle_update`.

### Leaving or removing

Leaving a circle unlinks (`shared_item_id = NULL`): notes, cards and history stay personal. Removing a shared item sets `removed_at`, keeps members' notes, and stops introducing it to members who haven't started it (their still-new cards are suspended, never deleted).

## "Depending on what the other knows"

Knowledge per member and item, computed from that member's cards (no new storage):

| level    | rule (first version)                                                                          |
| -------- | --------------------------------------------------------------------------------------------- |
| unknown  | no note, or all cards new                                                                     |
| learning | some card reviewed, production card (meaning>kana / meaning>de / meaning>en) stability < 7 d  |
| known    | production card in review with stability ≥ 21 d (the `now_stable` threshold used by progress) |

Recognition-only decks use the recognition card instead.

Uses:

1. **New-card order** for a member: shared items sorted by how many _other_ members know them (then by when they were added). A word my friend already uses comes first.
2. **Common ground** (`circle_overview` tool, also a compact block in session_start): per circle, counts plus a short list of
   - `both_know`: material for conversation prompts;
   - `partner_knows_you_dont`: what you'll hear; the teacher can introduce or nudge `sooner`;
   - `you_know_partner_doesnt`: words to use with your partner (and that you can help them with).
     Only levels on shared items are visible, never answers, notes, lapses or other decks, and only for members with `share_progress = 1`.
3. **Conversation evidence**: when a teacher logs that a word came up in a conversation between members (`seen`, or a nudge), it counts for the member who used it, as today. No cross-member writes: my teacher never rates my friend's cards.

## MCP surface (sketch)

- `circle_list()`: circles, members (display names), item counts, my level counts.
- `circle_add(circle, words?, sentences?)`, `circle_update(circle, items)`, `circle_remove(circle, items)`.
- `circle_overview(circle, limit?)`: the common-ground lists above.
- session_start: a `circles` block (counts, the first few `partner_knows_you_dont`, unlinked ambiguous items).
- Instructions: one line ("words from a circle are shared content, personal schedules; use circle_overview to plan conversation practice").

Invitations stay outside MCP at first: the owner creates an invite link in the web UI; the friend signs up or logs in and joins. This is also the moment to replace `npm run add-user` with self sign-up behind invites.

## Joint lessons (later)

A teacher with both learners on one call needs to log each learner's answers to the right person. Options: one connector per learner (each teacher agent writes its own user's reviews afterwards from a shared transcript), or a circle-level `joint_session_end(circle, per_member: {user: reviews[]})` that requires each member's grant. Both are out of scope until the shared set works.

## Privacy and safety

- Consent is explicit: joining a circle shares levels on shared items only (`share_progress` can be turned off).
- The store keeps scoping by `user_id`; circle queries are separate and only read members' **card summaries for linked notes**, never review rows or answers.
- Display names, not emails, are shown to other members.

## Open questions for the owner

1. Should each member's teacher be able to add to the shared set directly, or only propose (owner approves)?
2. Is a member's level visible as three buckets (unknown / learning / known) enough, or do you want numbers?
3. Should sentences be shared too (useful for conversation scripts), or only vocabulary at first?
4. Per-language shared tables (consistent with today's split) or one generic table?
5. Daily new-card limit: per deck, per circle, or global per user? (Needed for issue #3 as well.)

## Suggested phases

1. Circles, invites, shared items, linking, circle deck creation, daily new-card limit. Teacher tools: circle_add, circle_list.
2. Knowledge levels, new-card ordering, circle_overview, session_start block.
3. Editing propagation rules, remove / leave.
4. Joint lessons.
