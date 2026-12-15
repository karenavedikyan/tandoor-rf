import { request } from "undici";
import { loadLkAnalystChatConfig } from "./config";
import type {
  LkAnalystChatMessage,
  LkAnalystChatProvider,
  LkAnalystStreamChunk,
  LkAnalystToolCall,
} from "./provider";
import type { McpToolDefinition } from "../mcp/tools/definitions";

function toOpenAiMessages(messages: LkAnalystChatMessage[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool",
        content: m.content,
        tool_call_id: m.toolCallId,
      };
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.argumentsJson },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

function toOpenAiTools(tools: McpToolDefinition[]) {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
}

export const openAiCompatibleProvider: LkAnalystChatProvider = {
  async *streamTurn(input) {
    const config = loadLkAnalystChatConfig();
    const apiUrl = input.credentials?.apiUrl ?? config.apiUrl;
    const apiKey = input.credentials?.apiKey ?? config.apiKey;
    if (!apiUrl || !apiKey) {
      yield { type: "turn_complete", turn: { kind: "message", content: "" } };
      return;
    }

    const body = {
      model: input.model,
      messages: toOpenAiMessages(input.messages),
      tools: toOpenAiTools(input.tools),
      stream: true,
    };

    const res = await request(apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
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
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();

    for await (const chunk of res.body) {
      buffer += chunk.toString("utf8");
      let lineBreak = buffer.indexOf("\n");
      while (lineBreak >= 0) {
        const line = buffer.slice(0, lineBreak).trim();
        buffer = buffer.slice(lineBreak + 1);
        lineBreak = buffer.indexOf("\n");

        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let parsed: {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>;
        };
        try {
          parsed = JSON.parse(payload) as typeof parsed;
        } catch {
          continue;
        }

        const delta = parsed.choices?.[0]?.delta;
        if (delta?.content) {
          text += delta.content;
          yield { type: "text_delta", text: delta.content };
        }

        if (delta?.tool_calls) {
          for (const call of delta.tool_calls) {
            const index = call.index ?? 0;
            let entry = toolCalls.get(index);
            if (!entry) {
              entry = { id: call.id ?? `call_${index}`, name: "", arguments: "" };
              toolCalls.set(index, entry);
            }
            if (call.id) entry.id = call.id;
            if (call.function?.name) entry.name = call.function.name;
            if (call.function?.arguments) entry.arguments += call.function.arguments;
          }
        }

        const finish = parsed.choices?.[0]?.finish_reason;
        if (finish === "tool_calls" && toolCalls.size > 0) {
          const list: LkAnalystToolCall[] = [...toolCalls.values()].map((t) => ({
            id: t.id,
            name: t.name,
            argumentsJson: t.arguments || "{}",
          }));
          yield { type: "turn_complete", turn: { kind: "tool_calls", toolCalls: list } };
          return;
        }
        if (finish === "stop") {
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