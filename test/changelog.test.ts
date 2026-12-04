import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { changesSince } from "../src/changelog";
import { Store } from "../src/db/store";
import { StoreDe } from "../src/db/store-de";
import { DAY, HOUR, makeUser, testClock } from "./helpers";

// session_start `changes`: what is new for the teacher since the last saved lesson (src/changelog.ts).

const at = (s: string) => Date.parse(s);

describe("changelog", () => {
  it("keeps the entries of this language since the last lesson, at most a month old", () => {
    const log = [
      { at: "2026-12-05T10:00Z", text: "new" },
      { at: "2026-12-05T10:00Z", languages: ["ja"], text: "ja only" },
      { at: "2026-12-01T10:00Z", text: "old" },
    ];
    const now = at("2026-12-06T10:00Z");
    expect(changesSince("ja", at("2026-12-02T10:00Z"), now, log)).toEqual([
      "2026-12-05 10:00 UTC: new",
      "2026-12-05 10:00 UTC: ja only",
    ]);
    expect(changesSince("de", at("2026-11-30T10:00Z"), now, log)).toEqual([
      "2026-12-05 10:00 UTC: new",
      "2026-12-01 10:00 UTC: old",
    ]);
    expect(changesSince("de", at("2026-12-05T11:00Z"), now, log)).toEqual([]);
    expect(changesSince("de", 0, now + 40 * DAY, log)).toEqual([]);
  });

  it.each([
    ["ja", Store],
    ["de", StoreDe],
  ] as const)("session_start (%s): after an update, until a lesson is saved", async (code, S) => {
    // A lesson a day before this release, the next ones after it.
    const time = testClock("2026-12-01T09:00:00Z");
    time.reset();
    const s = new S(env.DB, await makeUser(), time.clock) as Store;
    const start = async () =>
      (await s.sessionStart({ include_due: false })) as unknown as { session_id: string; changes?: { list: string[] } };
    const first = await start();
    expect(first.changes).toBeUndefined();
    await s.sessionEnd(first.session_id, { lesson_note: "one" });
    time.now += 4 * DAY;
    const looked = await start();
    expect(looked.changes!.list.join("\n")).toContain("Staged directions");
    if (code === "de") expect(looked.changes!.list.join("\n")).not.toMatch(/kana|kanji/);
    await s.sessionEnd(looked.session_id, {}); // nothing saved: still news
    time.now += HOUR;
    const second = await start();
    expect(second.changes!.list).toEqual(looked.changes!.list);
    await s.sessionEnd(second.session_id, { lesson_note: "two" });
    time.now += HOUR;
    expect((await start()).changes).toBeUndefined();
  });
});
