import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccessContext } from "../../access/types";
import { setLkAnalystChatProviderForTests, type LkAnalystChatProvider } from "../provider";
import { verifyToolProviderConnection } from "../connection-verify";

const adminContext = {
  userId: "11111111-1111-4111-8111-111111111111",
  role: "admin",
  status: "active",
} as AccessContext;

function mockProvider(
  script: import("../provider").LkAnalystStreamChunk[],
): LkAnalystChatProvider {
  return {
    async *streamTurn() {
      for (const chunk of script) yield chunk;
    },
  };
}

describe("LK analyst chat connection verify (tool loop)", () => {
  it("fails when scope_summary is not called", async () => {
    setLkAnalystChatProviderForTests(
      mockProvider([{ type: "turn_complete", turn: { kind: "message", content: "ok" } }]),
    );
    const pool = { query: async () => ({ rows: [] }) } as never;
    const message = await verifyToolProviderConnection({
      pool,
      accessContext: adminContext,
      providerKind: "openai_compatible",
      apiUrl: "http://127.0.0.1:9/v1/chat/completions",
      apiKey: "synthetic-test-key-32chars-min",
      model: "gpt-test",
    });
    assert.match(message ?? "", /не вызвала инструмент/);
    setLkAnalystChatProviderForTests(null);
  });

  it("fails perplexity without function calls with neutral message", async () => {
    setLkAnalystChatProviderForTests(
      mockProvider([{ type: "turn_complete", turn: { kind: "message", content: "text only" } }]),
    );
    const pool = { query: async () => ({ rows: [] }) } as never;
    const message = await verifyToolProviderConnection({
      pool,
      accessContext: adminContext,
      providerKind: "perplexity",
      apiUrl: "https://api.perplexity.ai/v1/agent",
      apiKey: "synthetic-test-key-32chars-min",
      model: "openai/gpt-test",
    });
    assert.match(message ?? "", /не вызвала инструмент ЛК/);
    setLkAnalystChatProviderForTests(null);
  });
});