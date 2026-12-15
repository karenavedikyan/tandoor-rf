import {
  MCP_PROTOCOL_VERSION_LATEST,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpSupportedProtocolVersion,
} from "./constants";
import type { McpSession } from "./session";
import { MCP_ORK_EXECUTOR_TOOL_DEFINITIONS, MCP_TOOL_DEFINITIONS } from "./tools/definitions";
import { canUseMcpTool, canUseOrkExecutorMcpTool } from "./tools/access";

export type JsonRpcId = string | number | null;

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

export type JsonRpcErrorBody = {
  code: number;
  message: string;
  data?: unknown;
};

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId; error: JsonRpcErrorBody };

const PARSE_ERROR = { code: -32700, message: "Parse error" };
const INVALID_REQUEST = { code: -32600, message: "Invalid request" };
const METHOD_NOT_FOUND = { code: -32601, message: "Method not found" };

export function negotiateProtocolVersion(clientVersion: unknown): McpSupportedProtocolVersion {
  if (typeof clientVersion === "string") {
    for (const v of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      if (v === clientVersion) return v;
    }
  }
  return MCP_PROTOCOL_VERSION_LATEST;
}

export function isJsonRpcNotification(req: JsonRpcRequest): boolean {
  return req.method.startsWith("notifications/") || req.id === undefined;
}

export function isJsonRpcClientResponse(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const o = body as Record<string, unknown>;
  if (o.jsonrpc !== "2.0") return false;
  if (typeof o.method === "string") return false;
  return "result" in o || "error" in o;
}

export function parseJsonRpcRequest(body: unknown): JsonRpcRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const req = body as JsonRpcRequest;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") return null;
  return req;
}

export type ParseJsonRpcBodyResult =
  | { kind: "invalid" }
  | { kind: "client_response" }
  | { kind: "notification"; request: JsonRpcRequest }
  | { kind: "request"; request: JsonRpcRequest }
  | { kind: "batch"; requests: JsonRpcRequest[]; allNotifications: boolean; allClientResponses: boolean };

export function parseJsonRpcBody(body: unknown): ParseJsonRpcBodyResult {
  if (Array.isArray(body)) {
    if (body.length === 0) return { kind: "invalid" };
    const parsed: JsonRpcRequest[] = [];
    for (const item of body) {
      const req = parseJsonRpcRequest(item);
      if (!req) {
        if (isJsonRpcClientResponse(item)) continue;
        return { kind: "invalid" };
      }
      parsed.push(req);
    }
    if (parsed.length === 0 && body.every((item) => isJsonRpcClientResponse(item))) {
      return { kind: "batch", requests: [], allNotifications: false, allClientResponses: true };
    }
    const allNotifications = parsed.length > 0 && parsed.every((r) => isJsonRpcNotification(r));
    return {
      kind: "batch",
      requests: parsed,
      allNotifications,
      allClientResponses: false,
    };
  }

  if (isJsonRpcClientResponse(body)) return { kind: "client_response" };

  const single = parseJsonRpcRequest(body);
  if (!single) return { kind: "invalid" };
  if (isJsonRpcNotification(single)) return { kind: "notification", request: single };
  return { kind: "request", request: single };
}

export function listToolsForSession(session: McpSession): {
  tools: Array<(typeof MCP_TOOL_DEFINITIONS)[number] | (typeof MCP_ORK_EXECUTOR_TOOL_DEFINITIONS)[number]>;
} {
  const tools = MCP_TOOL_DEFINITIONS.filter((tool) => canUseMcpTool(session.accessContext, tool.name));
  const executorTools = MCP_ORK_EXECUTOR_TOOL_DEFINITIONS.filter((tool) => canUseOrkExecutorMcpTool(session, tool.name));
  return { tools: [...tools, ...executorTools] };
}

export type InitializeParams = {
  protocolVersion?: unknown;
  capabilities?: unknown;
  clientInfo?: unknown;
};

export function handleMcpMethod(
  session: McpSession,
  method: string,
  params: unknown,
): { result?: unknown; error?: JsonRpcErrorBody; negotiatedVersion?: McpSupportedProtocolVersion } {
  switch (method) {
    case "initialize": {
      const initParams = (params && typeof params === "object" ? params : {}) as InitializeParams;
      const negotiated = negotiateProtocolVersion(initParams.protocolVersion);
      return {
        negotiatedVersion: negotiated,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        },
      };
    }
    case "ping":
      return { result: {} };
    case "tools/list": {
      return { result: listToolsForSession(session) };
    }
    case "resources/list":
      return { result: { resources: [] } };
    case "resources/templates/list":
      return { result: { resourceTemplates: [] } };
    case "prompts/list":
      return { result: { prompts: [] } };
    case "logging/setLevel":
      return { result: {} };
    default:
      return { error: METHOD_NOT_FOUND };
  }
}

export function jsonRpcOk(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

export function jsonRpcError(id: JsonRpcId, error: JsonRpcErrorBody): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error };
}

export const JSON_RPC_ERRORS = { PARSE_ERROR, INVALID_REQUEST, METHOD_NOT_FOUND };

/** Версия протокола для аудита (после initialize на сессии токена). */
export type McpProtocolState = {
  getNegotiatedVersion(tokenId: string): McpSupportedProtocolVersion | undefined;
  setNegotiatedVersion(tokenId: string, version: McpSupportedProtocolVersion): void;
};

const negotiatedByToken = new Map<string, McpSupportedProtocolVersion>();

export const mcpProtocolState: McpProtocolState = {
  getNegotiatedVersion(tokenId: string) {
    return negotiatedByToken.get(tokenId);
  },
  setNegotiatedVersion(tokenId: string, version: McpSupportedProtocolVersion) {
    negotiatedByToken.set(tokenId, version);
  },
};

export function resetMcpProtocolStateForTests(): void {
  negotiatedByToken.clear();
}