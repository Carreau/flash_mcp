# Shared vocabulary between learners (design draft, 2026-11-29)

Status: proposal, nothing implemented. Written to think about flash-mcp as a multi-user service, starting from one concrete case: friends learning Japanese want a common set of words so they can talk to each other, each learning at their own pace, with the words some of them already know pushed to the others. Circles may grow beyond two people, so every rule below has to work for 2 and for ~10 members.

Everything is driven through the teacher agents (MCP) first. A learner who wants to change something (drop a word, leave a circle, stop sharing progress) asks their teacher. Web UI comes later and only mirrors the MCP tools.

## What exists today

- Every row is keyed by `user_id`, and `Store` scopes every query by it. Users are created by hand (`npm run add-user`); login is the Worker's own email/password page. There is no notion of a group, an invitation, or one user seeing another's data.
- A note belongs to one user and one deck; each note has one card per direction with its own FSRS schedule; the review log is the source of truth.
- Japanese lives in `decks/notes/cards/review_log`, German and English in `de_*` / `en_*`. Shared tables (`study_sessions`, `card_nudges`, `note_seen`) carry a `language` column.
- The teacher agent works through one user's connector: session_start / session_end, nudges, `seen`, `stale_words`.

So "shared" is a new layer: **schedules stay personal** (no two people remember a word equally well); only **content** and a few **knowledge signals** are shared.

## Goals

1. A **circle** (two or more learners of one language) has a shared list of vocabulary and sentences that its members want in common.
2. Each member learns it with **their own cards and schedule**. A word a member already has (same identity) is linked, not duplicated, and keeps its history.
3. **What the others know drives the order**: words most of my circle knows and I don't are introduced to me first, because I'll hear them. Words we all know are material for conversations.
4. Nobody gets words pushed on them: the circle's list is agreed on, and each member's teacher decides what enters that member's queue.
5. Teachers can publish curated **word lists** that circles (or other learners) pick from.
6. Each teacher sees the circle's common ground without seeing other members' private notes, answers or other decks.
7. Later: joint lessons (several learners, one teacher, one session).

Non-goals for now: an open public marketplace, circles larger than ~12, real-time collaboration, UI beyond what the agent can't do.

## Concepts

| concept             | what it is                                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------- |
| **circle**          | a group of learners of one language; a user may be in several                                                   |
| **list**            | a published, curated snapshot of words/sentences (owned by a user, visible to their circles or by link)         |
| **shared item**     | a word or sentence in a circle's list (content only)                                                            |
| **proposal**        | a request to add / edit / remove a shared item, voted on by members                                             |
| **adoption**        | one member's decision on one shared item: accepted (in my queue), later, skipped                                |
| **linked note**     | a member's own note that is their copy of a shared item (`shared_item_id`)                                      |
| **knowledge level** | unknown / learning / known for one member and one shared item, computed from that member's cards (no new state) |

Two decisions are kept separate on purpose: **does an item belong to the circle?** (circle-level, by proposal) and **do I learn it?** (member-level, by adoption). This is what makes larger circles workable: the list can grow with a low threshold because nobody is forced to learn what's on it.

## Model

```
circles(id, language, name, created_by, created_at,
        settings JSON)            -- quorum rule, proposal expiry, size cap
circle_members(circle_id, user_id, role 'owner'|'member', joined_at, left_at NULL,
               display_name,      -- shown to other members (never the email)
               share_progress INTEGER DEFAULT 1,   -- may others see my levels on shared items?
               show_name_in_levels INTEGER DEFAULT 0, -- in big circles: counts only, unless opted in
               auto_accept_per_week INTEGER DEFAULT 0)
circle_invites(token_hash, circle_id, created_by, expires_at, used_by NULL)

-- per language (shared_items, de_shared_items, en_shared_items), so identity rules and matchers apply unchanged
shared_items(id, circle_id, type 'word'|'basic', <the language's faces>, extra,
             source_list_item_id NULL, added_by, created_at, updated_at, removed_at NULL)

proposals(id, circle_id, language, kind 'add'|'edit'|'remove', payload JSON,
          shared_item_id NULL, proposed_by, reason, created_at, expires_at,
          status 'open'|'accepted'|'rejected'|'expired', decided_at)
proposal_votes(proposal_id, user_id, vote 'accept'|'reject', reason, at)

adoptions(circle_id, shared_item_id, user_id, status 'accepted'|'later'|'skipped',
          revisit_at NULL, reason, at)

notes.shared_item_id NULL   (and de_notes / en_notes)

-- published lists (per language like shared_items)
lists(id, user_id, language, name, description, visibility 'circles'|'link', link_token_hash NULL, created_at, updated_at)
list_items(id, list_id, type, <faces>, extra, position)
```

