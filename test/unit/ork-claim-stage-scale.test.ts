import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildClaimStageHistory, buildClaimStageScale } from "../../src/ork/claim-stage-scale";
import { orkStageScaleShortTitle } from "../../src/ork/stage-catalog";

describe("ork claim stage scale", () => {
  const catalog = [
    { code: "coordinator", title: "Координатор" },
    { code: "mechanics_agent", title: "Механика" },
  ];

  it("builds history from claim_upsert stages", () => {
    const history = buildClaimStageHistory(
      [
        {
          kind: "claim_upsert",
          payload: { stage: "P1" },
          agent_code: "coordinator",
          created_at: new Date("2026-12-10T08:00:00Z"),
        },
        {
          kind: "claim_upsert",
          payload: { stage: "P2" },
          agent_code: "coordinator",
          created_at: new Date("2026-12-10T09:00:00Z"),
        },
        { kind: "comment", payload: {}, agent_code: null, created_at: new Date("2026-12-10T10:00:00Z") },
      ],
      catalog,
    );
    assert.equal(history.length, 2);
    assert.equal(history[0]!.stage, "P1");
    assert.equal(history[1]!.agent_title, "Координатор");
  });

  it("collapses M branch into one node", () => {
    const history = buildClaimStageHistory(
      [
        {
          kind: "claim_upsert",
          payload: { stage: "M1" },
          agent_code: "mechanics_agent",
          created_at: new Date("2026-12-10T10:00:00Z"),
        },
      ],
      catalog,
    );
    const scale = buildClaimStageScale({ currentStage: "M1", claimType: "defect", history });
    const branchSteps = scale.filter((s) => s.kind === "branch");
    assert.equal(branchSteps.length, 1);
    assert.equal(branchSteps[0]!.code, "M1–M5");
    assert.equal(scale.filter((s) => s.code === "M2").length, 0);
  });

  it("shows branch-not-needed for defect without M/F", () => {
    const scale = buildClaimStageScale({ currentStage: "P4", claimType: "defect", history: [] });
    const branch = scale.find((s) => s.kind === "branch");
    assert.equal(branch?.branch?.variant, "none");
    assert.equal(branch?.title, "Ветка не нужна");
    assert.equal(branch?.dot, "empty");
  });

  it("does not mark P4+ done while current stage is on factory branch", () => {
    const scale = buildClaimStageScale({ currentStage: "F2", claimType: "defect", history: [] });
    const p4 = scale.find((s) => s.code === "P4");
    const branch = scale.find((s) => s.kind === "branch");
    assert.equal(branch?.state, "current");
    assert.equal(p4?.state, "pending");
  });

  it("uses catalog scaleShort on main scale steps", () => {
    const scale = buildClaimStageScale({ currentStage: "P6", claimType: "defect", history: [] });
    const p6 = scale.find((s) => s.code === "P6");
    assert.equal(p6?.title, orkStageScaleShortTitle("P6"));
    assert.equal(p6?.title, "Контроль сроков");
  });
});