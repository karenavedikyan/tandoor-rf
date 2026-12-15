import { canReadClientsApi } from "../../access/policy";
import type { AccessContext } from "../../access/types";
import type { McpSession } from "../session";
import type { McpOrkExecutorToolName, McpToolName } from "./definitions";

const STAGE1_ROLES = new Set(["admin", "director"]);

export function assertStage1TokenRole(context: AccessContext): boolean {
  return STAGE1_ROLES.has(context.role);
}

export function canUseMcpTool(context: AccessContext, tool: McpToolName): boolean {
  if (!assertStage1TokenRole(context)) {
    return false;
  }
  switch (tool) {
    case "clients_search":
    case "client_card":
    case "sales_overview":
    case "sales_top_clients":
    case "sales_top_sku":
    case "scope_summary":
      return canReadClientsApi(context);
    case "work_tasks":
      return canReadClientsApi(context) && context.role !== "assistant";
    case "ork_claims":
    case "ork_approvals":
      return context.role === "admin" || context.role === "director";
    default:
      return false;
  }
}

export function canUseOrkExecutorMcpTool(session: McpSession, _tool: McpOrkExecutorToolName): boolean {
  if (!session.token.ork_executor) return false;
  return assertStage1TokenRole(session.accessContext);
}