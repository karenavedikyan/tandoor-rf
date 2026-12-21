import assert from "node:assert/strict";
import test from "node:test";
import { orkClaimLkBody, ORK_CLAIM_STAGE_EVENT } from "../../src/ork/claim-lk-event-types";

test("orkClaimLkBody prefixes claim number", () => {
  assert.equal(orkClaimLkBody("1058109", "Розничный клиент"), "Рекламация №1058109 · Розничный клиент");
});

test("ORK event types are distinct", () => {
  assert.match(ORK_CLAIM_STAGE_EVENT, /^ork\.claim\./);
});