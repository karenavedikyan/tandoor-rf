import type { Pool } from "pg";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import { loadAdminNotifySettings } from "./admin-copy";
import { countOpenOrkClaims } from "./executor";
import { loadOrkSettings, withTx } from "./service";
import { evaluateStoredRuleBroken } from "./approval-resolve";

const LK_APPROVER_ROLE_CODES = new Set([
  "ork_specialist", "rop", "director", "regional_manager", "manager", "logistic",
]);

export async function listApprovalSettings(pool: Pool) {
  const actions = await pool.query(
    `SELECT a.code, a.stage_code, a.title, a.description, a.sort_order, a.requires_approval,
            r.approver_kind, r.approver_user_id::text, r.approver_role, r.broken
       FROM ork_approval_actions a
       LEFT JOIN ork_approval_rules r ON r.action_code = a.code
      WHERE a.section = 'ork'
      ORDER BY a.sort_order, a.code`,
  );
  const categoryRows = await pool.query<{
    action_code: string;
    category: string;
    approver_kind: string;
    approver_user_id: string | null;
    approver_role: string | null;
    broken: boolean;
  }>(
    `SELECT action_code, category, approver_kind, approver_user_id::text, approver_role, broken
       FROM ork_approval_category_rules`,
  );
  const byAction = new Map<string, Record<string, { approver_kind: string; approver_user_id: string | null; approver_role: string | null; broken: boolean }>>();
  for (const row of categoryRows.rows) {
    const broken =
      row.broken
      || (await evaluateStoredRuleBroken(pool, {
        approver_kind: row.approver_kind as "none" | "user" | "role",
        approver_user_id: row.approver_user_id,
        approver_role: row.approver_role,
        broken: row.broken,
      }, null));
    const map = byAction.get(row.action_code) ?? {};
    map[row.category] = {
      approver_kind: row.approver_kind,
      approver_user_id: row.approver_user_id,
      approver_role: row.approver_role,
      broken,
    };
    byAction.set(row.action_code, map);
  }
  const second = await pool.query(
    `SELECT approver_kind, approver_user_id::text, approver_role, on_threshold, on_top_or_key, on_repeat
       FROM ork_approval_second_rule WHERE id = 1`,
  );
  const settings = await loadOrkSettings(pool);
  const admin = await loadAdminNotifySettings(pool);
  const adminUser = admin.userId
    ? await pool.query<{ id: string; full_name: string }>(
        `SELECT u.id::text, u.full_name FROM users u WHERE u.id=$1::uuid AND u.status='active'`,
        [admin.userId],
      )
    : { rows: [] as Array<{ id: string; full_name: string }> };
  const openClaimsCount = await countOpenOrkClaims(pool);
  return {
    actions: actions.rows.map((a: { code: string }) => ({
      ...a,
      by_category: byAction.get(a.code) ?? {},
    })),
    second: second.rows[0] ?? null,
    thresholdRub: settings.thresholdRub,
    adminNotifyCopy: admin.enabled,
    adminNotifyUser: adminUser.rows[0] ?? null,
    executor: settings.executor,
    executorChangedAt: settings.executorChangedAt,
    executorChangedBy: settings.executorChangedBy,
    openClaimsCount,
  };
}

export async function updateAdminNotifySettings(
  pool: Pool,
  actorUserId: string,
  body: { admin_notify_copy?: boolean; admin_notify_user_id?: string | null },
): Promise<void> {
  if (body.admin_notify_copy !== undefined && typeof body.admin_notify_copy !== "boolean") {
    throw new OrkValidationError("admin_notify_copy: true/false.");
  }
  if (body.admin_notify_user_id) {
    const u = await pool.query("SELECT 1 FROM users WHERE id=$1::uuid AND status='active'", [body.admin_notify_user_id]);
    if (!u.rowCount) throw new OrkValidationError("Выберите активного пользователя.");
  }
  if (body.admin_notify_copy !== undefined) {
    await pool.query(
      `UPDATE ork_settings SET admin_notify_copy=$1, updated_at=NOW(), updated_by=$2::uuid WHERE id=1`,
      [body.admin_notify_copy, actorUserId],
    );
  }
  if (body.admin_notify_user_id !== undefined) {
    await pool.query(
      `UPDATE ork_settings SET admin_notify_user_id=$1::uuid, updated_at=NOW(), updated_by=$2::uuid WHERE id=1`,
      [body.admin_notify_user_id, actorUserId],
    );
  }
}

