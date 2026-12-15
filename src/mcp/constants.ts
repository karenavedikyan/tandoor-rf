export const MCP_JSON_LIMIT = "64kb";
export const MCP_REQUEST_TIMEOUT_MS = 10_000;
export const MCP_RATE_LIMIT_PER_MINUTE = 60;
export const MCP_TOKEN_PREFIX = "mcp_";
export const MCP_TOKEN_RAW_BYTES = 32;

export const MCP_SERVER_NAME = "tandoor-lk-analyst";
export const MCP_SERVER_VERSION = "0.1.0";

/** Поддерживаемые версии MCP (от новой к старой). */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export type McpSupportedProtocolVersion = (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];

/** Последняя поддерживаемая версия, если клиент не согласовал свою. */
export const MCP_PROTOCOL_VERSION_LATEST: McpSupportedProtocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS[0];

/** @deprecated Используйте negotiateProtocolVersion; оставлено для совместимости тестов. */
export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const MCP_WWW_AUTHENTICATE = 'Bearer realm="mcp"';