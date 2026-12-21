import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assignmentNotificationId,
  parseReadTarget,
  ttLkNotificationId,
} from "../../src/notifications/ids";

describe("lk unified bell ids", () => {
  it("round-trips tt lk id", () => {
    const id = "550e8400-e29b-41d4-a716-446655440000";
    assert.equal(parseReadTarget(ttLkNotificationId(id))?.table, "tt_lk");
  });

  it("round-trips assignment id", () => {
    const id = "660e8400-e29b-41d4-a716-446655440001";
    assert.equal(parseReadTarget(assignmentNotificationId(id))?.id, id);
  });

  it("ignores act ids for read", () => {
    assert.equal(parseReadTarget("ork:act:abc:question:1"), null);
  });
});