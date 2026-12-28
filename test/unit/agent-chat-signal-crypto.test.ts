import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decryptAgentChatSignalToken,
  encryptAgentChatSignalToken,
  isAgentChatSignalSecretConfigured,
} from "../../src/agent-chat/signal-crypto";

const ENV = { LK_ANALYST_CHAT_SECRET_KEY: "test-secret-key-32bytes-min!!" };

describe("agent chat signal crypto", () => {
  it("requires secret key", () => {
    assert.equal(isAgentChatSignalSecretConfigured({}), false);
    assert.throws(() => encryptAgentChatSignalToken("tok", {}));
  });

  it("round-trips token with distinct AAD from lk-analyst-chat", () => {
    assert.equal(isAgentChatSignalSecretConfigured(ENV), true);
    const enc = encryptAgentChatSignalToken("my-hook-token-12345678", ENV);
    assert.ok(enc.includes("."));
    assert.equal(decryptAgentChatSignalToken(enc, ENV), "my-hook-token-12345678");
  });
});