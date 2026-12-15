import { request } from "undici";
import type { Pool } from "pg";
import type { AccessContext } from "../access/types";
import { MCP_TOOL_DEFINITIONS } from "../mcp/tools/definitions";
import { executeMcpTool } from "../mcp/tools/execute";
import { mcpSessionFromLkAccess } from "./session";
import type { LkAnalystChatConnectionType } from "./connection-types";
import type { LkAnalystChatProvider, LkAnalystChatMessage } from "./provider";
import { getLkAnalystChatProvider } from "./provider";
import { buildModelMessages } from "./run";

const VERIFY_PROMPT =
  "Для проверки подключения вызови инструмент scope_summary с пустым объектом аргументов. Другие инструменты не используй.";

function evoChatEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/$/, "")}/v1/chat`;
}

export async function verifyEvoConnection(apiUrl: string, apiKey: string): Promise<string | null> {
  try {
    const res = await request(evoChatEndpoint(apiUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        user_id: "lk-connection-verify",
        text: "ping",
        stream: false,
      }),
    });
    if (res.statusCode >= 200 && res.statusCode < 300) return null;
    const body = (await res.body.text()).slice(0, 200).replace(/\s+/g, " ");
    return `Evo не отвечает (${res.statusCode}): ${body || "ошибка"}`;
  } catch {
    return "Не удалось связаться с Evo. Проверьте адрес и ключ.";
  }
}

export async function verifyToolProviderConnection(input: {
  pool: Pool;
  accessContext: AccessContext;
  providerKind: LkAnalystChatConnectionType;
  apiUrl: string;
  apiKey: string;
  model: string;
}): Promise<string | null> {
  const provider = getLkAnalystChatProvider(
    input.providerKind === "perplexity" ? "perplexity" : input.providerKind,
  );
  const credentials = {
    provider: input.providerKind,
    apiUrl: input.apiUrl,
    apiKey: input.apiKey,
  };
  const scopeTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "scope_summary");
  if (!scopeTool) return "Инструмент проверки недоступен.";

  const messages: LkAnalystChatMessage[] = buildModelMessages(
    "Ты помощник для проверки API. Вызови ровно один инструмент по запросу пользователя.",
    [],
    VERIFY_PROMPT,
  );

  let toolCalls: import("./provider").LkAnalystToolCall[] | null = null;
  try {
    for await (const chunk of provider.streamTurn({
      messages,
      tools: [scopeTool],
      model: input.model,
      credentials,
    })) {
      if (chunk.type === "turn_complete" && chunk.turn.kind === "tool_calls") {
        toolCalls = chunk.turn.toolCalls;
        break;
      }
      if (chunk.type === "turn_complete" && chunk.turn.kind === "message") {
        if (input.providerKind === "perplexity") {
          return "Модель Perplexity не поддерживает вызов функций — чат аналитика недоступен.";
        }
        return "Модель не вызвала инструмент scope_summary. Проверьте модель и ключ.";
      }
      if (chunk.type === "provider_error") {
        return chunk.message;
      }
    }
  } catch (err) {
    const msg = err instanceof Error && err.message ? err.message : "Ошибка проверки API.";
    return msg.slice(0, 240);
  }

  if (!toolCalls?.length) {
    return "Модель не вызвала инструмент scope_summary.";
  }
  const call = toolCalls.find((c) => c.name === "scope_summary") ?? toolCalls[0];
  if (call.name !== "scope_summary") {
    return "Модель вызвала другой инструмент вместо scope_summary.";
  }

  const session = mcpSessionFromLkAccess(input.accessContext);
  const result = await executeMcpTool(input.pool, session, "scope_summary", {});
  if (!result.ok) {
    return "Инструмент scope_summary вернул ошибку при проверке.";
  }
  return null;
}

export async function verifyLkAnalystChatConnection(input: {
  pool: Pool;
  accessContext: AccessContext;
  type: LkAnalystChatConnectionType;
  apiUrl: string | null;
  apiKey: string;
  model: string | null;
}): Promise<string | null> {
  if (input.type === "evo") {
    if (!input.apiUrl) return "Укажите адрес Evo.";
    return verifyEvoConnection(input.apiUrl, input.apiKey);
  }
  if (!input.apiUrl || !input.model) return "Укажите адрес API и модель.";
  return verifyToolProviderConnection({
    pool: input.pool,
    accessContext: input.accessContext,
    providerKind: input.type,
    apiUrl: input.apiUrl,
    apiKey: input.apiKey,
    model: input.model,
  });
}