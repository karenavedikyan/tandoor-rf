import type { Pool } from "pg";
import type { McpSession } from "../session";
import { canUseMcpTool, canUseOrkExecutorMcpTool } from "./access";
import {
  type McpAnyToolName,
  type McpOrkExecutorToolName,
  type McpToolName,
  MCP_ORK_EXECUTOR_TOOL_NAMES,
  MCP_TOOL_NAMES,
} from "./definitions";
import { mcpClientCard, mcpClientsSearch, mcpScopeSummary } from "./clients";
import { mcpSalesOverview, mcpSalesTopClients, mcpSalesTopSku } from "./sales";
import { mcpWorkTasks } from "./work";
import { runMcpIdempotent } from "./mcp-idempotency";
import {
  mcpOrkApprovalCancel,
  mcpOrkApprovalRequest,
  mcpOrkApprovalRules,
  mcpOrkClaimGet,
  mcpOrkClaimLog,
  mcpOrkClaimUpsert,
  mcpOrkEventAck,
  mcpOrkEvents,
  mcpOrkExecutorStatus,
} from "./ork-executor";
import { mcpOrkApprovals, mcpOrkClaims } from "./ork";

export type McpToolResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; code: string; message: string };

let toolThrowForTests: Error | null = null;

export function setMcpToolThrowForTests(error: Error | null): void {
  toolThrowForTests = error;
}

function isToolName(value: string): value is McpAnyToolName {
  return (
    (MCP_TOOL_NAMES as readonly string[]).includes(value)
    || (MCP_ORK_EXECUTOR_TOOL_NAMES as readonly string[]).includes(value)
  );
}

function isOrkExecutorToolName(value: string): value is McpOrkExecutorToolName {
  return (MCP_ORK_EXECUTOR_TOOL_NAMES as readonly string[]).includes(value);
}

export async function executeMcpTool(
  pool: Pool,
  session: McpSession,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  if (!isToolName(name)) {
    return { ok: false, status: 400, code: "VALIDATION_ERROR", message: "Неизвестный инструмент." };
  }
  if (isOrkExecutorToolName(name)) {
    if (!canUseOrkExecutorMcpTool(session, name)) {
      return { ok: false, status: 403, code: "FORBIDDEN", message: "Инструмент недоступен для этого токена." };
    }
  } else if (!canUseMcpTool(session.accessContext, name as McpToolName)) {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Инструмент недоступен для роли токена." };
  }

  if (toolThrowForTests) {
    throw toolThrowForTests;
  }

  const result = await (async (): Promise<unknown> => {
    switch (name) {
      case "clients_search":
        return mcpClientsSearch(session, args);
      case "client_card":
        return mcpClientCard(session, args);
      case "sales_overview":
        return mcpSalesOverview(session, args);
      case "sales_top_clients":
        return mcpSalesTopClients(session, args);
      case "sales_top_sku":
        return mcpSalesTopSku(session, args);
      case "work_tasks":
        return mcpWorkTasks(session, args);
      case "ork_claims":
        return mcpOrkClaims(pool, session, args);
      case "ork_approvals":
        return mcpOrkApprovals(pool, session, args);
      case "scope_summary":
        return mcpScopeSummary(session);
      case "ork_executor_status":
        return mcpOrkExecutorStatus(pool);
      case "ork_events":
        return mcpOrkEvents(pool, args);
      case "ork_event_ack":
        return mcpOrkEventAck(pool, args);
      case "ork_claim_get":
        return mcpOrkClaimGet(pool, args);
      case "ork_claim_upsert":
        return runMcpIdempotent(pool, name, args, (payload) => mcpOrkClaimUpsert(pool, session, payload));
      case "ork_claim_log":
        return runMcpIdempotent(pool, name, args, (payload) => mcpOrkClaimLog(pool, payload));
      case "ork_approval_request":
        return runMcpIdempotent(pool, name, args, (payload) => mcpOrkApprovalRequest(pool, payload));
      case "ork_approval_cancel":
        return runMcpIdempotent(pool, name, args, (payload) => mcpOrkApprovalCancel(pool, payload));
      case "ork_approval_rules":
        return mcpOrkApprovalRules(pool);
      default:
        return { error: { code: "VALIDATION_ERROR", message: "Неизвестный инструмент." } };
    }
  })();

  if (result && typeof result === "object" && "error" in (result as Record<string, unknown>)) {
    const err = (result as { error: { code: string; message: string } }).error;
    const status =
      err.code === "FORBIDDEN" ? 403
      : err.code === "NOT_FOUND" ? 404
      : err.code === "EXECUTOR_INACTIVE" || err.code === "IDEMPOTENCY_CONFLICT" || err.code === "CONFLICT" ? 409
      : 400;
    return { ok: false, status, code: err.code, message: err.message };
  }

  return { ok: true, data: result };
}