import { request } from "undici";
import type { LkAnalystChatMessage, LkAnalystChatProvider, LkAnalystToolCall } from "./provider";
import type { McpToolDefinition } from "../mcp/tools/definitions";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_URL = "https://api.anthropic.com/v1/messages";

function resolveEndpoint(apiUrl: string | null | undefined): string {
  if (apiUrl?.trim()) return apiUrl.trim();
  return DEFAULT_URL;
}

function toAnthropicMessages(messages: LkAnalystChatMessage[]) {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      out.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId,
            content: m.content,
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.toolCalls.map((call) => ({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: safeJson(call.argumentsJson),
        })),
      });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function safeJson(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* fall through */
  }
  return {};
}

function systemFromMessages(messages: LkAnalystChatMessage[]): string | undefined {
  return messages.find((m) => m.role === "system")?.content;
}

function toAnthropicTools(tools: McpToolDefinition[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
}

export const anthropicLkAnalystChatProvider: LkAnalystChatProvider = {
  async *streamTurn(input) {
    const apiKey = input.credentials?.apiKey;
    const endpoint = resolveEndpoint(input.credentials?.apiUrl);
    if (!apiKey) {
      yield { type: "turn_complete", turn: { kind: "message", content: "" } };
      return;
    }

    const body: Record<string, unknown> = {
      model: input.model,
      max_tokens: 4096,
      messages: toAnthropicMessages(input.messages),
      tools: toAnthropicTools(input.tools),
      stream: true,
    };
    const system = systemFromMessages(input.messages);
    if (system) body.system = system;

    const res = await request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      const errText = await res.body.text();
      const snippet = errText.slice(0, 200).replace(/\s+/g, " ");
      throw new Error(`Модель недоступна (${res.statusCode}): ${snippet}`);
    }

    let buffer = "";
    let text = "";
    const toolCalls = new Map<string, { id: string; name: string; arguments: string }>();

    for await (const chunk of res.body) {
      buffer += chunk.toString("utf8");
      let lineBreak = buffer.indexOf("\n");
      while (lineBreak >= 0) {
        const line = buffer.slice(0, lineBreak).trim();
        buffer = buffer.slice(lineBreak + 1);
        lineBreak = buffer.indexOf("\n");

        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;

        let parsed: {
          type?: string;
          delta?: { type?: string; text?: string; partial_json?: string };
          content_block?: { type?: string; id?: string; name?: string };
          index?: number;
        };
        try {
          parsed = JSON.parse(payload) as typeof parsed;
        } catch {
          continue;
        }

        if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
          const id = parsed.content_block.id ?? `tool_${parsed.index ?? 0}`;
          toolCalls.set(id, {
            id,
            name: parsed.content_block.name ?? "",
            arguments: "",
          });
        }
        if (parsed.type === "content_block_delta") {
          if (parsed.delta?.type === "text_delta" && parsed.delta.text) {
            text += parsed.delta.text;
            yield { type: "text_delta", text: parsed.delta.text };
          }
          if (parsed.delta?.type === "input_json_delta" && parsed.delta.partial_json) {
            const last = [...toolCalls.values()].at(-1);
            if (last) last.arguments += parsed.delta.partial_json;
          }
        }
        if (parsed.type === "message_stop") {
          if (toolCalls.size > 0) {
            const list: LkAnalystToolCall[] = [...toolCalls.values()].map((t) => ({
              id: t.id,
              name: t.name,
              argumentsJson: t.arguments || "{}",
            }));
            yield { type: "turn_complete", turn: { kind: "tool_calls", toolCalls: list } };
            return;
          }
          yield { type: "turn_complete", turn: { kind: "message", content: text } };
          return;
        }
      }
    }

    if (toolCalls.size > 0) {
      const list: LkAnalystToolCall[] = [...toolCalls.values()].map((t) => ({
        id: t.id,
        name: t.name,
        argumentsJson: t.arguments || "{}",
      }));
      yield { type: "turn_complete", turn: { kind: "tool_calls", toolCalls: list } };
      return;
    }

    yield { type: "turn_complete", turn: { kind: "message", content: text } };
  },
};