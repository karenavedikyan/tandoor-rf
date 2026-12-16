import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nextCustomStageCode } from "../../src/ork/stage-registry";

describe("ork stage registry", () => {
  it("assigns next free code within group", () => {
    const existing = ["P1", "P2", "P7", "P8", "M1", "M5", "F3"];
    assert.equal(nextCustomStageCode("P", existing), "P3");
    assert.equal(nextCustomStageCode("M", existing), "M2");
    assert.equal(nextCustomStageCode("F", existing), "F1");
    assert.equal(nextCustomStageCode("P", [...existing, "P3", "P4", "P5", "P6"]), "P9");
  });
});