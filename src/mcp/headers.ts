import type { Request } from "express";
import {
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpSupportedProtocolVersion,
} from "./constants";

export function readMcpProtocolVersionHeader(req: Request): string | undefined {
  const raw = req.header("mcp-protocol-version") ?? req.header("MCP-Protocol-Version");
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export function isKnownMcpProtocolVersion(value: string): value is McpSupportedProtocolVersion {
  return (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value);
}

/**
 * Версия для аудита и обработки. Неизвестный заголовок не блокирует запрос —
 * используем версию из initialize, иначе значение заголовка как подсказку.
 */
export function resolveEffectiveProtocolVersion(
  negotiated: string | undefined,
  headerVersion: string | undefined,
): string | undefined {
  if (negotiated) return negotiated;
  if (headerVersion) return headerVersion;
  return undefined;
}