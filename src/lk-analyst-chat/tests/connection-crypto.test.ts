import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decryptLkAnalystChatApiKey,
  encryptLkAnalystChatApiKey,
  isLkAnalystChatSecretConfigured,
  maskLkAnalystChatApiKey,
} from "../connection-crypto";

describe("LK analyst chat connection crypto", () => {
  const env = { LK_ANALYST_CHAT_SECRET_KEY: "synthetic-secret-for-unit-tests-32" };

  it("detects configured secret", () => {
    assert.equal(isLkAnalystChatSecretConfigured(env), true);
    assert.equal(isLkAnalystChatSecretConfigured({}), false);
  });

  it("encrypts and decrypts without exposing plaintext in ciphertext", () => {
    const plain = "sk-test-key-value-0123456789";
    const encrypted = encryptLkAnalystChatApiKey(plain, env);
    assert.equal(encrypted.includes(plain), false);
    assert.equal(decryptLkAnalystChatApiKey(encrypted, env), plain);
  });

  it("masks keys for display", () => {
    assert.equal(maskLkAnalystChatApiKey("abcd1234secret"), "••••cret");
    assert.equal(maskLkAnalystChatApiKey("ab"), "••••");
  });
});