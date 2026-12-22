import type { PoolClient } from "pg";
import type { Pool } from "pg";
import { canViewClaim } from "./claim-access";
import { loadOrkActor } from "./access";
import { OrkError } from "./errors";
import { loadClaimLifecycle } from "./claim-chat-threads";

type Db = Pool | PoolClient;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function assertChatMemberUserId(userId: string): void {
  const id = userId.trim();
  if (!UUID_RE.test(id)) {
    throw new OrkError(422, "VALIDATION_ERROR", "Некорректный идентификатор сотрудника.");
  }
}

export function assertChatMemberAgentCode(code: string): void {
  const c = code.trim();
  if (c.length < 1 || c.length > 64 || !/^[a-z0-9_]+$/i.test(c)) {
    throw new OrkError(422, "VALIDATION_ERROR", "Некорректный код агента.");
  }
}

export async function assertActiveOrkAgent(db: Db, agentCode: string): Promise<void> {
  assertChatMemberAgentCode(agentCode);
  const r = await db.query(
    `SELECT 1 FROM ork_agents WHERE code = $1 AND section = 'ork' AND active LIMIT 1`,
    [agentCode.trim()],
  );
  if (!(r.rowCount ?? 0)) {
    throw new OrkError(422, "VALIDATION_ERROR", "Агент не найден или неактивен.");
  }
}

export async function assertUserMayAccessClaim(db: Db, claimId: string, userId: string): Promise<void> {
  assertChatMemberUserId(userId);
  const actor = await loadOrkActor(db, userId);
  if (!actor) {
    throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник не найден или неактивен.");
  }
  const claim = await loadClaimLifecycle(db, claimId);
  if (!(await canViewClaim(db, actor, claim))) {
    throw new OrkError(422, "VALIDATION_ERROR", "У сотрудника нет доступа к этой рекламации.");
  }
}

export async function validateChatMemberInputs(
  db: Db,
  claimId: string,
  agentCodes: string[],
  userIds: string[],
): Promise<void> {
  for (const c of agentCodes) await assertActiveOrkAgent(db, c);
  for (const u of userIds) await assertUserMayAccessClaim(db, claimId, u);
}