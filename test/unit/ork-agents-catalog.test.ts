import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentTitleAfterUpsert } from "../../src/ork/agents-catalog";

describe("ork agents catalog", () => {
  it("does not replace a human title with the agent code on conflict", () => {
    assert.equal(agentTitleAfterUpsert("coordinator", "coordinator", "Координатор"), "Координатор");
    assert.equal(agentTitleAfterUpsert("Механика", "mechanics_agent", "Координатор"), "Механика");
    assert.equal(agentTitleAfterUpsert("", "coordinator", "Координатор"), "Координатор");
  });
});