import type { Pool } from "pg";
import { writeMcpAudit } from "../mcp/audit";
import { canUseMcpTool } from "../mcp/tools/access";
import { MCP_TOOL_DEFINITIONS } from "../mcp/tools/definitions";
import { executeMcpTool } from "../mcp/tools/execute";
import type { LkAnalystChatConfig } from "./config";
import { rememberEvoDialogId, resolveEvoDialogId } from "./evo-dialog";
import type { ClientChatHistoryMessage } from "./history";
import type {
  LkAnalystChatMessage,
  LkAnalystChatProvider,
  LkAnalystProviderCredentials,
} from "./provider";
import { lkChatAuditLabel, mcpSessionFromLkAccess } from "./session";
import { lkAnalystToolLabel } from "./tool-labels";
import type { AccessContext } from "../access/types";

export type LkAnalystChatServerEvent =
  | { type: "delta"; text: string }
  | { type: "tool"; name: string }
  | { type: "error"; message: string }
  | { type: "done" };

const SYSTEM_PROMPT = `Ты — чат-аналитик ЛК Тандор (Тан). Отвечай по-русски, кратко и по делу.
Доступны только инструменты чтения данных ЛК. Не предлагай и не выполняй запись, отправку сообщений, коды приёма или смену данных.
Если данных нет или доступ запрещён — скажи об этом прямо, без выдуманных цифр.`;

function toolsForContext(context: AccessContext) {
  return MCP_TOOL_DEFINITIONS.filter((tool) => canUseMcpTool(context, tool.name));
}

