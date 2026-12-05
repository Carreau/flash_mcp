/**
 * What changed for teachers. session_start returns, once per language, the entries announced since the
 * last lesson (`changes`), so nobody has to tell teachers what is new.
 *
 * Add an entry at the top when a release changes what a teacher can or should do (not for UI or internal
 * work), with the time it is deployed. Strip entries older than a month: they are no longer sent.
 */
interface Change {
  /** When it was announced (ISO, UTC). */
  at: string;
  /** Only these languages (default: all). Text for all languages must not mention one of them. */
  languages?: readonly string[];
  text: string;
}

const MAX_AGE = 31 * 86_400_000;

const CHANGELOG: readonly Change[] = [
  {
    at: "2026-12-05T13:05Z",
    text: "session_start reading_first (when any): production cards still being learnt that failed 4+ times in 21 days, with a suggested action (reset or suspend) and its card_id. Suggest switching them to reading for now; apply what the learner agrees to with nudge_cards and a reason.",
  },
  {
    at: "2026-12-05T12:00Z",
    text: "session_end words entries take accept, extra and directions (for a note the entry creates) and result suspend with reason; the dry run lists every entry once, in order, as words with as: rated | nudged | seen | added; messages name words[i]. A used_well on a new card says to send seen. session_start list_limit no longer cuts the teaching block. settings unlocks_per_day: words whose next direction opens per day (default 5). Each language's grading rules are now in its language_rules (the shared get_due and rate texts had German ones).",
  },
  {
    at: "2026-12-04T20:15Z",
    text: "session_end is simpler (reconnect to see it): one list, words, with a result for each: again | hard | good | easy, used_well | used_badly, seen, or new. It replaces reviews, nudges, seen, add_words and add_basic, which still work until you reconnect. For item results, put item_ids on the exercise. Removed: update_note (use update_notes), set_schedule, stats and stale_words (session_start has them).",
  },
  {
    at: "2026-12-04T17:31Z",
    text: "Every deploy now has a new server_version, and these entries carry their time; session_start changes_days lists the last N days. session_start include picks parts of the brief, list_limit shortens its lists, known_rules skips language_rules you already have. settings topic_descriptions gives a topic a short description; known topics then show it instead of their words. The app has Topics and Lessons pages; a lesson lists the notes added in it, so lesson-NN tags are no longer needed.",
  },
  {
    at: "2026-12-04T17:31Z",
    languages: ["ja"],
    text: "search_notes missing_links separates words without a note from conjugated words whose link can be fixed; update_notes fix_links (dry_run first) fixes those. extra.kana_hint is shown with the kana when several words sound the same, so kana>meaning can stay on.",
  },
  {
    at: "2026-12-04T17:31Z",
    text: "session_start is half as long: each card, teaching item and topic is one line, with its id. Lesson notes, next steps and the plan are unchanged. For a card's full details use lookup or note_history. The app also has a listening mode: the learner hears the word or sentence instead of reading it, so recognition cards can measure listening.",
  },
  {
    at: "2026-12-04T16:00Z",
    text: "Review links: to have the learner go through given cards in the app, send the app's address followed by #/<language>/review?cards=<card_id or note_id>,... or ?deck=<name> (the address is in this connector's instructions). Due or not; add &save=1 to save the ratings.",
  },
  {
    at: "2026-12-04T16:00Z",
    text: "Staged directions: production now opens once recognition has been stable for 7 days (was 21). Change it per deck with update_deck production_after_days; list_decks shows the current value.",
  },
  {
    at: "2026-12-04T16:00Z",
    languages: ["ja"],
    text: "Staged directions: kanji directions now open after 21 days (was 7), so that producing a word comes first. Change it per deck with update_deck kanji_after_days. Cards already started are not affected.",
  },
  {
    at: "2026-12-04T16:00Z",
    languages: ["de"],
    text: "A noun with the wrong or missing article is now rated again, not hard (the app does the same): the article is part of the word. Only the plural wrong is still hard.",
  },
  {
    at: "2026-12-04T11:45Z",
    text: "Nothing is dropped silently any more. A field a tool doesn't have is refused, with the one you probably meant. session_end append: true adds to the lesson note and next steps instead of replacing them. Editing a note no longer brings back cards you suspended or sentences that retired (set_directions or unsuspend does).",
  },
  {
    at: "2026-12-03T21:09Z",
    languages: ["ja"],
    text: "Kanji picked while typing: when the learner types a meaning>kana answer and converts it to kanji in the app, the kanji is graded on its own as meaning>kanji, once the word's kanji reading is stable for 21 days. Those cards stay suspended (never asked); switch meaning>kanji on with set_directions to ask them too.",
  },
  {
    at: "2026-12-03T20:43Z",
    languages: ["ja"],
    text: "Staged directions: a new word starts with kana>meaning only. Kanji directions open once that is stable for 7 days, meaning>kana after 21, at most 5 words a day (session_start unlocked_today). To open one early, review it or nudge its card (sooner). For a word usually written in kana, switch its kanji directions off (set_directions).",
  },
  {
    at: "2026-12-03T20:43Z",
    languages: ["de", "en", "pt", "ar"],
    text: "Staged directions: a new word starts with recognition only. Production (meaning first) opens once that is stable for 21 days, at most 5 words a day (session_start unlocked_today). To open one early, review it or nudge its card (sooner).",
  },
  {
    at: "2026-12-03T20:43Z",
    text: "session_end exercises: log each prompt you asked and how it went. Prompts used before are reported, so you can vary them; search the log with teaching_items exercises.",
  },
  {
    at: "2026-12-03T20:43Z",
    text: "teaching_items export: handoff, settled and vocabulary as markdown, to replace documents you keep by hand.",
  },
  {
    at: "2026-12-03T20:43Z",
    text: "Tag word notes topic:<name> (one per note): session_start topics shows, per topic, what is known by ear and in production and the weakest words.",
  },
  {
    at: "2026-12-03T20:43Z",
    text: "Look-alikes: nudge suspend with reason group:<name> parks a card until another note gets the tag group:<name>; session_start then lists it under unparked_cards.",
  },
  {
    at: "2026-12-03T20:43Z",
    text: "Smaller: front_contains that matches no sentence lists word_candidates; session_end append keeps the lesson's ended_at; a lesson that saved nothing no longer moves since.",
  },
  {
    at: "2026-12-03T20:43Z",
    languages: ["ja"],
    text: "Typed answers: kana and kanji in one answer are graded as two directions, and the kana typed before the keyboard converted it to kanji counts for the reading.",
  },
];

/** The entries for `language` announced after `since` (the last lesson's start), at most a month old. */
export function changesSince(language: string, since: number, now: number, log = CHANGELOG) {
  return log
    .filter((c) => {
      const at = Date.parse(c.at);
      return at > since && at > now - MAX_AGE && at <= now && (!c.languages || c.languages.includes(language));
    })
    .map((c) => `${c.at.slice(0, 16).replace("T", " ")} UTC: ${c.text}`);
}