## Published lists ("public" vocabulary)

A teacher can publish a curated list ("Kitchen words", "Genki 1 ch. 3", "Lessons 30–35"):

- **Snapshot of content, not a view of a deck.** `list_publish(name, from: {deck?, tag?, note_ids?})` copies faces, meaning, readings, furigana and example. Personal notes and traps are **excluded by default** (`include_notes: true` to keep them): they're often written about one learner ("you mixed this up with せんざい in lesson 35").
- **Visibility**: members of the owner's circles, or anyone with the link. A global public catalogue can come later if there are enough users to need it and someone to moderate it.
- **Uses**: `circle_propose(circle, from_list: id, items?)` proposes list items to a circle (each becomes a normal proposal, or one batch proposal); `list_import(list, deck)` copies items into one's own deck (same duplicate rules as add_words, so known words are linked/merged, not duplicated).
- Lists are versioned by `updated_at`; re-publishing updates the snapshot. Circles that took items from it can be offered the new or changed items as proposals.

## Proposals: how the circle's list changes

Any member's teacher can propose adding, editing or removing shared items (`circle_propose`). Other members' teachers see open proposals in their next `session_start` brief and vote (`circle_vote`), usually during the lesson, with the learner.

**Acceptance rule** (scales with size, counts only _active_ members: a session in the last 30 days, so someone on holiday doesn't block the circle):

| active members | an add/edit is accepted when                       |
| -------------- | -------------------------------------------------- |
| 2              | the other member accepts                           |
| 3–4            | the proposer + 1 other accept, and nobody rejected |
| 5+             | accepts ≥ ⌈active/3⌉ and accepts > rejects         |
| any            | the circle owner may accept or reject outright     |

A **remove** needs the same, or happens automatically when every active member has skipped the item. Proposals **expire** after 30 days (configurable). Votes and reasons stay visible to members ("Em's teacher: too advanced for now").

Why not a simple majority: in a 2-person circle it is unanimity (fine), but in a 3-person circle a majority would put a word in the queue of someone who rejected it. With adoptions separated, the circle's list can admit items with a low bar, and rejection mostly means "don't bother the others with it".

**Auto-accept**: a member may set `auto_accept_per_week` (e.g. 10) so routine proposals from the circle are voted and adopted automatically, up to the cap; the rest wait for the teacher.

## Adoption: what reaches my queue

When an item enters the circle's list, each member gets an adoption decision, made by their teacher (or auto-accept):

- **accepted** → linked to an existing note (same identity, history kept), or a new note in the member's circle deck (e.g. "Circle: Tokyo trip") with new cards. New cards are released by the member's **daily new-card limit** (also needed for issue #3), ordered by how many other members know the word.
- **later** → `revisit_at` (e.g. +30 days, or "when level allows"); shown again in a future brief.
- **skipped** → not learned; visible to the circle as "skipped by 1" (named only if the member opted in).

A proposal vote of `accept` implies adoption `accepted` for the voter; the proposer adopts automatically. A member who already has the word is linked without asking (their history counts for the circle's levels; they can still skip it).

## Editing and removing

- Accepted **edits** to a shared item update every linked note **whose field still equals the old shared value**; members who customised a field keep theirs.
- Editing **my note** never touches the shared item; my teacher can turn it into a proposal.
- A **removed** shared item keeps members' notes (personal now); still-new cards of members who never started it are suspended, never deleted.
- **Leaving** a circle unlinks (`shared_item_id = NULL`); notes, cards and history stay personal. A learner leaves by asking their teacher (`circle_leave`). The owner can remove a member; ownership passes to the oldest member if the owner leaves.

## What the others know

Knowledge per member and item, computed from that member's cards:

| level    | rule (first version)                                                                          |
| -------- | --------------------------------------------------------------------------------------------- |
| unknown  | no linked note, or all cards new                                                              |
| learning | some card reviewed, production card (meaning>kana / meaning>de / meaning>en) stability < 7 d  |
| known    | production card in review with stability ≥ 21 d (the `now_stable` threshold used by progress) |

Recognition-only decks use the recognition card instead.

With more than two people the views are **counts**, not pairs:

1. **New-card order** for me: adopted items sorted by how many _other_ members know them, then by age.
2. **Common ground** (`circle_overview`, and a compact block in session_start):
   - `known_by_all` (or by ≥ 80 % of active members): material for conversation prompts;
   - `others_know_you_dont`: with `known_by: 3/4`; what you'll hear; candidates to introduce or nudge `sooner`;
   - `you_know_few_do`: words you can use and help others with;
   - `with(member)`: an optional pairwise view for planning a conversation with one person (only with members who enabled `show_name_in_levels`, or in 2-person circles).
3. **Conversation evidence**: a teacher logs that a word came up in a conversation between members with `seen` or a nudge, for _their own_ learner only. No cross-member writes: my teacher never rates another member's cards.

Only levels on shared items are visible, never answers, notes, lapses or other decks, and only for members with `share_progress = 1`.

## MCP surface (sketch)

- `circle_list()`: my circles, members (display names), item counts, my level counts, open proposals count.
- `circle_propose(circle, add?: items | from_list, edit?: [...], remove?: [...], reason?)`.
- `circle_vote(proposal_ids | all_open, vote, reason?)` and `circle_adopt(items, status: accepted|later|skipped, revisit_at?)`.
- `circle_overview(circle, limit?)`: common ground as above.
- `circle_leave(circle)`, `circle_settings(circle, …)` (owner: quorum, expiry; member: share_progress, show_name_in_levels, auto_accept_per_week).
- `list_publish`, `list_update`, `list_import`, `lists()` (visible lists).
- session_start: a `circles` block per circle: open proposals to vote on (first few, with proposer and reason), items waiting for my adoption, `later` items due for revisit, the first few `others_know_you_dont`, ambiguous links.
- Instructions: one line ("circle words are shared content with personal schedules; vote on proposals and adopt items with the learner; use circle_overview to plan conversation practice").

Invitations are the one thing that needs a small UI from the start (an invite link and a sign-up / join page); this is also when `npm run add-user` is replaced by invite-only sign-up.

## Joint lessons (later)

A teacher with several learners on one call needs to log each learner's answers to the right person. Options: one connector per learner (each teacher agent writes its own user's reviews afterwards from a shared transcript), or `joint_session_end(circle, per_member: {user: reviews[]})` that requires each member's grant. Out of scope until the shared list works.

## Privacy and safety

- Joining a circle shares levels on shared items only; `share_progress = 0` turns even that off. In circles of 3+, levels are shown as counts unless a member opts in to being named.
- Published lists never include personal notes or traps unless the teacher asks.
- Circle queries are separate from `Store` (which keeps scoping by `user_id`) and only read members' card summaries for **linked notes**, never review rows or answers.
- Display names, not emails. Invites expire and are single-use.
- Size cap per circle (~12) keeps the vote rules and overviews readable.

## Open questions for the owner

1. Is the acceptance rule above right, or should a circle simply pick "any member adds freely" vs "votes" in its settings?
2. Levels as three buckets enough, or numbers (stability) for members who opt in?
3. Sentences shared from the start (conversation scripts), or vocabulary only at first?
4. Daily new-card limit: per deck, per circle, or global per user? (Issue #3 needs one too.)
5. Should published lists be usable by people outside your circles (link) from day one?

## Suggested phases

1. Daily new-card limit (issue #3). Circles, invites (minimal UI), members, shared items, linking, circle decks. Tools: circle_list, circle_propose (add only), circle_vote, circle_adopt; session_start block.
2. Knowledge levels, new-card ordering, circle_overview.
3. Published lists (publish / import / propose from list).
4. Edit and remove proposals, leave, auto-accept, `later` revisits.
5. Joint lessons.
