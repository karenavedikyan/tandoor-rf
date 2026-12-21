import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const handoff = require("../../public/ork-claim-handoff-ui.js");

describe("ork-claim-handoff-ui", () => {
  it("canShowHandoffButton respects states", () => {
    assert.equal(handoff.canShowHandoffButton({ state: "your_turn_approval", mineApprovalId: "apr_x" }), true);
    assert.equal(handoff.canShowHandoffButton({ state: "wait_approval", canEscalateHandoff: true, pendingApprovalId: "a" }), true);
    assert.equal(handoff.canShowHandoffButton({ state: "wait_approval", canEscalateHandoff: false }), false);
  });

  it("filterAssignees excludes viewer and search", () => {
    const items = [
      { user_id: "u1", full_name: "Иванов", subtitle: "head" },
      { user_id: "u2", full_name: "Петров", subtitle: "exec" },
    ];
    const out = handoff.filterAssignees(items, { viewerId: "u1", q: "петр" });
    assert.equal(out.length, 1);
    assert.equal(out[0]!.user_id, "u2");
  });

  it("resolveHandoffContext for wait approval", () => {
    const ctx = handoff.resolveHandoffContext({
      viewerUserId: "admin",
      pres: { state: "wait_approval" },
      data: {
        can_edit_approval_route: true,
        approvals: [
          {
            id: "apr_1",
            status: "pending",
            question: "Q",
            approvers: [{ name: "Other", userId: "u2", decision: null, closed_without_decision: false }],
          },
        ],
      },
      mine: [],
    });
    assert.equal(ctx.showButton, true);
    assert.equal(ctx.pendingApprovalId, "apr_1");
    assert.equal(ctx.mode, "wait");
  });
});