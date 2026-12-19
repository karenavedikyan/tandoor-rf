import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isUuidDedupeKey } from "../../src/admin-tasks/keys";

describe("admin tasks dedupe keys", () => {
  it("accepts uuid and rejects arbitrary test keys", () => {
    assert.equal(isUuidDedupeKey("q-test-1"), false);
    assert.equal(isUuidDedupeKey("550e8400-e29b-41d4-a716-446655440000"), true);
  });
});