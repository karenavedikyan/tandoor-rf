import type { McpToolDefinition } from "../mcp/tools/definitions";
import { openAiCompatibleProvider } from "./provider-openai-compatible";

export type LkAnalystChatRole = "system" | "user" | "assistant" | "tool";

export type LkAnalystChatMessage = {
  role: LkAnalystChatRole;
  content: string;
  toolCallId?: string;
  name?: string;
  toolCalls?: LkAnalystToolCall[];
};

export type LkAnalystToolCall = {
  id: string;
  name: string;
  argumentsJson: string;
};

export type LkAnalystModelTurn =
  | { kind: "message"; content: string }
  | { kind: "tool_calls"; toolCalls: LkAnalystToolCall[] };

export type LkAnalystStreamChunk =
  | { type: "text_delta"; text: string }
  | { type: "turn_complete"; turn: LkAnalystModelTurn };

export interface LkAnalystChatProvider {
  streamTurn(input: {
    messages: LkAnalystChatMessage[];
    tools: McpToolDefinition[];
    model: string;
  }): AsyncIterable<LkAnalystStreamChunk>;
}

let providerOverride: LkAnalystChatProvider | null = null;

export function setLkAnalystChatProviderForTests(provider: LkAnalystChatProvider | null): void {
  providerOverride = provider;
}

export function getLkAnalystChatProvider(kind: string): LkAnalystChatProvider {
  if (providerOverride) return providerOverride;
  if (kind === "openai_compatible") return openAiCompatibleProvider;
  return openAiCompatibleProvider;
}