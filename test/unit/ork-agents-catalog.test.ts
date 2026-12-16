import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agentTitleAfterUpsert,
  parseAgentZoneCategories,
  parseAgentZoneStages,
} from "../../src/ork/agents-catalog";

describe("ork agents catalog", () => {
  it("does not replace a human title with the agent code on conflict", () => {
    assert.equal(agentTitleAfterUpsert("coordinator", "coordinator", "Координатор"), "Координатор");
    assert.equal(agentTitleAfterUpsert("Механика", "mechanics_agent", "Координатор"), "Механика");
    assert.equal(agentTitleAfterUpsert("", "coordinator", "Координатор"), "Координатор");
  });

  it("validates agent zone stages and categories", () => {
    assert.deepEqual(parseAgentZoneStages(["P1", "M4"], "stages"), ["P1", "M4"]);
    assert.deepEqual(parseAgentZoneCategories(["vh", "MK"], "categories"), ["VH", "MK"]);
    assert.equal(parseAgentZoneStages(undefined, "stages"), undefined);
    assert.throws(() => parseAgentZoneStages(["P0"], "stages"), /неизвестный этап/);
    assert.throws(() => parseAgentZoneCategories(["XX"], "categories"), /неизвестная категория/);
  });
});