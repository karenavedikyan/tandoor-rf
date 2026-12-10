import type { Pool } from "pg";
import { OrkError } from "./errors";
import { loadOrkSettings } from "./service";

export async function listApprovalSettings(pool: Pool) {
  const actions = await pool.query(
    `SELECT a.code, a.stage_code, a.title, a.description, a.sort_order, a.requires_approval,
            r.approver_kind, r.approver_user_id::text, r.approver_role, r.broken
       FROM ork_approval_actions a
       LEFT JOIN ork_approval_rules r ON r.action_code = a.code
      WHERE a.section = 'ork'
      ORDER BY a.sort_order, a.code`,
  );
  const second = await pool.query(
    `SELECT approver_kind, approver_user_id::text, approver_role, on_threshold, on_top_or_key, on_repeat
       FROM ork_approval_second_rule WHERE id = 1`,
  );
  const settings = await loadOrkSettings(pool);
  return { actions: actions.rows, second: second.rows[0] ?? null, thresholdRub: settings.thresholdRub };
}

export async function updateApprovalRule(
  pool: Pool,
  actorUserId: string,
  actionCode: string,
  body: { approverKind: "none" | "user" | "role"; approverUserId?: string | null; approverRole?: string | null },
) {
  const prior = await pool.query(`SELECT * FROM ork_approval_rules WHERE action_code = $1`, [actionCode]);
  if (!prior.rowCount) throw new OrkError(404, "NOT_FOUND", "Действие не найдено.");
  await pool.query(
    `UPDATE ork_approval_rules SET approver_kind=$2, approver_user_id=$3::uuid, approver_role=$4,
        broken=FALSE, updated_at=NOW(), updated_by=$5::uuid WHERE action_code=$1`,
    [actionCode, body.approverKind, body.approverUserId ?? null, body.approverRole ?? null, actorUserId],
  );
  await pool.query(
    `INSERT INTO ork_approval_rule_audit (actor_user_id, target, before, after)
     VALUES ($1::uuid, $2, $3::jsonb, $4::jsonb)`,
    [actorUserId, actionCode, JSON.stringify(prior.rows[0]), JSON.stringify(body)],
  );
}

export async function updateSecondRule(pool: Pool, actorUserId: string, body: Record<string, unknown>) {
  const prior = await pool.query(`SELECT * FROM ork_approval_second_rule WHERE id = 1`);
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

export async function listApproverOptions(pool: Pool) {
  const specialists = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_profiles p JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role IN ('ork_head', 'ork_executor')`,
  );
  const directors = await pool.query<{ id: string; full_name: string }>(
    `SELECT u.id::text, u.full_name FROM users u WHERE u.status = 'active' AND u.role = 'director' ORDER BY u.full_name`,
  );
  const users = await pool.query<{ id: string; full_name: string; role: string }>(
    `SELECT u.id::text, u.full_name, u.role FROM users u WHERE u.status = 'active'
      ORDER BY u.full_name LIMIT 500`,
  );
  const positions = LK_POSITION_OPTIONS.map((p) => {
    if (p.code === "ork_specialist") {
      const count = Number(specialists.rows[0]?.n ?? 0);
      return { ...p, hint: count ? `любой из ${count}` : "не назначен" };
    }
    if (p.code === "director" && directors.rows[0]) {
      return { ...p, hint: directors.rows[0]!.full_name };
    }
    return p;
  });
  return { positions, users: users.rows };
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
  return r.rows;
}