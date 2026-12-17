import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canEditOrkClaimSettings } from "./access";
import { buildClaimVisibilitySql } from "./client-zone";
import { buildDeliveryId, enqueueAgentEvent } from "./agent-webhook";
import { actorIsProjectExpert } from "./profile-roles";
import { OrkError } from "./errors";
import { OrkValidationError, parseText } from "./validate";
import { withTx } from "./service";
import { shortPersonName } from "./format";
import { writeOrkAudit } from "./audit";

type Db = Pool | PoolClient;

export const ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS = 30;
export const ORK_CLAIM_BULK_MAX = 200;

let purgeClockOverride: (() => Date) | undefined;

export function setOrkClaimPurgeClockForTests(fn: (() => Date) | undefined): void {
  purgeClockOverride = fn;
}

async function dbNow(db: Db): Promise<Date> {
  if (purgeClockOverride) return purgeClockOverride();
  const r = await db.query<{ now: Date }>("SELECT NOW() AS now");
  return r.rows[0]!.now;
}

export function canArchiveDeleteClaims(actor: OrkActor): boolean {
  return canEditOrkClaimSettings(actor);
}

export function canManageDeletedClaims(actor: OrkActor): boolean {
  return actor.isAdmin;
}

/** Active for staff lists, dashboard, SLA (not archived, not soft-deleted). */
export const CLAIM_STAFF_ACTIVE_SQL = "(c.archived_at IS NULL AND c.deleted_at IS NULL)";

export type ClaimLifecycleState = {
  id: string;
  claim_no: string;
  b24_task_id: string;
  client_name: string;
  archived_at: Date | null;
  deleted_at: Date | null;
  manual_by: string | null;
};

export async function loadClaimLifecycleState(db: Db, claimId: string, lock = false): Promise<ClaimLifecycleState | null> {
  const r = await db.query<ClaimLifecycleState>(
    `SELECT id::text, claim_no, b24_task_id::text, client_name, archived_at, deleted_at, manual_by::text
       FROM ork_claims WHERE id = $1::uuid ${lock ? "FOR UPDATE" : ""}`,
    [claimId],
  );
  return r.rows[0] ?? null;
}

export function claimIsArchived(row: Pick<ClaimLifecycleState, "archived_at">): boolean {
  return row.archived_at != null;
}

export function claimIsSoftDeleted(row: Pick<ClaimLifecycleState, "deleted_at">): boolean {
  return row.deleted_at != null;
}

export function claimIsHiddenFromStaff(row: Pick<ClaimLifecycleState, "deleted_at">): boolean {
  return row.deleted_at != null;
}

export async function assertClaimWritableByAgent(db: Db, claimId: string): Promise<ClaimLifecycleState> {
  const row = await loadClaimLifecycleState(db, claimId);
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (claimIsSoftDeleted(row)) throw new OrkError(409, "claim_deleted", "Рекламация удалена.");
  if (claimIsArchived(row)) throw new OrkError(409, "claim_archived", "Рекламация в архиве.");
  return row;
}

const NIL_CLAIM_UUID = "00000000-0000-0000-0000-000000000000";

export function isValidClaimUuid(s: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s) && s !== NIL_CLAIM_UUID
  );
}

/** Blocks human/agent-side mutations on archived or soft-deleted claims (lifecycle endpoints exempt). */
export async function assertClaimHumanMutationAllowed(
  db: Db,
  claimId: string,
  opts: { actor?: OrkActor | null; lock?: boolean } = {},
): Promise<ClaimLifecycleState> {
  const row = await loadClaimLifecycleState(db, claimId, opts.lock ?? false);
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (claimIsSoftDeleted(row)) {
    if (opts.actor && canManageDeletedClaims(opts.actor)) {
      throw new OrkError(409, "claim_deleted", "Рекламация удалена.");
    }
    throw new OrkError(404, "claim_deleted", "Рекламация не найдена.");
  }
  if (claimIsArchived(row)) {
    throw new OrkError(409, "claim_archived", "Рекламация в архиве.");
  }
  return row;
}

