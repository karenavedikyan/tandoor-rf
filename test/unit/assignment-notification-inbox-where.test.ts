import assert from "node:assert/strict";
import test from "node:test";
import { buildAssignmentNotificationInboxWhere } from "../../src/access/assignments";

test("ROP inbox where applies team visibility not bare EXISTS delegations", () => {
  const params: unknown[] = [];
  const sql = buildAssignmentNotificationInboxWhere({ id: "rop-user", role: "rop" }, params);
  assert.match(sql, /delegations d WHERE d\.id=n\.delegation_id AND/);
  assert.match(sql, /rop_team_members/);
  assert.equal(params[0], "rop-user");
});