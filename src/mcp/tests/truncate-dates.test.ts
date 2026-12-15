import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { truncateForMcp } from "../truncate";

describe("truncateForMcp dates", () => {
  it("serializes Date as ISO string", () => {
    const d = new Date("2026-03-15T12:00:00.000Z");
    assert.equal(truncateForMcp(d), "2026-03-15T12:00:00.000Z");
  });

  it("returns null for invalid Date", () => {
    assert.equal(truncateForMcp(new Date(Number.NaN)), null);
  });

  it("serializes nested dates in objects", () => {
    const out = truncateForMcp({
      items: [{ updated_at: new Date("2026-01-02T03:04:05.006Z") }],
    }) as { items: Array<{ updated_at: string }> };
    assert.equal(out.items[0]!.updated_at, "2026-01-02T03:04:05.006Z");
  });
});