export async function assertClaimAllowsApprovalMutation(db: Db, claimId: string): Promise<void> {
  const row = await loadClaimLifecycleState(db, claimId, true);
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  if (claimIsSoftDeleted(row)) {
    throw new OrkError(409, "claim_deleted", "Рекламация удалена.");
  }
  if (claimIsArchived(row)) {
    throw new OrkError(409, "claim_archived", "Рекламация в архиве.");
  }
}

export function pluralClaimsRu(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 14) return `${n} рекламаций`;
  if (mod10 === 1) return `${n} рекламация`;
  if (mod10 >= 2 && mod10 <= 4) return `${n} рекламации`;
  return `${n} рекламаций`;
}

function parseReason(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  return parseText(raw, field, 120, false);
}

function parseIds(body: Record<string, unknown>): string[] {
  const raw = body.ids ?? body.claim_ids;
  if (!Array.isArray(raw) || !raw.length) throw new OrkValidationError("ids: массив UUID.");
  if (raw.length > ORK_CLAIM_BULK_MAX) throw new OrkValidationError(`Не больше ${ORK_CLAIM_BULK_MAX} рекламаций за раз.`);
  const ids = raw.map((v, i) => {
    const s = String(v ?? "").trim();
    if (!isValidClaimUuid(s)) throw new OrkValidationError(`ids[${i}]: UUID.`);
    return s;
  });
  return [...new Set(ids)];
}

async function lockClaimsForLifecycle(
  db: Db,
  actor: OrkActor,
  claimIds: string[],
  opts: { allowDeleted?: boolean; allowArchived?: boolean } = {},
): Promise<ClaimLifecycleState[]> {
  if (!canArchiveDeleteClaims(actor)) {
    throw new OrkError(403, "FORBIDDEN", "Нет прав на архив и удаление рекламаций.");
  }
  if (actorIsProjectExpert(actor.orkRoles) && actor.scope !== "all" && !actor.canConfigure) {
    throw new OrkError(403, "FORBIDDEN", "Нет прав на архив и удаление рекламаций.");
  }
  const scope = await buildClaimVisibilitySql(db, actor, 1);
  const r = await db.query<ClaimLifecycleState>(
    `SELECT c.id::text, c.claim_no, c.b24_task_id::text, c.client_name, c.archived_at, c.deleted_at, c.manual_by::text
       FROM ork_claims c
      WHERE c.id = ANY($1::uuid[]) AND (${scope.sql})
      ORDER BY c.claim_no
      FOR UPDATE`,
    [claimIds, ...scope.params],
  );
  if (r.rows.length !== claimIds.length) {
    throw new OrkError(404, "NOT_FOUND", "Одна или несколько рекламаций не найдены или недоступны.");
  }
  for (const row of r.rows) {
    if (claimIsSoftDeleted(row) && !opts.allowDeleted) {
      if (!canManageDeletedClaims(actor)) {
        throw new OrkError(404, "NOT_FOUND", "Одна или несколько рекламаций не найдены или недоступны.");
      }
      throw new OrkError(409, "claim_deleted", `№${row.claim_no} уже удалена.`);
    }
    if (claimIsArchived(row) && opts.allowArchived === false) {
      throw new OrkError(409, "claim_archived", `№${row.claim_no} уже в архиве.`);
    }
  }
  return r.rows;
}

const LIFECYCLE_OUTBOX_EVENT_TYPES = ["claim.archived", "claim.unarchived", "claim.deleted", "claim.restored"] as const;

async function cancelPendingAgentEventsForClaim(db: Db, b24TaskId: string, claimId: string): Promise<void> {
  await db.query(
    `DELETE FROM ork_agent_webhook_outbox
      WHERE status = 'pending'
        AND event_type <> ALL($4::text[])
        AND (
          payload->>'claim_b24_task_id' = $1
          OR delivery_id LIKE $2
          OR delivery_id LIKE $3
        )`,
    [b24TaskId, `claim:${claimId}%`, `${claimId}%`, LIFECYCLE_OUTBOX_EVENT_TYPES],
  );
}

