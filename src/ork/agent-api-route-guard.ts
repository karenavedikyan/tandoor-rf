import type { Pool } from "pg";
import { OrkError } from "./errors";
import {
  orkAuthIsCoordinator,
  requireOrkGiveConclusion,
  requireOrkReadClaims,
  requireOrkWriteStageChat,
  type OrkApiAuth,
} from "./agent-api-auth";

export function idempotencyScopeRoute(httpRoute: string, auth: OrkApiAuth): string {
  if (auth.kind === "connected") return `${httpRoute}\u0001agent:${auth.agentCode}`;
  return httpRoute;
}

function forbid403(): never {
  throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
}

/** Проверка доступа к логическому маршруту run() до replay idempotency. */
export function guardOrkAgentRoute(logicalRoute: string, auth: OrkApiAuth): void {
  switch (logicalRoute) {
    case "executor.get":
    case "claims.put":
    case "claims.log":
    case "approvals.create":
    case "approvals.list":
    case "approvals.cancel":
    case "questions.create":
    case "questions.list":
    case "questions.get":
    case "questions.cancel":
    case "agents.sync":
    case "approval_rules.list":
    case "agents.list":
    case "notify":
    case "claims.subtasks.create":
    case "claims.subtasks.list":
    case "claims.messages.create":
    case "assignees.list":
      if (!orkAuthIsCoordinator(auth)) forbid403();
      break;
    case "stages.list":
    case "claims.get":
    case "claims.attachments.list":
    case "claims.chat.list":
      if (!requireOrkReadClaims(auth)) forbid403();
      break;
    case "claims.chat.post":
      if (!requireOrkWriteStageChat(auth)) forbid403();
      break;
    case "claims.agent_block.put":
      if (auth.kind !== "connected" || !requireOrkGiveConclusion(auth)) forbid403();
      break;
    default:
      break;
  }
}

export function claimMissingForAuth(
  auth: OrkApiAuth,
  row: { archived_at: Date | null; deleted_at: Date | null } | undefined,
  includeArchived: boolean,
): boolean {
  if (!row) return true;
  if (orkAuthIsCoordinator(auth)) {
    if (!includeArchived && (row.archived_at || row.deleted_at)) return true;
    return false;
  }
  return Boolean(row.archived_at || row.deleted_at);
}

export async function authMayUseIdempotencyReplay(pool: Pool, logicalRoute: string, auth: OrkApiAuth): Promise<boolean> {
  if (auth.kind === "coordinator") {
    guardOrkAgentRoute(logicalRoute, auth);
    return true;
  }
  const r = await pool.query<{
    ork_linked: boolean;
    perm_read_claims: boolean;
    perm_write_stage_chat: boolean;
    perm_give_conclusion: boolean;
  }>(
    `SELECT ork_linked, perm_read_claims, perm_write_stage_chat, perm_give_conclusion
       FROM agent_chat_agents
      WHERE id = $1::uuid AND deleted_at IS NULL`,
    [auth.agentChatId],
  );
  const row = r.rows[0];
  if (!row?.ork_linked) return false;
  const fresh: OrkApiAuth = {
    kind: "connected",
    agentCode: auth.agentCode,
    agentChatId: auth.agentChatId,
    ork_linked: row.ork_linked,
    perm_read_claims: row.perm_read_claims,
    perm_write_stage_chat: row.perm_write_stage_chat,
    perm_give_conclusion: row.perm_give_conclusion,
  };
  try {
    guardOrkAgentRoute(logicalRoute, fresh);
    return true;
  } catch (e) {
    if (e instanceof OrkError && e.status === 403) return false;
    throw e;
  }
}