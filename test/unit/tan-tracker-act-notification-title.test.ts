import assert from "node:assert/strict";
import test from "node:test";
import { tanTrackerTransferActTitle } from "../../src/tan-tracker/act-notification-title";

test("tanTrackerTransferActTitle: observer does not get overdue title", () => {
  const overdue = Date.now() - 60_000;
  assert.equal(
    tanTrackerTransferActTitle({
      dueAt: overdue,
      status: "in_transit",
      pendingId: "other-party",
      holderId: "holder",
      actorPartyId: "viewer",
    }),
    null,
  );
});

test("tanTrackerTransferActTitle: holder sees overdue when their turn", () => {
  const overdue = Date.now() - 60_000;
  assert.equal(
    tanTrackerTransferActTitle({
      dueAt: overdue,
      status: "in_transit",
      pendingId: null,
      holderId: "me",
      actorPartyId: "me",
    }),
    "Просрочена передача",
  );
});

test("tanTrackerTransferActTitle: pending recipient sees receive title", () => {
  assert.equal(
    tanTrackerTransferActTitle({
      dueAt: Date.now() + 86_400_000,
      status: "in_transit",
      pendingId: "me",
      holderId: "holder",
      actorPartyId: "me",
    }),
    "Ожидает вашего получения",
  );
});