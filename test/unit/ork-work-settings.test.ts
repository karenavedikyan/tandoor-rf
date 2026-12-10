import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isUrgentApproval, nextWorkStartAt } from "../../src/ork/work-settings";

function msk(y: number, m: number, d: number, h: number, min: number): Date {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const utcGuess = new Date(Date.UTC(y, m - 1, d, h, min));
  const p = Object.fromEntries(fmt.formatToParts(utcGuess).map((x) => [x.type, x.value]));
  const gotH = Number(p.hour);
  const gotM = Number(p.minute);
  const delta = (h - gotH) * 60 + (min - gotM);
  return new Date(utcGuess.getTime() + delta * 60_000);
}

describe("isUrgentApproval (MSK, work 09:00–18:00)", () => {
  const start = "09:00";
  const end = "18:00";

  it("evening: due tomorrow 08:00 is urgent", () => {
    const now = msk(2026, 12, 10, 20, 0);
    const due = msk(2026, 12, 11, 8, 0);
    assert.equal(isUrgentApproval(due, now, start, end), true);
  });

  it("evening: due tomorrow 12:00 is not urgent", () => {
    const now = msk(2026, 12, 10, 20, 0);
    const due = msk(2026, 12, 11, 12, 0);
    assert.equal(isUrgentApproval(due, now, start, end), false);
  });

  it("after midnight night: due before morning start is urgent", () => {
    const now = msk(2026, 12, 11, 1, 30);
    const due = msk(2026, 12, 11, 8, 30);
    assert.equal(isUrgentApproval(due, now, start, end), true);
  });

  it("overdue is urgent", () => {
    const now = msk(2026, 12, 11, 10, 0);
    const due = msk(2026, 12, 11, 9, 30);
    assert.equal(isUrgentApproval(due, now, start, end), true);
  });

  it("no due date is not urgent", () => {
    const now = msk(2026, 12, 10, 20, 0);
    assert.equal(isUrgentApproval(null, now, start, end), false);
  });

  it("nextWorkStartAt moves to tomorrow when after hours", () => {
    const now = msk(2026, 12, 10, 20, 0);
    const next = nextWorkStartAt(now, start);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(next);
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    assert.equal(map.day, "11");
    assert.equal(map.hour, "09");
  });
});