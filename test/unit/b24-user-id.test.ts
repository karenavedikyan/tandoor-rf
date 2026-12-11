import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectiveB24UserId, isInternalLkRole, parseUserB24UserId } from "../../src/shared/b24-user-id";
import { USER_ROLES } from "../../src/shared/user";

describe("b24 user id helpers", () => {
  it("treats USER_ROLES as internal staff", () => {
    for (const role of USER_ROLES) {
      assert.equal(isInternalLkRole(role), true);
    }
    assert.equal(isInternalLkRole("client"), false);
  });

  it("prefers users.b24 over ork_profiles fallback", () => {
    assert.equal(effectiveB24UserId(5, 9, true), 5);
    assert.equal(effectiveB24UserId(null, 9, true), 9);
    assert.equal(effectiveB24UserId(null, 9, false), null);
  });

  it("parseUserB24UserId rejects invalid values", () => {
    assert.equal(parseUserB24UserId(12), 12);
    assert.equal(parseUserB24UserId("34"), 34);
    assert.equal(parseUserB24UserId(null), null);
    assert.equal(parseUserB24UserId(0), undefined);
    assert.equal(parseUserB24UserId("abc"), undefined);
  });
});