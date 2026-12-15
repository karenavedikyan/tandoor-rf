import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { MCP_TOOL_DEFINITIONS } from "../../mcp/tools/definitions";
import {
  perplexityAgentHttpErrorMessage,
  perplexityAgentLkAnalystChatProvider,
  toPerplexityAgentInput,
  turnFromAgentOutput,
} from "../provider-perplexity-agent";
import { buildModelMessages } from "../run";
import type { LkAnalystStreamChunk } from "../provider";

const TEST_API_KEY = "SECRET_PERPLEXITY_TEST_KEY_32CH";

async function collectChunks(
  gen: AsyncIterable<LkAnalystStreamChunk>,
): Promise<LkAnalystStreamChunk[]> {
  const out: LkAnalystStreamChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

describe("perplexity agent provider", () => {
  it("maps agent output to tool_calls and messages", () => {
    const toolTurn = turnFromAgentOutput([
      {
        type: "function_call",
        call_id: "call_1",
        name: "scope_summary",
        arguments: "{}",
      },
    ]);
    assert.equal(toolTurn.kind, "tool_calls");
    if (toolTurn.kind === "tool_calls") {
      assert.equal(toolTurn.toolCalls[0]?.name, "scope_summary");
      assert.equal(toolTurn.toolCalls[0]?.id, "call_1");
    }

    const msgTurn = turnFromAgentOutput([
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Готово" }],
      },
    ]);
    assert.equal(msgTurn.kind, "message");
    if (msgTurn.kind === "message") assert.equal(msgTurn.content, "Готово");
  });

  it("builds function_call_output in follow-up input", () => {
    const messages = buildModelMessages("sys", [], "hi");
    messages.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_abc", name: "scope_summary", argumentsJson: "{}" }],
    });
    messages.push({
      role: "tool",
      name: "scope_summary",
      toolCallId: "call_abc",
      content: '{"ok":true}',
    });
    const input = toPerplexityAgentInput(messages);
    const hasOutput = input.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as { type?: string }).type === "function_call_output",
    );
    assert.equal(hasOutput, true);
  });

  it("runs function_call loop over mock HTTP server without leaking api key", async () => {
    let step = 0;
    const server = http.createServer(async (req, res) => {
      assert.equal(req.method, "POST");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      assert.doesNotMatch(raw, /ответ|error.*ключ/i);
      const body = JSON.parse(raw) as {
        tools?: Array<{ type?: string; name?: string }>;
        input?: unknown[];
      };
      const toolTypes = (body.tools ?? []).map((t) => t.type);
      assert.deepEqual(toolTypes, ["function"]);
      assert.equal(body.tools?.some((t) => t.name === "web_search"), false);

      if (step === 0) {
        step += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            output: [
              {
                type: "function_call",
                call_id: "call_step0",
                name: "scope_summary",
                arguments: "{}",
              },
            ],
          }),
        );
        return;
      }

      const inputItems = body.input ?? [];
      const hasFnOutput = inputItems.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { type?: string }).type === "function_call_output",
      );
      assert.equal(hasFnOutput, true);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "Проверка пройдена" }],
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    const baseUrl = `http://127.0.0.1:${addr.port}/v1/agent`;

    try {
      const scopeTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "scope_summary");
      assert.ok(scopeTool);
      const messages = buildModelMessages(
        "Тест",
        [],
        "Вызови scope_summary",
      );
      const credentials = { provider: "perplexity", apiUrl: baseUrl, apiKey: TEST_API_KEY };

      const first = await collectChunks(
        perplexityAgentLkAnalystChatProvider.streamTurn({
          messages,
          tools: [scopeTool],
          model: "openai/gpt-test",
          credentials,
        }),
      );
      const firstJson = JSON.stringify(first);
      assert.doesNotMatch(firstJson, new RegExp(TEST_API_KEY));
      const toolChunk = first.find((c) => c.type === "turn_complete");
      assert.ok(toolChunk && toolChunk.type === "turn_complete");
      assert.equal(toolChunk.turn.kind, "tool_calls");

      if (toolChunk.turn.kind !== "tool_calls") return;
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: toolChunk.turn.toolCalls,
      });
      messages.push({
        role: "tool",
        name: "scope_summary",
        toolCallId: toolChunk.turn.toolCalls[0]?.id,
        content: '{"zone":"test"}',
      });

      const second = await collectChunks(
        perplexityAgentLkAnalystChatProvider.streamTurn({
          messages,
          tools: [scopeTool],
          model: "openai/gpt-test",
          credentials,
        }),
      );
      const secondJson = JSON.stringify(second);
      assert.doesNotMatch(secondJson, new RegExp(TEST_API_KEY));
      const done = second.find((c) => c.type === "turn_complete");
      assert.ok(done && done.type === "turn_complete");
      assert.equal(done.turn.kind, "message");
      if (done.turn.kind === "message") {
        assert.match(done.turn.content, /Проверка пройдена/);
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("returns provider_error for 401, 429 and 400 without response body or key", async () => {
    for (const status of [401, 429, 400] as const) {
      const server = http.createServer((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `secret ${TEST_API_KEY}` } }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no address");
      const baseUrl = `http://127.0.0.1:${addr.port}/v1/agent`;
      try {
        const chunks = await collectChunks(
          perplexityAgentLkAnalystChatProvider.streamTurn({
            messages: [{ role: "user", content: "ping" }],
            tools: [],
            model: "openai/gpt-test",
            credentials: { provider: "perplexity", apiUrl: baseUrl, apiKey: TEST_API_KEY },
          }),
        );
        const err = chunks.find((c) => c.type === "provider_error");
        assert.ok(err && err.type === "provider_error");
        assert.equal(err.message, perplexityAgentHttpErrorMessage(status));
        assert.doesNotMatch(err.message, new RegExp(TEST_API_KEY));
        assert.doesNotMatch(err.message, /secret/i);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        );
      }
    }
  });
});