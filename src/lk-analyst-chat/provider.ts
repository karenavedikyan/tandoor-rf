import type { McpToolDefinition } from "../mcp/tools/definitions";
import { anthropicLkAnalystChatProvider } from "./provider-anthropic";
import { evoLkAnalystChatProvider } from "./provider-evo";
import { openAiCompatibleProvider } from "./provider-openai-compatible";
import { perplexityAgentLkAnalystChatProvider } from "./provider-perplexity-agent";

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
  | { type: "turn_complete"; turn: LkAnalystModelTurn }
  | { type: "dialog_id"; dialogId: string }
  | { type: "tool_reported"; name: string }
  | { type: "provider_error"; message: string };

export type LkAnalystStreamTurnMeta =
  | { kind: "evo"; userId: string; dialogId: string | null; text: string };

export type LkAnalystProviderCredentials = {
  provider: string;
  apiUrl: string | null;
  apiKey: string;
};

export interface LkAnalystChatProvider {
  streamTurn(input: {
    messages: LkAnalystChatMessage[];
    tools: McpToolDefinition[];
    model: string;
    meta?: LkAnalystStreamTurnMeta;
    credentials?: LkAnalystProviderCredentials;
  }): AsyncIterable<LkAnalystStreamChunk>;
}

let providerOverride: LkAnalystChatProvider | null = null;

export function setLkAnalystChatProviderForTests(provider: LkAnalystChatProvider | null): void {
  providerOverride = provider;
}

export function getLkAnalystChatProvider(kind: string): LkAnalystChatProvider {
  if (providerOverride) return providerOverride;
  if (kind === "evo") return evoLkAnalystChatProvider;
  if (kind === "anthropic") return anthropicLkAnalystChatProvider;
  if (kind === "perplexity") return perplexityAgentLkAnalystChatProvider;
  if (kind === "openai_compatible") return openAiCompatibleProvider;
  return openAiCompatibleProvider;
}