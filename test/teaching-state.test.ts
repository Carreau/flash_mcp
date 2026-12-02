import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { type ResultRow, judge, proposeStatus } from "../src/model/teaching";
import { DAY, makeUser, testClock } from "./helpers";

// Teaching state (plan.md, teacher requests of 2026-12-02, item 1).

const time = testClock("2026-12-01T18:00:00Z");
let ja: Store;
let de: StoreDe;
/** The optional `teaching` key of a session_start / session_end result. */
const teach = (x: unknown) => (x as { teaching?: unknown }).teaching;

beforeEach(async () => {
  time.reset();
  const userId = await makeUser();
  ja = new Store(env.DB, userId, time.clock);
  de = new StoreDe(env.DB, userId, time.clock);
});

const r = (session_id: string, result: ResultRow["result"], o: Partial<ResultRow> = {}): ResultRow => ({
  session_id,
  result,
  hint_step: 0,
  by_ear: true,
  first_try: result === "right" || result === "unprompted",
  at: 0,
  ...o,
});

describe("status rules", () => {
  it("judges results per kind; typed and with_screen are neutral", () => {
    expect(judge("grammar", r("a", "right"))).toBe("clean");
    expect(judge("grammar", r("a", "right_after_hint", { hint_step: 1, first_try: true }))).toBe("clean");
    expect(judge("grammar", r("a", "right_after_hint", { hint_step: 2 }))).toBe("slip");
    expect(judge("grammar", r("a", "right", { by_ear: false }))).toBe("neutral");
    expect(judge("grammar", r("a", "typed"))).toBe("neutral");
    expect(judge("grammar", r("a", "with_screen"))).toBe("neutral");
    expect(judge("phrase_em", r("a", "right"))).toBe("neutral");
    expect(judge("phrase_em", r("a", "unprompted"))).toBe("clean");
    expect(judge("listening", r("a", "right"))).toBe("clean");
    expect(judge("listening", r("a", "wrong"))).toBe("slip");
  });

  it("new → confirm_once → solid over two clean sessions; slips step down", () => {
    const item = (status: Parameters<typeof proposeStatus>[0]["status"], changed = 0) => ({
      kind: "grammar" as const,
      status,
      status_changed_at: changed,
    });
    expect(proposeStatus(item("new"), [r("s1", "right", { at: 1 })], "s1")).toMatchObject({ to: "confirm_once" });
    expect(
      proposeStatus(item("confirm_once"), [r("s1", "right", { at: 1 }), r("s2", "right", { at: 2 })], "s2"),
    ).toMatchObject({ to: "solid" });
    // A slip in the latest session blocks it, and a confirm_once item goes back to the queue.
    expect(
      proposeStatus(item("confirm_once"), [r("s1", "right", { at: 1 }), r("s2", "wrong", { at: 2 })], "s2"),
    ).toMatchObject({ to: "queue" });
    // Two clean sessions in one session don't count twice.
    expect(proposeStatus(item("confirm_once"), [r("s1", "right", { at: 1 }), r("s1", "right", { at: 2 })], "s1")).toBe(
      null,
    );
    // Solid → first_slip → demoted (second slip in another session); a clean session recovers.
    expect(proposeStatus(item("solid"), [r("s1", "wrong", { at: 5 })], "s1")).toMatchObject({ to: "first_slip" });
    expect(
      proposeStatus(item("first_slip", 5), [r("s1", "wrong", { at: 5 }), r("s2", "wrong", { at: 9 })], "s2"),
    ).toMatchObject({ to: "demoted" });
    expect(
      proposeStatus(item("first_slip", 5), [r("s1", "wrong", { at: 5 }), r("s2", "right", { at: 9 })], "s2"),
    ).toMatchObject({ to: "solid" });
    // A demoted item needs two clean sessions after its last slip.
    const hist = [r("s1", "right", { at: 1 }), r("s2", "wrong", { at: 2 }), r("s3", "right", { at: 3 })];
    expect(proposeStatus(item("demoted"), hist, "s3")).toMatchObject({ to: "confirm_once" });
    expect(proposeStatus(item("confirm_once"), [...hist, r("s4", "right", { at: 4 })], "s4")).toMatchObject({
      to: "solid",
    });
    // Typed results never promote.
    expect(proposeStatus(item("new"), [r("s1", "typed", { at: 1 })], "s1")).toBe(null);
  });
});