async function clearClaimSideQueues(db: Db, claimId: string): Promise<void> {
  await db.query(`DELETE FROM ork_admin_copy_inbox WHERE claim_id = $1::uuid`, [claimId]);
  await db.query(
    `DELETE FROM ork_approver_reminder_inbox WHERE claim_id = $1::uuid`,
    [claimId],
  );
}

async function insertLifecycleEvent(
  db: Db,
  claimId: string,
  kind: string,
  text: string,
  actorUserId: string,
  actorName: string,
  payload: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
     VALUES ($1::uuid, $2, $3, $4::uuid, $5, $6::jsonb)`,
    [claimId, kind, text, actorUserId, actorName, JSON.stringify(payload)],
  );
}

function formatArchiveEventText(reason: string | null): string {
  return reason ? `Отправлена в архив: ${reason}` : "Отправлена в архив";
}

function formatDeleteEventText(reason: string | null): string {
  return reason ? `Удалена: ${reason}` : "Удалена";
}

async function enqueueLifecycleAgentEvent(
  db: Db,
  row: ClaimLifecycleState,
  eventType: string,
  author: { userId: string; name: string },
  extra: Record<string, unknown> = {},
): Promise<void> {
  await cancelPendingAgentEventsForClaim(db, row.b24_task_id, row.id);
  await enqueueAgentEvent(db, buildDeliveryId("claim", row.id, eventType, Date.now()), eventType, {
    event: eventType,
    claim_b24_task_id: Number(row.b24_task_id),
    claim_no: row.claim_no,
    author: { name: author.name, user_id: author.userId },
    ...extra,
  });
}

async function auditLifecycleBulk(
  db: Db,
  actor: OrkActor,
  action: string,
  rows: ClaimLifecycleState[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!rows.length) return;
  await writeOrkAudit(db, {
    channel: "lk",
    action,
    actorUserId: actor.userId,
    details: {
      claim_ids: rows.map((r) => r.id),
      claim_nos: rows.map((r) => r.claim_no),
      count: rows.length,
      ...extra,
    },
  });
}

export async function archiveOrkClaims(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ processed: number; message: string }> {
  const ids = parseIds(body);
  const reason = parseReason(body.reason, "reason");
  return withTx(pool, async (db) => {
    const rows = await lockClaimsForLifecycle(db, actor, ids, { allowArchived: false });
    const now = await dbNow(db);
    for (const row of rows) {
      await db.query(
        `UPDATE ork_claims SET archived_at = $2, archived_by = $3::uuid, archive_reason = $4, updated_at = NOW()
          WHERE id = $1::uuid AND archived_at IS NULL AND deleted_at IS NULL`,
        [row.id, now, actor.userId, reason],
      );
      await clearClaimSideQueues(db, row.id);
      await insertLifecycleEvent(db, row.id, "claim_archived", formatArchiveEventText(reason), actor.userId, actor.fullName, {
        reason,
      });
      await enqueueLifecycleAgentEvent(db, row, "claim.archived", { userId: actor.userId, name: actor.fullName }, { reason });
    }
    const n = rows.length;
    const message =
      n === 1
        ? `№${rows[0]!.claim_no} в архиве.`
        : `В архиве: ${pluralClaimsRu(n)}.`;
    await auditLifecycleBulk(db, actor, "claim.archive", rows, { reason });
    return { processed: n, message };
  });
}

export async function unarchiveOrkClaims(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ processed: number; message: string }> {
  const ids = parseIds(body);
  return withTx(pool, async (db) => {
    const rows = await lockClaimsForLifecycle(db, actor, ids, { allowDeleted: true, allowArchived: true });
    const toUnarchive = rows.filter((r) => claimIsArchived(r) && !claimIsSoftDeleted(r));
    const toRestore = rows.filter((r) => claimIsSoftDeleted(r));
    if (!toUnarchive.length && !toRestore.length) {
      throw new OrkValidationError("Нет архивных или удалённых рекламаций для возврата.");
    }
    for (const row of toUnarchive) {
      await db.query(
        `UPDATE ork_claims SET archived_at = NULL, archived_by = NULL, archive_reason = NULL, updated_at = NOW()
          WHERE id = $1::uuid AND archived_at IS NOT NULL AND deleted_at IS NULL`,
        [row.id],
      );
      await insertLifecycleEvent(db, row.id, "claim_unarchived", "Возвращена из архива", actor.userId, actor.fullName, {});
      await enqueueLifecycleAgentEvent(db, row, "claim.unarchived", { userId: actor.userId, name: actor.fullName });
    }
    if (toRestore.length && !canManageDeletedClaims(actor)) {
      throw new OrkError(404, "NOT_FOUND", "Одна или несколько рекламаций не найдены или недоступны.");
    }
    for (const row of toRestore) {
      const now = await dbNow(db);
      await db.query(
        `UPDATE ork_claims SET
           deleted_at = NULL, deleted_by = NULL, delete_reason = NULL,
           archived_at = COALESCE(archived_at, $2),
           archived_by = COALESCE(archived_by, $3::uuid),
           updated_at = NOW()
          WHERE id = $1::uuid AND deleted_at IS NOT NULL`,
        [row.id, now, actor.userId],
      );
      const wasArchived = claimIsArchived(row);
      const eventText = wasArchived ? "Восстановлена после удаления" : "Восстановлена в архив";
      await insertLifecycleEvent(db, row.id, "claim_restored", eventText, actor.userId, actor.fullName, {});
      await enqueueLifecycleAgentEvent(db, row, "claim.restored", { userId: actor.userId, name: actor.fullName });
    }
    const n = toUnarchive.length + toRestore.length;
    await auditLifecycleBulk(db, actor, "claim.unarchive", [...toUnarchive, ...toRestore]);
    if (n === 1) {
      const one = toUnarchive[0] ?? toRestore[0]!;
      const message = toRestore.length
        ? `№${one.claim_no} восстановлена.`
        : `№${one.claim_no} возвращена из архива.`;
      return { processed: 1, message };
    }
    const parts: string[] = [];
    if (toUnarchive.length) parts.push(`из архива: ${pluralClaimsRu(toUnarchive.length)}`);
    if (toRestore.length) parts.push(`после удаления: ${pluralClaimsRu(toRestore.length)}`);
    return { processed: n, message: `Возвращено (${parts.join("; ")}).` };
  });
}

export async function softDeleteOrkClaims(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ processed: number; message: string }> {
  const ids = parseIds(body);
  const reason = parseReason(body.reason, "reason");
  return withTx(pool, async (db) => {
    const toDelete = await lockClaimsForLifecycle(db, actor, ids, { allowDeleted: false });
    const now = await dbNow(db);
    for (const row of toDelete) {
      await db.query(
        `UPDATE ork_claims SET deleted_at = $2, deleted_by = $3::uuid, delete_reason = $4, updated_at = NOW()
          WHERE id = $1::uuid`,
        [row.id, now, actor.userId, reason],
      );
      await clearClaimSideQueues(db, row.id);
      await insertLifecycleEvent(db, row.id, "claim_deleted", formatDeleteEventText(reason), actor.userId, actor.fullName, {
        reason,
      });
      await enqueueLifecycleAgentEvent(db, row, "claim.deleted", { userId: actor.userId, name: actor.fullName }, { reason });
    }
    const n = toDelete.length;
    if (!n) throw new OrkValidationError("Нет рекламаций для удаления.");
    const suffix = canManageDeletedClaims(actor) ? "" : " Администратор может вернуть в течение 30 дней.";
    const message =
      n === 1
        ? `№${toDelete[0]!.claim_no} удалена.${suffix}`
        : `Удалено: ${pluralClaimsRu(n)}.${suffix}`;
    await auditLifecycleBulk(db, actor, "claim.delete", toDelete, { reason });
    return { processed: n, message };
  });
}

export async function restoreDeletedOrkClaims(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ processed: number; message: string }> {
  if (!canManageDeletedClaims(actor)) {
    throw new OrkError(403, "FORBIDDEN", "Восстанавливать удалённые может только администратор раздела.");
  }
  const ids = parseIds(body);
  return withTx(pool, async (db) => {
    const rows = await lockClaimsForLifecycle(db, actor, ids, { allowDeleted: true, allowArchived: true });
    const toRestore = rows.filter((r) => claimIsSoftDeleted(r));
    if (!toRestore.length) throw new OrkValidationError("Нет удалённых рекламаций в выборе.");
    const now = await dbNow(db);
    for (const row of toRestore) {
      const wasArchived = claimIsArchived(row);
      await db.query(
        `UPDATE ork_claims SET
           deleted_at = NULL, deleted_by = NULL, delete_reason = NULL,
           archived_at = COALESCE(archived_at, $2),
           archived_by = COALESCE(archived_by, $3::uuid),
           updated_at = NOW()
          WHERE id = $1::uuid`,
        [row.id, now, actor.userId],
      );
      const eventText = wasArchived ? "Восстановлена после удаления" : "Восстановлена в архив";
      await insertLifecycleEvent(db, row.id, "claim_restored", eventText, actor.userId, actor.fullName, {});
      await enqueueLifecycleAgentEvent(db, row, "claim.restored", { userId: actor.userId, name: actor.fullName });
    }
    const n = toRestore.length;
    const message = n === 1 ? `№${toRestore[0]!.claim_no} восстановлена.` : `Восстановлено: ${pluralClaimsRu(n)}.`;
    await auditLifecycleBulk(db, actor, "claim.restore", toRestore);
    return { processed: n, message };
  });
}

async function purgeClaimCascade(db: Db, row: ClaimLifecycleState): Promise<void> {
  const b24 = Number(row.b24_task_id);
  await cancelPendingAgentEventsForClaim(db, row.b24_task_id, row.id);
  await clearClaimSideQueues(db, row.id);
  await db.query(
    `UPDATE ork_claims SET repeat_of = array_remove(repeat_of, $1::bigint) WHERE $1::bigint = ANY(repeat_of)`,
    [b24],
  );
  await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [row.id]);
}

export async function purgeOrkClaimsPermanently(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ processed: number; message: string }> {
  if (!canManageDeletedClaims(actor)) {
    throw new OrkError(403, "FORBIDDEN", "Удалять навсегда может только администратор раздела.");
  }
  const ids = parseIds(body);
  const confirm = body.confirm;
  return withTx(pool, async (db) => {
    const rows = await lockClaimsForLifecycle(db, actor, ids, { allowDeleted: true, allowArchived: true });
    const targets = rows.filter((r) => claimIsSoftDeleted(r));
    if (!targets.length) throw new OrkValidationError("Окончательно можно удалить только уже удалённые рекламации.");
    if (targets.length === 1) {
      const expect = targets[0]!.claim_no;
      if (String(confirm ?? "").trim() !== expect) {
        throw new OrkValidationError("Введите номер рекламации для подтверждения.");
      }
    } else if (String(confirm ?? "").trim() !== String(targets.length)) {
      throw new OrkValidationError("Введите число выбранных рекламаций для подтверждения.");
    }
    const now = await dbNow(db);
    for (const row of targets) {
      const fresh = await loadClaimLifecycleState(db, row.id, true);
      if (!fresh || !claimIsSoftDeleted(fresh)) {
        throw new OrkError(409, "claim_deleted", "Рекламация уже изменена или восстановлена.");
      }
      const delMeta = await db.query<{
        deleted_at: Date | null;
        deleted_by: string | null;
        delete_reason: string | null;
      }>(
        `SELECT deleted_at, deleted_by::text, delete_reason FROM ork_claims WHERE id = $1::uuid`,
        [row.id],
      );
      const meta = delMeta.rows[0];
      await purgeClaimCascade(db, fresh);
      await db.query(
        `INSERT INTO ork_claim_purge_journal (
           claim_no, client_name, purged_at, purged_by_user_id, purged_by_label,
           deleted_at, deleted_by_user_id, delete_reason
         ) VALUES ($1, $2, $3, $4::uuid, $5, $6, $7::uuid, $8)`,
        [
          fresh.claim_no,
          fresh.client_name,
          now,
          actor.userId,
          shortPersonName(actor.fullName),
          meta?.deleted_at ?? null,
          meta?.deleted_by ?? null,
          meta?.delete_reason ?? null,
        ],
      );
    }
    await auditLifecycleBulk(db, actor, "claim.purge", targets);
    const n = targets.length;
    const message =
      n === 1
        ? `№${targets[0]!.claim_no} удалена навсегда. Запись в журнале.`
        : `Удалено навсегда: ${pluralClaimsRu(n)}. Запись в журнале.`;
    return { processed: n, message };
  });
}

export type PurgeRunStats = { purged: number };

async function purgeExpiredClaimsBatch(pool: Pool, cutoff: Date, now: Date): Promise<number> {
  const r = await pool.query<ClaimLifecycleState>(
    `SELECT id::text, claim_no, b24_task_id::text, client_name, archived_at, deleted_at, manual_by::text
       FROM ork_claims
      WHERE deleted_at IS NOT NULL AND deleted_at < $1::timestamptz
      ORDER BY deleted_at
      LIMIT 100`,
    [cutoff],
  );
  let purged = 0;
  for (const row of r.rows) {
    await withTx(pool, async (db) => {
      const locked = await loadClaimLifecycleState(db, row.id, true);
      if (!locked?.deleted_at || locked.deleted_at >= cutoff) return;
      const m = {
        deleted_at: locked.deleted_at,
        deleted_by: await db.query<{ deleted_by: string | null }>(
          `SELECT deleted_by::text FROM ork_claims WHERE id = $1::uuid`,
          [row.id],
        ).then((x) => x.rows[0]?.deleted_by ?? null),
        delete_reason: await db.query<{ delete_reason: string | null }>(
          `SELECT delete_reason FROM ork_claims WHERE id = $1::uuid`,
          [row.id],
        ).then((x) => x.rows[0]?.delete_reason ?? null),
      };
      await purgeClaimCascade(db, locked);
      await db.query(
        `INSERT INTO ork_claim_purge_journal (
           claim_no, client_name, purged_at, purged_by_label, deleted_at, deleted_by_user_id, delete_reason
         ) VALUES ($1, $2, $3, 'автоматически', $4, $5::uuid, $6)`,
        [locked.claim_no, locked.client_name, now, m.deleted_at, m.deleted_by, m.delete_reason],
      );
      purged += 1;
    });
  }
  return purged;
}

export async function runOrkClaimAutoPurgeOnce(pool: Pool): Promise<PurgeRunStats> {
  const now = await dbNow(pool);
  const cutoff = new Date(now.getTime() - ORK_CLAIM_SOFT_DELETE_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  let purged = 0;
  for (;;) {
    const batch = await purgeExpiredClaimsBatch(pool, cutoff, now);
    purged += batch;
    if (batch === 0) break;
  }
  return { purged };
}

export function startOrkClaimPurgeWorker(pool: Pool, intervalMs = 24 * 60 * 60 * 1000): { stop: () => void } {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    void runOrkClaimAutoPurgeOnce(pool)
      .catch(() => console.error("ORK claim purge worker: tick failed"))
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export async function resolveClaimCardAccess(
  pool: Pool,
  actor: OrkActor,
  claimId: string,
  visible: boolean,
  row: ClaimLifecycleState | null,
): Promise<"ok" | "deleted_admin" | "deleted_hidden" | "expert_archived"> {
  if (!visible || !row) return "deleted_hidden";
  if (claimIsSoftDeleted(row)) {
    return canManageDeletedClaims(actor) ? "deleted_admin" : "deleted_hidden";
  }
  if (claimIsArchived(row) && actorIsProjectExpert(actor.orkRoles) && !canArchiveDeleteClaims(actor)) {
    return "expert_archived";
  }
  return "ok";
}