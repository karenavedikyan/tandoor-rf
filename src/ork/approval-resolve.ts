import type { Pool, PoolClient } from "pg";
import type { UserRole } from "../shared/user";
import { userCanAccessClientGuid } from "./client-zone";
import { OrkError } from "./errors";

type Db = Pool | PoolClient;

export type ResolvedApprover = {
  userId: string;
  lkRole: string;
  orkRole: string | null;
  slot: 1 | 2;
  reason: string;
};

const ZONE_LK_ROLES = new Set(["manager", "regional_manager", "rop"]);

async function activeDirectors(db: Db): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id::text FROM users u WHERE u.status = 'active' AND u.role = 'director' ORDER BY u.created_at`,
  );
  return r.rows.map((row) => row.id);
}

async function usersByLkRole(db: Db, role: string): Promise<Array<{ user_id: string; role: string }>> {
  const r = await db.query<{ user_id: string; role: string }>(
    `SELECT u.id::text AS user_id, u.role FROM users u
      WHERE u.status = 'active' AND u.role = $1
      ORDER BY u.created_at`,
    [role],
  );
  return r.rows;
}

async function orkSpecialists(db: Db): Promise<Array<{ user_id: string; ork_role: string }>> {
  const r = await db.query<{ user_id: string; ork_role: string }>(
    `SELECT p.user_id::text, p.ork_role FROM ork_profiles p
      JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status = 'active' AND p.ork_role IN ('ork_head', 'ork_executor')
      ORDER BY p.created_at`,
  );
  return r.rows;
}

async function userById(db: Db, userId: string): Promise<{ user_id: string; role: string; status: string } | null> {
  const r = await db.query<{ user_id: string; role: string; status: string }>(
    `SELECT id::text AS user_id, role, status FROM users WHERE id = $1::uuid`,
    [userId],
  );
  return r.rows[0] ?? null;
}

async function canUserAccessClient(db: Db, userId: string, lkRole: UserRole, clientGuid: string | null): Promise<boolean> {
  return userCanAccessClientGuid(db, userId, lkRole, clientGuid);
}

async function ropForClient(db: Db, clientGuid: string | null): Promise<string[]> {
  if (!clientGuid) return [];
  const r = await db.query<{ user_id: string }>(
    `SELECT DISTINCT u.id::text AS user_id
       FROM onec_v3_legal_entities le
       JOIN onec_wholesale_employee_team_memberships m
         ON lower(m.guid_manager::text) = lower(NULLIF(TRIM(le.managers->>'guidManager'), ''))
       JOIN onec_wholesale_team_groups g ON g.guid_team = m.guid_team
       JOIN user_onec_employee_links l ON l.employee_id = g.guid_team_leader AND l.revoked_at IS NULL
       JOIN users u ON u.id = l.user_id AND u.status = 'active' AND u.role = 'rop'
      WHERE le.guid_client = $1::uuid`,
    [clientGuid],
  );
  return r.rows.map((row) => row.user_id);
}

async function pickFromRole(
  db: Db,
  role: string,
  clientGuid: string | null,
  specificUserId: string | null,
): Promise<string[]> {
  if (role === "ork_specialist") {
    const rows = await orkSpecialists(db);
    if (!rows.length) return activeDirectors(db);
    return rows.map((r) => r.user_id);
  }
  if (specificUserId) {
    const u = await userById(db, specificUserId);
    if (!u || u.status !== "active") return activeDirectors(db);
    if (clientGuid && ZONE_LK_ROLES.has(u.role) && !(await canUserAccessClient(db, u.user_id, u.role as UserRole, clientGuid))) {
      const rops = await ropForClient(db, clientGuid);
      if (rops.length) return rops;
      return activeDirectors(db);
    }
    return [u.user_id];
  }
  if (role === "rop") {
    if (clientGuid) {
      const rops = await ropForClient(db, clientGuid);
      if (rops.length) return rops;
      return activeDirectors(db);
    }
    const all = await usersByLkRole(db, "rop");
    return all.length ? all.map((r) => r.user_id) : activeDirectors(db);
  }
  if (ZONE_LK_ROLES.has(role)) {
    const candidates = await usersByLkRole(db, role);
    if (!clientGuid) return candidates.length ? candidates.map((c) => c.user_id) : activeDirectors(db);
    const matched: string[] = [];
    for (const c of candidates) {
      if (await canUserAccessClient(db, c.user_id, c.role as UserRole, clientGuid)) matched.push(c.user_id);
    }
    if (matched.length) return matched;
    const rops = await ropForClient(db, clientGuid);
    if (rops.length) return rops;
    return activeDirectors(db);
  }
  if (role === "director") return activeDirectors(db);
  const generic = await usersByLkRole(db, role);
  return generic.length ? generic.map((g) => g.user_id) : activeDirectors(db);
}

export type ApprovalRuleRow = {
  action_code: string;
  approver_kind: string;
  approver_user_id: string | null;
  approver_role: string | null;
  broken: boolean;
};

export type SecondRuleRow = {
  approver_kind: string;
  approver_user_id: string | null;
  approver_role: string | null;
  on_threshold: boolean;
  on_top_or_key: boolean;
  on_repeat: boolean;
};

export function mapStageToActionCode(stage: string, clientIsTop: boolean, clientIsKey: boolean): string {
  if (stage === "M5") return clientIsTop || clientIsKey ? "M5_KEY" : "M5_REGULAR";
  const known = new Set(["P1", "M2", "F1", "P4", "M4", "P5", "P7", "F4"]);
  if (known.has(stage)) return stage;
  return "DECISION";
}

export async function ensureActionRegistered(db: Db, actionCode: string, stage: string, title: string): Promise<void> {
  await db.query(
    `INSERT INTO ork_approval_actions (code, stage_code, title, description, sort_order, requires_approval)
     VALUES ($1, $2, $3, '', 900, TRUE)
     ON CONFLICT (code) DO NOTHING`,
    [actionCode, stage, title],
  );
  await db.query(
    `INSERT INTO ork_approval_rules (action_code, approver_kind, approver_role)
     SELECT $1, 'role', 'ork_specialist'
     WHERE NOT EXISTS (SELECT 1 FROM ork_approval_rules WHERE action_code = $1)`,
    [actionCode],
  );
}

export async function loadApprovalRule(db: Db, actionCode: string): Promise<ApprovalRuleRow | null> {
  const r = await db.query<ApprovalRuleRow>(
    `SELECT action_code, approver_kind, approver_user_id::text, approver_role, broken
       FROM ork_approval_rules WHERE action_code = $1`,
    [actionCode],
  );
  return r.rows[0] ?? null;
}

export async function loadSecondRule(db: Db): Promise<SecondRuleRow> {
  const r = await db.query<SecondRuleRow>(
    `SELECT approver_kind, approver_user_id::text, approver_role, on_threshold, on_top_or_key, on_repeat
       FROM ork_approval_second_rule WHERE id = 1`,
  );
  return r.rows[0] ?? {
    approver_kind: "role",
    approver_user_id: null,
    approver_role: "rop",
    on_threshold: true,
    on_top_or_key: true,
    on_repeat: true,
  };
}

export type ResolveInput = {
  actionCode: string;
  stage: string;
  clientGuid: string | null;
  amount: number | null;
  thresholdRub: number;
  clientIsTop: boolean;
  clientIsKey: boolean;
  repeatReasons: string[];
};

export async function resolveApprovers(db: Db, input: ResolveInput): Promise<ResolvedApprover[]> {
  let rule = await loadApprovalRule(db, input.actionCode);
  if (!rule) {
    await ensureActionRegistered(db, input.actionCode, input.stage, input.stage);
    rule = await loadApprovalRule(db, "P4");
  }
  if (!rule) throw new OrkError(503, "RULES_MISSING", "Правила согласования не настроены.");

  let primaryIds: string[] = [];
  if (rule.approver_kind === "none") {
    const fallback = await loadApprovalRule(db, "P4");
    if (!fallback) throw new OrkError(503, "RULES_MISSING", "Не настроено правило для «Решение» (P4).");
    rule = fallback;
  }
  if (rule.approver_kind === "user" && rule.approver_user_id) {
    primaryIds = await pickFromRole(db, "manager", input.clientGuid, rule.approver_user_id);
  } else if (rule.approver_kind === "role" && rule.approver_role) {
    primaryIds = await pickFromRole(db, rule.approver_role, input.clientGuid, null);
  } else if (rule.broken) {
    primaryIds = await activeDirectors(db);
  }

  if (!primaryIds.length) primaryIds = await activeDirectors(db);

  const secondRule = await loadSecondRule(db);
  const secondReasons: string[] = [];
  const flags = await db.query<{ on_threshold: boolean; on_top_or_key: boolean; on_repeat: boolean }>(
    `SELECT on_threshold, on_top_or_key, on_repeat FROM ork_approval_second_flags WHERE action_code = $1`,
    [input.actionCode],
  );
  const f = flags.rows[0];
  const allowSecond = f && (f.on_threshold || f.on_top_or_key || f.on_repeat);
  if (allowSecond && secondRule.on_threshold && input.amount !== null && input.amount >= input.thresholdRub) {
    secondReasons.push("threshold");
  }
  if (allowSecond && secondRule.on_top_or_key && (input.clientIsTop || input.clientIsKey)) secondReasons.push("top_key");
  if (allowSecond && secondRule.on_repeat && input.repeatReasons.length) secondReasons.push("repeat");

  const out: ResolvedApprover[] = [];
  const primarySet = new Set(primaryIds);
  for (const userId of primaryIds) {
    const p = await db.query<{ ork_role: string | null; role: string }>(
      `SELECT p.ork_role, u.role FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id WHERE u.id = $1::uuid`,
      [userId],
    );
    out.push({
      userId,
      lkRole: p.rows[0]?.role ?? "manager",
      orkRole: p.rows[0]?.ork_role ?? null,
      slot: 1,
      reason: "rule",
    });
  }

  if (secondReasons.length) {
    const role = secondRule.approver_kind === "user" ? "manager" : (secondRule.approver_role ?? "rop");
    const secondIds = await pickFromRole(
      db,
      role,
      input.clientGuid,
      secondRule.approver_kind === "user" ? secondRule.approver_user_id : null,
    );
    const uniqueSecond = secondIds.filter((id) => !primarySet.has(id));
    if (!uniqueSecond.length && secondIds.length) {
      // same person — one request
      return out;
    }
    for (const userId of uniqueSecond.length ? uniqueSecond : secondIds.slice(0, 1)) {
      if (out.some((a) => a.userId === userId)) continue;
      const p = await db.query<{ ork_role: string | null; role: string }>(
        `SELECT p.ork_role, u.role FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id WHERE u.id = $1::uuid`,
        [userId],
      );
      out.push({
        userId,
        lkRole: p.rows[0]?.role ?? "rop",
        orkRole: p.rows[0]?.ork_role ?? null,
        slot: 2,
        reason: secondReasons[0] ?? "second",
      });
    }
  }

  return out;
}

/** Уникальные пользователи для списка «Кто согласует» (все кандидаты правила). */
export function uniqueApproversForPicker(resolved: ResolvedApprover[]): ResolvedApprover[] {
  const seen = new Set<string>();
  const out: ResolvedApprover[] = [];
  for (const r of resolved) {
    if (seen.has(r.userId)) continue;
    seen.add(r.userId);
    out.push(r);
  }
  return out;
}

/**
 * Вставка согласующих для запроса из ЛК: без выбора — как у агентов (все кандидаты);
 * с выбором — в слоте 1 только выбранный, остальные слоты по правилу, без повтора user_id.
 */
export function pickHumanApprovalInserts(
  resolved: ResolvedApprover[],
  slot1UserId?: string | null,
): ResolvedApprover[] {
  if (!slot1UserId) return resolved;
  const used = new Set<string>();
  const out: ResolvedApprover[] = [];
  const chosen =
    resolved.find((r) => r.slot === 1 && r.userId === slot1UserId) ??
    resolved.find((r) => r.userId === slot1UserId);
  if (chosen) {
    out.push({ ...chosen, slot: 1, userId: slot1UserId });
    used.add(slot1UserId);
  }
  for (const r of resolved) {
    if (r.slot === 1) continue;
    if (used.has(r.userId)) continue;
    out.push(r);
    used.add(r.userId);
  }
  return out;
}

/** Один согласующий на слот; для слота 1 можно указать выбранного пользователя. */
export function collapseApproversPerSlot(
  resolved: ResolvedApprover[],
  options?: { slot1UserId?: string | null },
): ResolvedApprover[] {
  const bySlot = new Map<number, ResolvedApprover[]>();
  for (const r of resolved) {
    const list = bySlot.get(r.slot) ?? [];
    list.push(r);
    bySlot.set(r.slot, list);
  }
  const used = new Set<string>();
  const out: ResolvedApprover[] = [];
  for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
    const candidates = bySlot.get(slot)!;
    let chosen: ResolvedApprover | undefined;
    if (slot === 1 && options?.slot1UserId) {
      chosen = candidates.find((c) => c.userId === options.slot1UserId);
    }
    if (!chosen) chosen = candidates.find((c) => !used.has(c.userId));
    if (!chosen) chosen = candidates[0];
    if (!chosen || used.has(chosen.userId)) continue;
    used.add(chosen.userId);
    out.push(chosen);
  }
  return out;
}

export function aggregateDualDecision(
  approvers: Array<{ slot: number; decision: "ok" | "no" | "edit" }>,
): "ok" | "no" | "edit" {
  const first = approvers.find((a) => a.slot === 1)?.decision;
  const second = approvers.find((a) => a.slot === 2)?.decision;
  if (!second) return first ?? "ok";
  if (first === second) return first;
  return second;
}