export async function listWebhookDeliveries(pool: Pool, eventType: string | null, limit = 100) {
  const r = await pool.query(
    `SELECT o.id::text, o.delivery_id, o.event_type, o.status, o.attempts, o.last_http_status, o.delivered_at,
            o.created_at, o.updated_at,
            COALESCE(NULLIF(TRIM(o.payload->>'claim_no'), ''), c.claim_no) AS claim_no
       FROM ork_agent_webhook_outbox o
       LEFT JOIN ork_claims c ON c.b24_task_id = (NULLIF(o.payload->>'claim_b24_task_id', ''))::bigint
      WHERE ($1::text IS NULL OR o.event_type = $1)
      ORDER BY o.created_at DESC LIMIT $2`,
    [eventType, limit],
  );
  return r.rows;
}

export function assertApprovalApproverBody(body: {
  approverKind: "none" | "user" | "role";
  approverUserId?: string | null;
  approverRole?: string | null;
}): void {
  if (body.approverKind === "user" && !body.approverUserId) {
    throw new OrkValidationError("Выберите сотрудника из списка.");
  }
  if (body.approverKind === "role") {
    if (!body.approverRole) throw new OrkValidationError("Выберите должность из списка.");
    if (!LK_APPROVER_ROLE_CODES.has(body.approverRole)) {
      throw new OrkValidationError("Неизвестная должность согласующего.");
    }
  }
}

export async function updateApprovalRule(
  pool: Pool,
  actorUserId: string,
  actionCode: string,
  body: { approverKind: "none" | "user" | "role"; approverUserId?: string | null; approverRole?: string | null },
) {
  assertApprovalApproverBody(body);
  await withTx(pool, async (db) => {
    if (body.approverKind === "user" && body.approverUserId) {
      const u = await db.query(`SELECT 1 FROM users WHERE id=$1::uuid AND status='active'`, [body.approverUserId]);
      if (!u.rowCount) throw new OrkValidationError("Сотрудник не найден или неактивен.");
    }
    const prior = await db.query(`SELECT * FROM ork_approval_rules WHERE action_code = $1`, [actionCode]);
    if (!prior.rowCount) throw new OrkError(404, "NOT_FOUND", "Действие не найдено.");
    const requiresApproval = body.approverKind !== "none";
    await db.query(
      `UPDATE ork_approval_rules SET approver_kind=$2, approver_user_id=$3::uuid, approver_role=$4,
          broken=FALSE, updated_at=NOW(), updated_by=$5::uuid WHERE action_code=$1`,
      [actionCode, body.approverKind, body.approverUserId ?? null, body.approverRole ?? null, actorUserId],
    );
    await db.query(
      `UPDATE ork_approval_actions SET requires_approval=$2 WHERE code=$1 AND section='ork'`,
      [actionCode, requiresApproval],
    );
    if (body.approverKind === "none") {
      const cats = await db.query<{ category: string; approver_kind: string; approver_user_id: string | null; approver_role: string | null; broken: boolean }>(
        `SELECT category, approver_kind, approver_user_id::text, approver_role, broken FROM ork_approval_category_rules WHERE action_code=$1`,
        [actionCode],
      );
      await db.query(`DELETE FROM ork_approval_category_rules WHERE action_code=$1`, [actionCode]);
      for (const row of cats.rows) {
        await db.query(
          `INSERT INTO ork_approval_rule_audit (actor_user_id, target, category, before, after)
           VALUES ($1::uuid, $2, $3, $4::jsonb, '{}'::jsonb)`,
          [actorUserId, actionCode, row.category, JSON.stringify(row)],
        );
      }
    }
    await db.query(
      `INSERT INTO ork_approval_rule_audit (actor_user_id, target, before, after)
       VALUES ($1::uuid, $2, $3::jsonb, $4::jsonb)`,
      [actorUserId, actionCode, JSON.stringify(prior.rows[0]), JSON.stringify(body)],
    );
  });
}

export async function updateSecondRule(pool: Pool, actorUserId: string, body: Record<string, unknown>) {
  const prior = await pool.query(`SELECT * FROM ork_approval_second_rule WHERE id = 1`);
  const kind = body.approver_kind;
  if (kind === "user" && !body.approver_user_id) {
    throw new OrkValidationError("Выберите сотрудника для второго ответа.");
  }
  if (kind === "role" && body.approver_role && !LK_APPROVER_ROLE_CODES.has(String(body.approver_role))) {
    throw new OrkValidationError("Неизвестная должность для второго ответа.");
  }
  if (body.threshold_rub !== undefined && body.threshold_rub !== null) {
    const threshold = Number(body.threshold_rub);
    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new OrkValidationError("Порог суммы: укажите неотрицательное число.");
    }
    await pool.query(
      `UPDATE ork_settings SET second_approver_threshold_rub=$1, updated_at=NOW(), updated_by=$2::uuid WHERE id=1`,
      [threshold, actorUserId],
    );
  }
  await pool.query(
    `UPDATE ork_approval_second_rule SET
       approver_kind = COALESCE($1, approver_kind),
       approver_user_id = $2::uuid,
       approver_role = COALESCE($3, approver_role),
       on_threshold = COALESCE($4, on_threshold),
       on_top_or_key = COALESCE($5, on_top_or_key),
       on_repeat = COALESCE($6, on_repeat),
       updated_at = NOW(),
       updated_by = $7::uuid
     WHERE id = 1`,
    [
      body.approver_kind ?? null,
      body.approver_user_id ?? null,
      body.approver_role ?? null,
      body.on_threshold ?? null,
      body.on_top_or_key ?? null,
      body.on_repeat ?? null,
      actorUserId,
    ],
  );
  await pool.query(
    `INSERT INTO ork_approval_rule_audit (actor_user_id, target, before, after)
     VALUES ($1::uuid, 'second_rule', $2::jsonb, $3::jsonb)`,
    [actorUserId, JSON.stringify(prior.rows[0] ?? {}), JSON.stringify(body)],
  );
}

