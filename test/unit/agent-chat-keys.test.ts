import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { apiKeyHashesMatch, generateAgentApiKey, hashAgentApiKey } from "../../src/agent-chat/keys";

describe("agent chat keys", () => {
  it("generates verifyable keys", () => {
    const key = generateAgentApiKey();
    assert.ok(key.length >= 32);
    const hash = hashAgentApiKey(key);
    assert.equal(hash.length, 64);
    assert.equal(apiKeyHashesMatch(hash, key), true);
    assert.equal(apiKeyHashesMatch(hash, key + "x"), false);
  });
});