import assert from "node:assert/strict";
import { describe, it } from "node:test";

function pluralAgents(n: number): string {
  if (n % 10 === 1 && n % 100 !== 11) return `${n} агент`;
  if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) return `${n} агента`;
  return `${n} агентов`;
}

function kindOf(key: string): string {
  return key.split(":")[0] || "";
}

describe("agent chat ui helpers", () => {
  it("pluralizes agent count", () => {
    assert.equal(pluralAgents(1), "1 агент");
    assert.equal(pluralAgents(3), "3 агента");
    assert.equal(pluralAgents(5), "5 агентов");
  });

  it("parses selection keys", () => {
    assert.equal(kindOf("dm:ork"), "dm");
    assert.equal(kindOf("group:general"), "group");
  });
});