function parseToolArgs(json: string): Record<string, unknown> {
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

async function auditTool(
  pool: Pool,
  label: string,
  toolName: string,
  statusCode: number,
  details?: Record<string, unknown>,
): Promise<void> {
  await writeMcpAudit(pool, {
    tokenId: null,
    tokenLabel: label,
    toolName,
    statusCode,
    details: { channel: "lk-chat", ...details },
  });
}

export function buildModelMessages(
  systemPrompt: string,
  history: ClientChatHistoryMessage[],
  userMessage: string,
): LkAnalystChatMessage[] {
  const messages: LkAnalystChatMessage[] = [{ role: "system", content: systemPrompt }];
  for (const turn of history) {
    messages.push({ role: turn.role, content: turn.content });
  }
  messages.push({ role: "user", content: userMessage });
  return messages;
}

export function credentialsFromLkAnalystConfig(
  config: LkAnalystChatConfig,
): LkAnalystProviderCredentials | undefined {
  if (config.provider === "evo") {
    if (!config.evoApiKey || !config.evoApiUrl) return undefined;
    return { provider: "evo", apiUrl: config.evoApiUrl, apiKey: config.evoApiKey };
  }
  if (!config.apiKey || !config.apiUrl) return undefined;
  return { provider: config.provider, apiUrl: config.apiUrl, apiKey: config.apiKey };
}

export async function* runLkAnalystChatTurn(input: {
  pool: Pool;
  accessContext: AccessContext;
  userMessage: string;
  history: ClientChatHistoryMessage[];
  config: LkAnalystChatConfig;
  provider: LkAnalystChatProvider;
  credentials?: LkAnalystProviderCredentials;
}): AsyncGenerator<LkAnalystChatServerEvent> {
  if (input.config.provider === "evo") {
    yield* runLkAnalystChatTurnEvo(input);
    return;
  }

  const credentials = input.credentials ?? credentialsFromLkAnalystConfig(input.config);

  const session = mcpSessionFromLkAccess(input.accessContext);
  const auditLabel = lkChatAuditLabel(input.accessContext);
  const tools = toolsForContext(input.accessContext);

  await auditTool(input.pool, auditLabel, "lk_chat_question", 200, {
    messageLength: input.userMessage.length,
    historyMessages: input.history.length,
    historyChars: input.history.reduce((n, m) => n + m.content.length, 0),
    provider: input.config.provider,
  });

  const messages: LkAnalystChatMessage[] = buildModelMessages(
    SYSTEM_PROMPT,
    input.history,
    input.userMessage,
  );

  let outputChars = 0;
  let toolCallsUsed = 0;

  for (let step = 0; step < input.config.maxToolCallsPerTurn + 1; step += 1) {
    let turnText = "";
    let completedTurn: { kind: "message"; content: string } | { kind: "tool_calls"; toolCalls: import("./provider").LkAnalystToolCall[] } | null =
      null;

    for await (const chunk of input.provider.streamTurn({
      messages,
      tools,
      model: input.config.model,
      credentials,
    })) {
      if (chunk.type === "text_delta") {
        const room = input.config.maxOutputChars - outputChars;
        if (room <= 0) continue;
        const piece = chunk.text.slice(0, room);
        outputChars += piece.length;
        turnText += piece;
        yield { type: "delta", text: piece };
      } else if (chunk.type === "provider_error") {
        yield { type: "error", message: chunk.message };
        return;
      } else if (chunk.type === "turn_complete") {
        completedTurn = chunk.turn;
      }
    }

    if (!completedTurn) {
      yield { type: "error", message: "Пустой ответ модели." };
      return;
    }

    if (completedTurn.kind === "message") {
      const trailing = completedTurn.content.slice(turnText.length);
      if (trailing && outputChars < input.config.maxOutputChars) {
        const room = input.config.maxOutputChars - outputChars;
        const piece = trailing.slice(0, room);
        outputChars += piece.length;
        yield { type: "delta", text: piece };
      }
      yield { type: "done" };
      return;
    }

    if (toolCallsUsed >= input.config.maxToolCallsPerTurn) {
      yield { type: "error", message: "Превышен лимит обращений к данным за один ответ." };
      return;
    }

    messages.push({
      role: "assistant",
      content: turnText,
      toolCalls: completedTurn.toolCalls,
    });

    for (const call of completedTurn.toolCalls) {
      toolCallsUsed += 1;
      if (toolCallsUsed > input.config.maxToolCallsPerTurn) {
        yield { type: "error", message: "Превышен лимит обращений к данным за один ответ." };
        return;
      }

      const args = parseToolArgs(call.argumentsJson);
      yield { type: "tool", name: call.name };

      const result = await executeMcpTool(input.pool, session, call.name, args);
      const status = result.ok ? 200 : result.status;
      await auditTool(input.pool, auditLabel, call.name, status, {
        ok: result.ok,
        code: result.ok ? undefined : result.code,
      });

      const toolContent = result.ok
        ? JSON.stringify(result.data)
        : JSON.stringify({ error: { code: result.code, message: result.message } });

      messages.push({
        role: "tool",
        name: call.name,
        toolCallId: call.id,
        content: toolContent,
      });
    }
  }

  yield { type: "error", message: "Слишком много шагов обработки." };
}

async function* runLkAnalystChatTurnEvo(input: {
  pool: Pool;
  accessContext: AccessContext;
  userMessage: string;
  history: ClientChatHistoryMessage[];
  config: LkAnalystChatConfig;
  provider: LkAnalystChatProvider;
  credentials?: LkAnalystProviderCredentials;
}): AsyncGenerator<LkAnalystChatServerEvent> {
  const credentials = input.credentials ?? credentialsFromLkAnalystConfig(input.config);
  const auditLabel = lkChatAuditLabel(input.accessContext);
  const userId = input.accessContext.userId;
  const startedAt = Date.now();
  const toolsCalled: string[] = [];

  await auditTool(input.pool, auditLabel, "lk_chat_question", 200, {
    messageLength: input.userMessage.length,
    historyMessages: input.history.length,
    historyChars: input.history.reduce((n, m) => n + m.content.length, 0),
    provider: "evo",
  });

  const dialogId = resolveEvoDialogId(userId, input.history.length);
  let outputChars = 0;

  try {
    for await (const chunk of input.provider.streamTurn({
      messages: [],
      tools: [],
      model: input.config.model,
      credentials,
      meta: {
        kind: "evo",
        userId,
        dialogId,
        text: input.userMessage,
      },
    })) {
      if (chunk.type === "dialog_id") {
        rememberEvoDialogId(userId, chunk.dialogId);
        continue;
      }
      if (chunk.type === "provider_error") {
        yield { type: "error", message: chunk.message };
        return;
      }
      if (chunk.type === "tool_reported") {
        if (!toolsCalled.includes(chunk.name)) toolsCalled.push(chunk.name);
        yield { type: "tool", name: lkAnalystToolLabel(chunk.name) };
        continue;
      }
      if (chunk.type === "text_delta") {
        const room = input.config.maxOutputChars - outputChars;
        if (room <= 0) continue;
        const piece = chunk.text.slice(0, room);
        outputChars += piece.length;
        yield { type: "delta", text: piece };
        continue;
      }
      if (chunk.type === "turn_complete" && chunk.turn.kind === "message") {
        const trailing = chunk.turn.content.slice(outputChars);
        if (trailing && outputChars < input.config.maxOutputChars) {
          const room = input.config.maxOutputChars - outputChars;
          const piece = trailing.slice(0, room);
          outputChars += piece.length;
          yield { type: "delta", text: piece };
        }
        yield { type: "done" };
      }
    }
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : "Не удалось получить ответ. Повторите позже.";
    yield { type: "error", message };
    return;
  } finally {
    await auditTool(input.pool, auditLabel, "lk_chat_turn", 200, {
      channel: "lk-chat",
      provider: "evo",
      durationMs: Date.now() - startedAt,
      toolsCalled,
    });
  }
}

/** Read-only tool surface exposed to the model (no write/send tools). */
export function listReadOnlyAnalystToolNames(context: AccessContext): string[] {
  return toolsForContext(context).map((t) => t.name);
}