export const LK_POSITION_OPTIONS = [
  { code: "ork_specialist", label: "Специалист ОРК", hint: null as string | null, teamTag: null as string | null, clientsTag: null as string | null },
  { code: "rop", label: "РОП", hint: null, teamTag: "своя команда", clientsTag: null },
  { code: "director", label: "Директор", hint: null, teamTag: null, clientsTag: null },
  { code: "regional_manager", label: "Региональный менеджер", hint: null, teamTag: null, clientsTag: "свои клиенты" },
  { code: "manager", label: "Менеджер", hint: null, teamTag: null, clientsTag: "свои клиенты" },
  { code: "logistic", label: "Логист", hint: null, teamTag: null, clientsTag: null },
] as const;

const USER_ROLE_LABELS: Record<string, string> = {
  admin: "Админ",
  director: "Директор",
  manager: "Менеджер",
  logistic: "Логист",
  rop: "РОП",
  regional_manager: "Региональный менеджер",
};

async function activeUsersForRole(pool: Pool, role: string): Promise<string[]> {
  const r = await pool.query<{ full_name: string }>(
    `SELECT full_name FROM users WHERE status = 'active' AND role = $1 ORDER BY full_name`,
    [role],
  );
  return r.rows.map((row) => row.full_name);
}

function hintForRoleHeadcount(names: string[]): string | null {
  if (!names.length) return "не назначен";
  if (names.length === 1) return names[0]!;
  return `любой из ${names.length}`;
}

export async function listApproverOptions(pool: Pool) {
  const specialists = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_profiles p JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role IN ('ork_head', 'ork_executor')`,
  );
  const directors = await activeUsersForRole(pool, "director");
  const logistics = await activeUsersForRole(pool, "logistic");
  const users = await pool.query<{ id: string; full_name: string; role: string }>(
    `SELECT u.id::text, u.full_name, u.role FROM users u WHERE u.status = 'active'
      ORDER BY u.full_name LIMIT 500`,
  );
  const positions = LK_POSITION_OPTIONS.map((p) => {
    if (p.code === "ork_specialist") {
      const count = Number(specialists.rows[0]?.n ?? 0);
      return { ...p, hint: count ? `любой из ${count}` : "не назначен" };
    }
    if (p.code === "director") {
      return { ...p, hint: hintForRoleHeadcount(directors) };
    }
    if (p.code === "logistic") {
      return { ...p, hint: hintForRoleHeadcount(logistics) };
    }
    const tagHint = p.teamTag ?? p.clientsTag;
    return { ...p, hint: (tagHint ?? p.hint) as string | null };
  });
  return {
    positions,
    users: users.rows.map((u) => ({
      ...u,
      role_label: USER_ROLE_LABELS[u.role] ?? u.role,
    })),
  };
}

export async function listApprovalRulesForAgent(pool: Pool) {
  const r = await pool.query(
    `SELECT a.code AS action_code, a.stage_code, a.requires_approval,
            r.approver_kind, r.approver_role,
            s.on_threshold, s.on_top_or_key, s.on_repeat, s.approver_role AS second_role
       FROM ork_approval_actions a
       LEFT JOIN ork_approval_rules r ON r.action_code = a.code
       LEFT JOIN ork_approval_second_rule s ON s.id = 1
      WHERE a.section = 'ork'
      ORDER BY a.sort_order`,
  );
  const cats = await pool.query<{ action_code: string; category: string; approver_kind: string; approver_role: string | null }>(
    `SELECT action_code, category, approver_kind, approver_role FROM ork_approval_category_rules`,
  );
  const byAction = new Map<string, Record<string, { approver_kind: string; approver_role: string | null }>>();
  for (const row of cats.rows) {
    const m = byAction.get(row.action_code) ?? {};
    m[row.category] = { approver_kind: row.approver_kind, approver_role: row.approver_role };
    byAction.set(row.action_code, m);
  }
  return r.rows.map((row) => ({
    ...row,
    by_category: byAction.get(row.action_code) ?? {},
  }));
}