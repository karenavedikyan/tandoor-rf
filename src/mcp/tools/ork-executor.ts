import { loadB24TaskDescription } from "../../ork/claim-agent-intake-api";
import type { Pool } from "pg";
import { loadOrkConfig } from "../../ork/config";
import { listApprovalRulesForAgent } from "../../ork/approval-settings";
import { loadOrkExecutor, loadOrkExecutorMeta } from "../../ork/executor";
import {
  addClaimLog,
  cancelApproval,
  claimLkUrl,
  createApproval,
  loadClaimAgentSnapshot,
  upsertClaim,
} from "../../ork/service";
import { OrkError } from "../../ork/errors";
import { OrkValidationError, parseApprovalInput, parseB24Id, parseClaimInput, parseClaimLogInput } from "../../ork/validate";
import type { McpSession } from "../session";

function parseLimit(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

async function requireCoworkExecutor(pool: Pool): Promise<{ error: { code: string; message: string } } | null> {
  if (!loadOrkConfig().enabled) {
    return { error: { code: "NOT_FOUND", message: "Раздел ОРК отключён." } };
  }
  if ((await loadOrkExecutor(pool)) !== "cowork") {
    return { error: { code: "EXECUTOR_INACTIVE", message: "Исполнитель ОРК — не Cowork." } };
  }
  return null;
}

export async function mcpOrkExecutorStatus(pool: Pool): Promise<unknown> {
  if (!loadOrkConfig().enabled) {
    return { error: { code: "NOT_FOUND", message: "Раздел ОРК отключён." } };
  }
  const meta = await loadOrkExecutorMeta(pool);
  return {
    executor: meta.executor,
    active: meta.executor === "cowork",
    changed_at: meta.executorChangedAt,
    changed_by: meta.executorChangedBy?.fullName ?? null,
  };
}

export async function mcpOrkEvents(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  const limit = parseLimit(args.limit, 100, 50);
  const r = await pool.query<{ id: string; created_at: Date; event_type: string; payload: unknown }>(
    `SELECT id::text, created_at, event_type, payload
       FROM ork_agent_webhook_outbox
      WHERE status IN ('pending', 'failed')
      ORDER BY id ASC
      LIMIT $1`,
    [limit],
  );
  return {
    items: r.rows.map((row) => ({
      id: Number(row.id),
      created_at: row.created_at.toISOString(),
      event_type: row.event_type,
      payload: row.payload,
    })),
  };
}

export async function mcpOrkEventAck(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  const idRaw = args.id;
  const id = typeof idRaw === "number" ? idRaw : typeof idRaw === "string" ? Number(idRaw) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) {
    return { error: { code: "VALIDATION_ERROR", message: "id: положительное целое." } };
  }
  const existing = await pool.query<{ status: string; consumed_by: string | null }>(
    `SELECT status, consumed_by FROM ork_agent_webhook_outbox WHERE id = $1`,
    [id],
  );
  const row = existing.rows[0];
  if (!row) {
    return { error: { code: "NOT_FOUND", message: "Событие не найдено." } };
  }
  if (row.status === "delivered") {
    if (row.consumed_by === "cowork") return { id, status: "delivered" };
    return { error: { code: "CONFLICT", message: "Событие уже доставлено агентам." } };
  }
  if (row.status !== "pending" && row.status !== "failed") {
    return { error: { code: "CONFLICT", message: "Событие нельзя подтвердить в текущем статусе." } };
  }
  await pool.query(
    `UPDATE ork_agent_webhook_outbox
        SET status = 'delivered', consumed_by = 'cowork', delivered_at = COALESCE(delivered_at, NOW()), updated_at = NOW()
      WHERE id = $1`,
    [id],
  );
  return { id, status: "delivered" };
}

export async function mcpOrkClaimGet(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  const taskId = parseB24Id(args.b24_task_id ?? args.task_id, "b24_task_id");
  if (!taskId) return { error: { code: "VALIDATION_ERROR", message: "Поле b24_task_id обязательно." } };
  const row = await pool.query<{ id: string; b24_url: string | null }>(
    `SELECT id::text, b24_url FROM ork_claims WHERE b24_task_id = $1`,
    [taskId],
  );
  if (!row.rows[0]) return { error: { code: "NOT_FOUND", message: "Претензия не найдена." } };
  const snapshot = await loadClaimAgentSnapshot(pool, row.rows[0].id);
  const b24_task_description = await loadB24TaskDescription(pool, row.rows[0].id);
  return {
    claim_id: row.rows[0].id,
    lk_url: claimLkUrl(row.rows[0].id),
    b24_url: row.rows[0].b24_url,
    ...snapshot,
    b24_task_description,
  };
}

export async function mcpOrkClaimUpsert(pool: Pool, _session: McpSession, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  const taskId = parseB24Id(args.b24_task_id ?? args.task_id, "b24_task_id");
  if (!taskId) return { error: { code: "VALIDATION_ERROR", message: "Поле b24_task_id обязательно." } };
  try {
    const input = parseClaimInput(String(taskId), args);
    const { claimId, created } = await upsertClaim(pool, input);
    const snapshot = await loadClaimAgentSnapshot(pool, claimId);
    return {
      claim_id: claimId,
      lk_url: claimLkUrl(claimId),
      ...snapshot,
      created,
    };
  } catch (error) {
    if (error instanceof OrkValidationError) {
      return { error: { code: "VALIDATION_ERROR", message: error.message } };
    }
    if (error instanceof OrkError) {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

export async function mcpOrkClaimLog(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  try {
    const taskId = parseB24Id(args.b24_task_id ?? args.task_id, "b24_task_id");
    if (!taskId) return { error: { code: "VALIDATION_ERROR", message: "Поле b24_task_id обязательно." } };
    const logInput = parseClaimLogInput(args);
    const { eventId } = await addClaimLog(pool, taskId, logInput.text, logInput.agentCode);
    return { event_id: eventId };
  } catch (error) {
    if (error instanceof OrkValidationError) {
      return { error: { code: "VALIDATION_ERROR", message: error.message } };
    }
    if (error instanceof OrkError) {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

export async function mcpOrkApprovalRequest(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  try {
    const created = await createApproval(pool, parseApprovalInput(args));
    return { approval_id: created.approvalId, status: created.status };
  } catch (error) {
    if (error instanceof OrkValidationError) {
      return { error: { code: "VALIDATION_ERROR", message: error.message } };
    }
    if (error instanceof OrkError) {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

export async function mcpOrkApprovalCancel(pool: Pool, args: Record<string, unknown>): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  const id = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
  if (!/^apr_[A-Za-z0-9]{8,40}$/.test(id)) {
    return { error: { code: "NOT_FOUND", message: "Запрос не найден." } };
  }
  try {
    const r = await cancelApproval(pool, id);
    return { approval_id: id, status: r.status };
  } catch (error) {
    if (error instanceof OrkError) {
      return { error: { code: error.code, message: error.message } };
    }
    throw error;
  }
}

export async function mcpOrkApprovalRules(pool: Pool): Promise<unknown> {
  const gate = await requireCoworkExecutor(pool);
  if (gate) return gate;
  return { items: await listApprovalRulesForAgent(pool) };
}