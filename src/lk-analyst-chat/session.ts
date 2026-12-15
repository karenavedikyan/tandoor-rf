import type { AccessContext } from "../access/types";
import type { McpSession } from "../mcp/session";

/** Synthetic MCP session for LK chat: rights from the HTTP session, not MCP tokens. */
export function mcpSessionFromLkAccess(context: AccessContext): McpSession {
  return {
    accessContext: context,
    token: {
      id: "00000000-0000-4000-8000-000000000001",
      user_id: context.userId,
      label: "lk-chat",
      token_hash: "",
      created_by: context.userId,
      created_at: new Date(0),
      last_used_at: null,
      revoked_at: null,
      expires_at: null,
      ork_executor: false,
    },
  };
}

export function lkChatAuditLabel(context: AccessContext): string {
  return `lk-chat:${context.userId}`;
}