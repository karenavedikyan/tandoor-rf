import { request } from "undici";
import type {
  LkAnalystChatMessage,
  LkAnalystChatProvider,
  LkAnalystModelTurn,
  LkAnalystStreamChunk,
  LkAnalystToolCall,
} from "./provider";
import type { McpToolDefinition } from "../mcp/tools/definitions";

const DEFAULT_AGENT_URL = "https://api.perplexity.ai/v1/agent";

type AgentOutputItem = {
  type?: string;
  call_id?: string;
  id?: string;
  name?: string;
  arguments?: string;
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
};

type AgentResponseBody = {
  output?: AgentOutputItem[];
  output_text?: string;
  error?: { message?: string };
};

export function resolvePerplexityAgentEndpoint(apiUrl: string | null | undefined): string {
  if (apiUrl?.trim()) return apiUrl.trim();
  return DEFAULT_AGENT_URL;
}

export function perplexityAgentHttpErrorMessage(statusCode: number): string {
  if (statusCode === 401) return "Неверный API-ключ Perplexity.";
  if (statusCode === 429) return "Превышен лимит запросов Perplexity. Повторите позже.";
  if (statusCode === 400) return "Некорректный запрос к Perplexity. Проверьте модель и параметры.";
  if (statusCode === 403) return "Доступ к Perplexity API запрещён.";
  return `Модель Perplexity недоступна (код ${statusCode}).`;
}

function toPerplexityTools(tools: McpToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));
}

function instructionsFromMessages(messages: LkAnalystChatMessage[]): string | undefined {
  return messages.find((m) => m.role === "system")?.content;
}

export function toPerplexityAgentInput(messages: LkAnalystChatMessage[]): unknown[] {
  const input: unknown[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      input.push({ role: "user", content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      if (m.content) {
        input.push({ role: "assistant", content: m.content });
      }
      if (m.toolCalls?.length) {
        for (const call of m.toolCalls) {
          input.push({
            type: "function_call",
            call_id: call.id,
            name: call.name,
            arguments: call.argumentsJson,
          });
        }
      }
      continue;
    }
    if (m.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: m.toolCallId,
        output: m.content,
      });
    }
  }
  return input;
}

function textFromMessageItem(item: AgentOutputItem): string {
  if (item.type !== "message") return "";
  const parts = item.content ?? [];
  return parts
    .filter((p) => p.type === "output_text")
    .map((p) => p.text ?? "")
    .join("");
}

export function turnFromAgentOutput(output: AgentOutputItem[] | undefined, outputText?: string): LkAnalystModelTurn {
  const items = output ?? [];
  const functionCalls = items.filter((i) => i.type === "function_call");
  if (functionCalls.length > 0) {
    const toolCalls: LkAnalystToolCall[] = functionCalls.map((c) => ({
      id: c.call_id ?? c.id ?? "call_unknown",
      name: c.name ?? "",
      argumentsJson: c.arguments ?? "{}",
    }));
    return { kind: "tool_calls", toolCalls };
  }
  const fromMessages = items
    .filter((i) => i.type === "message")
    .map(textFromMessageItem)
    .join("\n")
    .trim();
  const text = fromMessages || (typeof outputText === "string" ? outputText : "");
  return { kind: "message", content: text };
}

function isEventStream(contentType: string | string[] | undefined): boolean {
  const raw = Array.isArray(contentType) ? contentType[0] : contentType;
  return typeof raw === "string" && raw.includes("text/event-stream");
}

async function* parseAgentSseStream(
  body: AsyncIterable<Buffer | string>,
): AsyncGenerator<LkAnalystStreamChunk> {
  let buffer = "";
  let text = "";
  let completedResponse: AgentResponseBody | null = null;

  for await (const chunk of body) {
    buffer += chunk.toString("utf8");
    let lineBreak = buffer.indexOf("\n");
    while (lineBreak >= 0) {
      const line = buffer.slice(0, lineBreak).trimEnd();
      buffer = buffer.slice(lineBreak + 1);
      lineBreak = buffer.indexOf("\n");

      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) continue;

      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;

      let parsed: {
        type?: string;
        delta?: string;
        response?: AgentResponseBody;
      };
      try {
        parsed = JSON.parse(payload) as typeof parsed;
      } catch {
        continue;
      }

      if (parsed.type === "response.output_text.delta" && parsed.delta) {
        text += parsed.delta;
        yield { type: "text_delta", text: parsed.delta };
        continue;
      }
      if (parsed.type === "response.completed" && parsed.response) {
        completedResponse = parsed.response;
      }
    }
  }

  if (completedResponse) {
    const turn = turnFromAgentOutput(completedResponse.output, completedResponse.output_text);
    if (turn.kind === "message" && !turn.content && text) {
      yield { type: "turn_complete", turn: { kind: "message", content: text } };
      return;
    }
    yield { type: "turn_complete", turn };
    return;
  }

  if (text) {
    yield { type: "turn_complete", turn: { kind: "message", content: text } };
    return;
  }

  yield { type: "turn_complete", turn: { kind: "message", content: "" } };
}

export const perplexityAgentLkAnalystChatProvider: LkAnalystChatProvider = {
  async *streamTurn(input) {
    const apiKey = input.credentials?.apiKey;
    const endpoint = resolvePerplexityAgentEndpoint(input.credentials?.apiUrl);
    if (!apiKey) {
      yield { type: "turn_complete", turn: { kind: "message", content: "" } };
      return;
    }

    const instructions = instructionsFromMessages(input.messages);
    const agentInput = toPerplexityAgentInput(input.messages);
    const body: Record<string, unknown> = {
      model: input.model,
      input: agentInput.length > 0 ? agentInput : input.messages.at(-1)?.content ?? "",
      tools: toPerplexityTools(input.tools),
      stream: true,
    };
    if (instructions) body.instructions = instructions;

    let res;
    try {
      res = await request(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch {
      yield { type: "provider_error", message: "Не удалось связаться с Perplexity. Проверьте адрес API." };
      return;
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      await res.body.text();
      yield { type: "provider_error", message: perplexityAgentHttpErrorMessage(res.statusCode) };
      return;
    }

    const contentType = res.headers["content-type"];
    if (isEventStream(contentType)) {
      yield* parseAgentSseStream(res.body);
      return;
    }

    const raw = await res.body.text();
    let parsed: AgentResponseBody;
    try {
      parsed = JSON.parse(raw) as AgentResponseBody;
    } catch {
      yield { type: "provider_error", message: "Некорректный ответ Perplexity." };
      return;
    }
    if (parsed.error?.message) {
      yield { type: "provider_error", message: "Запрос к Perplexity отклонён. Проверьте модель и ключ." };
      return;
    }

    const turn = turnFromAgentOutput(parsed.output, parsed.output_text);
    if (turn.kind === "message" && turn.content) {
      yield { type: "text_delta", text: turn.content };
    }
    yield { type: "turn_complete", turn };
  },
};