import type { Pool } from "pg";
import type { McpSession } from "../session";
import { canUseMcpTool } from "./access";
import { type McpToolName, MCP_TOOL_NAMES } from "./definitions";
import { mcpClientCard, mcpClientsSearch, mcpScopeSummary } from "./clients";
import { mcpSalesOverview, mcpSalesTopClients, mcpSalesTopSku } from "./sales";
import { mcpWorkTasks } from "./work";
import { mcpOrkApprovals, mcpOrkClaims } from "./ork";

export type McpToolResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; code: string; message: string };

let toolThrowForTests: Error | null = null;

export function setMcpToolThrowForTests(error: Error | null): void {
  toolThrowForTests = error;
}

function isToolName(value: string): value is McpToolName {
  return (MCP_TOOL_NAMES as readonly string[]).includes(value);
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
  if (!canUseMcpTool(session.accessContext, name)) {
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
      default:
        return { error: { code: "VALIDATION_ERROR", message: "Неизвестный инструмент." } };
    }
  })();

  if (result && typeof result === "object" && "error" in (result as Record<string, unknown>)) {
    const err = (result as { error: { code: string; message: string } }).error;
    const status = err.code === "FORBIDDEN" ? 403 : err.code === "NOT_FOUND" ? 404 : 400;
    return { ok: false, status, code: err.code, message: err.message };
  }

  return { ok: true, data: result };
}