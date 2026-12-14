import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
} from "./constants";
import type { McpSession } from "./session";
import { MCP_TOOL_DEFINITIONS } from "./tools/definitions";
import { canUseMcpTool } from "./tools/access";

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

export function parseJsonRpcBody(body: unknown): JsonRpcRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const req = body as JsonRpcRequest;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") return null;
  return req;
}

export function listToolsForSession(session: McpSession): { tools: typeof MCP_TOOL_DEFINITIONS } {
  const tools = MCP_TOOL_DEFINITIONS.filter((tool) => canUseMcpTool(session.accessContext, tool.name));
  return { tools };
}

export function handleMcpMethod(
  session: McpSession,
  method: string,
  params: unknown,
): { result?: unknown; error?: JsonRpcErrorBody } {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        },
      };
    case "notifications/initialized":
      return { result: {} };
    case "ping":
      return { result: {} };
    case "tools/list": {
      return { result: listToolsForSession(session) };
    }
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