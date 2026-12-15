import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isForeignLkAnalystChatDataTransfer } from "../connection-foreign";

describe("LK analyst chat foreign transfer warning", () => {
  it("flags anthropic, perplexity and foreign openai hosts", () => {
    assert.equal(isForeignLkAnalystChatDataTransfer("anthropic", null), true);
    assert.equal(isForeignLkAnalystChatDataTransfer("perplexity", null), true);
    assert.equal(isForeignLkAnalystChatDataTransfer("evo", "https://api.evo-ai.ru"), false);
    assert.equal(
      isForeignLkAnalystChatDataTransfer("openai_compatible", "https://api.openai.com/v1/chat/completions"),
      true,
    );
    assert.equal(
      isForeignLkAnalystChatDataTransfer("openai_compatible", "https://lk.example.ru/v1/chat/completions"),
      false,
    );
  });
});