describe("session_end and session_start", () => {
  it("writes items, results and the plan; session_start returns them; proposals apply on request", async () => {
    const s1 = await ja.sessionStart({ include_due: false });
    expect(s1).not.toHaveProperty("teaching");
    const end1 = await ja.sessionEnd(s1.session_id, {
      items: [
        {
          id: "i-adj-past",
          kind: "grammar",
          title: "い-adjective past, production",
          rule: "すずしかった, not すずしいでした",
          next_action: "two builds cold: ながかった, いそがしかった",
          priority: 5,
        },
        { id: "nihongo-de", kind: "phrase_em", title: "…は日本語で何ですか", tags: ["red-thread"] },
      ],
      item_results: [
        { item_id: "i-adj-past", result: "right", note: "ながかった" },
        { item_id: "nihongo-de", result: "unprompted" },
        { item_id: "nope", result: "right" },
      ],
      plan: {
        scene: "post office and bank",
        steps: [{ text: "cold: how do you say 'stamp'?", item_ids: ["nihongo-de"], short_session: true }],
      },
    });
    expect(teach(end1)).toMatchObject({
      items_created: ["i-adj-past", "nihongo-de"],
      results_saved: 2,
      plan_saved: true,
      status_proposals: [
        { item_id: "i-adj-past", from: "new", to: "confirm_once", applied: false },
        { item_id: "nihongo-de", from: "new", to: "confirm_once", applied: false },
      ],
      problems: [{ field: "item_results", item_id: "nope" }],
    });

    time.now += DAY;
    const s2 = await ja.sessionStart({ include_due: false, compact: true });
    expect(teach(s2)).toMatchObject({
      plan: { scene: "post office and bank", steps: [{ item_ids: ["nihongo-de"], short_session: true }] },
      queue: [
        {
          id: "i-adj-past",
          status: "new",
          next_action: "two builds cold: ながかった, いそがしかった",
          latest: { result: "right" },
        },
        { id: "nihongo-de", status: "new" },
      ],
      red_thread: [{ id: "nihongo-de", latest: { result: "unprompted" } }],
      items_by_status: { new: 2 },
    });
    // The lesson with only teaching writes counts as a lesson: since starts there.
    expect(s2.since).toBe(new Date(s1.now as string).toISOString());

    // Teacher confirms one status explicitly, accepts the rest.
    const end2 = await ja.sessionEnd(s2.session_id, {
      items: [{ id: "i-adj-past", status: "confirm_once" }],
      item_results: [
        { item_id: "i-adj-past", result: "right" },
        { item_id: "nihongo-de", result: "unprompted" },
      ],
      accept_status_proposals: true,
    });
    expect(teach(end2)).toMatchObject({
      items_updated: ["i-adj-past"],
      status_proposals: [{ item_id: "nihongo-de", from: "new", to: "solid", applied: true }],
    });
    const listed = await ja.teachingItems({});
    expect(listed.items.map((i) => [i.id, i.status, i.results.length])).toEqual([
      ["i-adj-past", "confirm_once", 2],
      ["nihongo-de", "solid", 2],
    ]);
  });

  it("dry_run reports without writing; validation errors write nothing", async () => {
    const s = await ja.sessionStart({ include_due: false });
    const dry = await ja.sessionEndDryRun(s.session_id, {
      items: [{ id: "x", kind: "grammar", title: "X" }],
      item_results: [{ item_id: "x", result: "wrong" }],
    });
    expect(teach(dry)).toMatchObject({ items_created: ["x"], results_saved: 1 });
    expect((await ja.teachingItems({})).items).toEqual([]);
    await expect(ja.sessionEnd(s.session_id, { items: [{ id: "y" }] })).rejects.toThrow(/needs kind and title/);
    await expect(
      ja.sessionEnd(s.session_id, {
        items: [{ id: "y", kind: "grammar", title: "Y" }],
        item_results: [{ item_id: "y", result: "right", hint_step: 9 }],
      }),
    ).rejects.toThrow(/hint_step/);
    await expect(
      ja.sessionEnd(s.session_id, { items: [{ id: "has space", kind: "grammar", title: "Y" }] }),
    ).rejects.toThrow(/slug/);
    expect((await ja.teachingItems({})).items).toEqual([]);
  });

  it("teaching_items upserts and filters; languages are separate; the debug view lists plans", async () => {
    const up = await ja.teachingItems({
      upsert: [
        { id: "a", kind: "listening", title: "Polarity by ear", tags: ["ear"] },
        { id: "b", kind: "grammar", title: "で vs に", status: "queue" },
      ],
    });
    expect(up.created).toEqual(["a", "b"]);
    expect((await ja.teachingItems({ tag: "ear" })).items.map((i) => i.id)).toEqual(["a"]);
    expect((await ja.teachingItems({ status: ["queue"] })).items.map((i) => i.id)).toEqual(["b"]);
    expect((await ja.teachingItems({ upsert: [{ id: "a", next_action: "two sentences" }] })).updated).toEqual(["a"]);
    expect((await ja.teachingItems({ ids: ["a"] })).items[0]).toMatchObject({
      title: "Polarity by ear",
      next_action: "two sentences",
    });
    expect((await de.teachingItems({})).items).toEqual([]);

    const s = await de.sessionStart({ include_due: false });
    await de.sessionEnd(s.session_id, {
      items: [{ id: "der-die-das", kind: "grammar", title: "Artikel" }],
      plan: { steps: [{ text: "Artikel üben" }] },
    });
    const view = await de.teachingView();
    expect(view.items.map((i) => i.id)).toEqual(["der-die-das"]);
    expect(view.plans[0]).toMatchObject({ steps: [{ text: "Artikel üben" }] });
    expect((await ja.teachingView()).plans).toEqual([]);
  });

  it("teaching_items writes the plan between lessons without opening a session", async () => {
    const before = await env.DB.prepare(`SELECT COUNT(*) AS n FROM study_sessions`).first<{ n: number }>();
    await ja.teachingItems({ upsert: [{ id: "otsuri", kind: "phrase_em", title: "おつりをください" }] });
    const res = await ja.teachingItems({
      plan: { scene: "bakery", steps: [{ text: "ask for change", item_ids: ["otsuri", "nope"] }] },
    });
    expect(res).toMatchObject({
      plan_saved: true,
      items: [],
      problems: [{ field: "plan.steps", item_id: "nope" }],
    });
    const after = await env.DB.prepare(`SELECT COUNT(*) AS n FROM study_sessions`).first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
    const s = await ja.sessionStart({ include_due: false });
    expect(teach(s)).toMatchObject({ plan: { scene: "bakery", steps: [{ text: "ask for change" }] } });
    expect((teach(s) as { plan: object }).plan).not.toHaveProperty("session_id");
  });

  it("the queue is sorted by priority first, status breaks ties", async () => {
    await ja.teachingItems({
      upsert: [
        { id: "passing", kind: "grammar", title: "in passing", status: "confirm_once" },
        { id: "promised", kind: "grammar", title: "promised for next lesson", status: "queue", priority: 100 },
        { id: "slip", kind: "grammar", title: "slipped", status: "first_slip" },
      ],
    });
    const s = await ja.sessionStart({ include_due: false });
    expect((teach(s) as { queue: { id: string; priority?: number }[] }).queue).toEqual([
      expect.objectContaining({ id: "promised", priority: 100 }),
      expect.objectContaining({ id: "slip" }),
      expect.objectContaining({ id: "passing" }),
    ]);
  });

  it("note_refs link notes by content, in teaching_items and session_end; misses are problems", async () => {
    const [w] = await ja.addWords("JP", [{ kana: "おつり", meaning: "change (money)" }]);
    const [b] = await ja.addBasic("JP", [
      { front: "まだ{思|おも|思う}い{出|だ|出す}せません", back: "I still can't recall" },
    ]);
    const up = await ja.teachingItems({
      upsert: [
        { id: "otsuri", kind: "phrase_em", title: "おつり", note_refs: [{ kana: "おつり" }, { kana: "ないです" }] },
      ],
    });
    expect(up.items[0]).toMatchObject({ id: "otsuri", note_ids: [w!.note_id] });
    expect(up.problems).toEqual([expect.objectContaining({ item_id: "otsuri", field: "items[0].note_refs[1]" })]);

    const s = await ja.sessionStart({ include_due: false });
    const end = await ja.sessionEnd(s.session_id, {
      items: [{ id: "otsuri", note_refs: [{ front_contains: "思い出せません" }] }],
    });
    expect(teach(end)).toMatchObject({ items_updated: ["otsuri"] });
    expect((await ja.teachingItems({ ids: ["otsuri"] })).items[0]!.note_ids).toEqual([w!.note_id, b!.note_id]);

    // A word language resolves its own content fields.
    await de.addWords("D", [{ lemma: "das Wechselgeld", meaning: "change (money)" }] as never);
    const de1 = await de.teachingItems({
      upsert: [{ id: "wechsel", kind: "phrase_em", title: "Wechselgeld", note_refs: [{ lemma: "Wechselgeld" }] }],
    });
    expect(de1.items[0]!.note_ids).toHaveLength(1);
  });
});
