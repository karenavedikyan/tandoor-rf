import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDashAmountShort, formatDashDurationMs } from "../../src/ork/dashboard.js";

describe("ork dashboard formatters", () => {
  it("formats amount in thousands", () => {
    assert.equal(formatDashAmountShort(200_000), "200 тыс.");
    assert.equal(formatDashAmountShort(176_500), "177 тыс.");
  });

  it("formats duration", () => {
    assert.equal(formatDashDurationMs(75 * 60_000), "1 ч 15 мин");
    assert.equal(formatDashDurationMs(162 * 60_000), "2 ч 42 мин");
  });
});