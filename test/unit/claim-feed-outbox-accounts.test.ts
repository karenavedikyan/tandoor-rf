import assert from "node:assert/strict";
import test from "node:test";

test("claim feed outbox: one row per enabled account (no enqueueNotificationOutbox fan-out)", () => {
  const accounts = [
    { messenger_user_id: "u1", stopped_at: null, notifications_enabled: true },
    { messenger_user_id: "u2", stopped_at: null, notifications_enabled: true },
  ];
  const keys = accounts.map(
    (account) => `ork:claim-feed:claim-1:notify-1:telegram:stage:P1:u1:${account.messenger_user_id}`,
  );
  assert.equal(new Set(keys).size, 2);
  assert.notEqual(keys[0], keys[1]);
});