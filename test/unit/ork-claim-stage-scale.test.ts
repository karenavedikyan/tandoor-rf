import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildClaimStageHistory,
  buildClaimStageScale,
  claimExpertEngaged,
} from "../../src/ork/claim-stage-scale";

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

  it("includes M branch when history has M stages", () => {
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
    const names = scale.map((s) => s.name);
    assert.ok(names.some((n) => n.includes("Механика")));
    assert.ok(!names.includes("Ветка не нужна"));
  });

  it("shows branch-not-needed for defect without M/F", () => {
    const scale = buildClaimStageScale({ currentStage: "P4", claimType: "defect", history: [] });
    assert.ok(scale.some((s) => s.name === "Ветка не нужна"));
  });

  it("detects expert from P3 in history", () => {
    const history = buildClaimStageHistory(
      [
        {
          kind: "claim_upsert",
          payload: { stage: "P3" },
          agent_code: "coordinator",
          created_at: new Date("2026-12-10T10:00:00Z"),
        },
      ],
      catalog,
    );
    assert.equal(
      claimExpertEngaged({ currentStage: "P4", claimType: "defect", agentBlocks: [], history }),
      true,
    );
  });
});