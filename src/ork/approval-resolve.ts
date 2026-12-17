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

export async function activeDirectors(db: Db): Promise<string[]> {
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

export const ORK_APPROVAL_CATEGORIES = ["VH", "MK", "NP", "HW", "SRV"] as const;
export type OrkApprovalCategory = (typeof ORK_APPROVAL_CATEGORIES)[number];

export type StoredApproverSpec = {
  approver_kind: "none" | "user" | "role";
  approver_user_id: string | null;
  approver_role: string | null;
  broken: boolean;
};

export type ApproverRuleLayer = "claim" | "category" | "general";

export function actionCodeForClaim(input: {
  category: string | null;
  clientIsTop: boolean;
  clientIsKey: boolean;
  stage: string;
}): string {
  let actionCode = mapStageToActionCode(input.stage, input.clientIsTop, input.clientIsKey);
  if (input.category === "SRV") {
    actionCode = input.stage === "P4" ? "SRV_P4" : "SRV_DECISION";
  }
  return actionCode;
}

export async function evaluateStoredRuleBroken(
  db: Db,
  spec: StoredApproverSpec,
  clientGuid: string | null,
): Promise<boolean> {
  if (spec.approver_kind === "none") return false;
  if (spec.broken) return true;
  if (spec.approver_kind === "user") {
    if (!spec.approver_user_id) return true;
    const u = await userById(db, spec.approver_user_id);
    return !u || u.status !== "active";
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    const ids = await pickFromRole(db, spec.approver_role, clientGuid, null);
    return !ids.length;
  }
  return true;
}

export async function loadCategoryApprovalRule(
  db: Db,
  actionCode: string,
  category: string,
): Promise<StoredApproverSpec | null> {
  const r = await db.query<StoredApproverSpec>(
    `SELECT approver_kind, approver_user_id::text, approver_role, broken
       FROM ork_approval_category_rules WHERE action_code = $1 AND category = $2`,
    [actionCode, category],
  );
  return r.rows[0] ?? null;
}

export async function loadClaimRouteSlot(
  db: Db,
  claimId: string,
  actionCode: string,
  slot: 1 | 2,
): Promise<StoredApproverSpec | null> {
  const r = await db.query<StoredApproverSpec>(
    `SELECT approver_kind, approver_user_id::text, approver_role, FALSE AS broken
       FROM ork_claim_approval_route WHERE claim_id = $1::uuid AND action_code = $2 AND slot = $3`,
    [claimId, actionCode, slot],
  );
  return r.rows[0] ?? null;
}

export function approverReasonForDb(reason: string): string {
  const allowed = new Set([
    "requested", "threshold", "top_key", "repeat", "stage", "rule", "second", "fallback", "escalation", "superseded",
    "category", "claim",
  ]);
  return allowed.has(reason) ? reason : "rule";
}

export async function resolvePrimaryRule(
  db: Db,
  input: { claimId: string | null; category: string | null; actionCode: string; stage: string; clientGuid: string | null },
): Promise<{ spec: StoredApproverSpec; layer: ApproverRuleLayer } | null> {
  const tryLayers: Array<{ layer: ApproverRuleLayer; load: () => Promise<StoredApproverSpec | null> }> = [
    {
      layer: "claim",
      load: async () => (input.claimId ? loadClaimRouteSlot(db, input.claimId, input.actionCode, 1) : null),
    },
    {
      layer: "category",
      load: async () => (input.category ? loadCategoryApprovalRule(db, input.actionCode, input.category) : null),
    },
    {
      layer: "general",
      load: async () => {
        let rule = await loadApprovalRule(db, input.actionCode);
        if (!rule) {
          const stage = input.stage?.trim() || input.actionCode;
          await ensureActionRegistered(db, input.actionCode, stage, stage);
          rule = await loadApprovalRule(db, "P4");
        }
        return rule
          ? {
              approver_kind: rule.approver_kind as StoredApproverSpec["approver_kind"],
              approver_user_id: rule.approver_user_id,
              approver_role: rule.approver_role,
              broken: rule.broken,
            }
          : null;
      },
    },
  ];
  for (const entry of tryLayers) {
    const raw = await entry.load();
    if (!raw) continue;
    if (raw.approver_kind === "none" && entry.layer !== "general") {
      return { spec: raw, layer: entry.layer };
    }
    const broken = await evaluateStoredRuleBroken(db, raw, input.clientGuid);
    if (broken && entry.layer !== "general") continue;
    const spec = broken && entry.layer === "general" ? { ...raw, broken: true } : raw;
    if (spec.approver_kind === "none" && entry.layer === "general") {
      const fallback = await loadApprovalRule(db, "P4");
      if (!fallback) return null;
      return {
        spec: {
          approver_kind: fallback.approver_kind as StoredApproverSpec["approver_kind"],
          approver_user_id: fallback.approver_user_id,
          approver_role: fallback.approver_role,
          broken: fallback.broken,
        },
        layer: "general",
      };
    }
    return { spec, layer: entry.layer };
  }
  return null;
}

async function userIdsFromSpec(db: Db, spec: StoredApproverSpec, clientGuid: string | null): Promise<string[]> {
  if (spec.approver_kind === "none") return [];
  if (spec.approver_kind === "user" && spec.approver_user_id) {
    return pickFromRole(db, "manager", clientGuid, spec.approver_user_id);
  }
  if (spec.approver_kind === "role" && spec.approver_role) {
    return pickFromRole(db, spec.approver_role, clientGuid, null);
  }
  if (spec.broken) return activeDirectors(db);
  return activeDirectors(db);
}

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
  claimId?: string | null;
  category?: string | null;
  actionCode: string;
  stage: string;
  clientGuid: string | null;
  amount: number | null;
  thresholdRub: number;
  clientIsTop: boolean;
  clientIsKey: boolean;
  repeatReasons: string[];
};

export async function ensureEscalationApprovers(db: Db, approvalId: string, slot: 1 | 2): Promise<string[]> {
  const directors = await activeDirectors(db);
  const added: string[] = [];
  for (const uid of directors) {
    const open = await db.query(
      `SELECT 1 FROM ork_approval_approvers
        WHERE approval_id=$1 AND user_id=$2::uuid AND decision IS NULL AND NOT closed_without_decision`,
      [approvalId, uid],
    );
    if (open.rowCount) continue;
    const prof = await db.query<{ ork_role: string | null }>(
      `SELECT p.ork_role FROM users u LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active WHERE u.id=$1::uuid`,
      [uid],
    );
    const ins = await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason, approver_slot)
       VALUES ($1, $2::uuid, $3, 'escalation', $4)
       ON CONFLICT (approval_id, user_id) DO UPDATE SET
         approver_slot=EXCLUDED.approver_slot, reason=EXCLUDED.reason,
         closed_without_decision=FALSE, closed_note=NULL
       WHERE ork_approval_approvers.decision IS NULL
         AND (NOT ork_approval_approvers.closed_without_decision
              OR ork_approval_approvers.closed_note LIKE 'Переназначено%'
              OR ork_approval_approvers.closed_note = 'Маршрут изменён')`,
      [approvalId, uid, prof.rows[0]?.ork_role ?? null, slot],
    );
    if ((ins.rowCount ?? 0) > 0) added.push(uid);
  }
  return added;
}

export type ResolvedApproversResult = {
  approvers: ResolvedApprover[];
  /** Второй слот задан правилом/путём до отсечения кандидатов, уже попавших в первый. */
  secondHadCandidates: boolean;
};

export async function resolveApprovers(db: Db, input: ResolveInput): Promise<ResolvedApprover[]> {
  return (await resolveApproversWithMeta(db, input)).approvers;
}

export async function resolveApproversWithMeta(db: Db, input: ResolveInput): Promise<ResolvedApproversResult> {
  const claimId = input.claimId ?? null;
  const category = input.category ?? null;
  const primaryRule = await resolvePrimaryRule(db, {
    claimId,
    category,
    actionCode: input.actionCode,
    stage: input.stage,
    clientGuid: input.clientGuid,
  });
  if (!primaryRule) throw new OrkError(503, "RULES_MISSING", "Правила согласования не настроены.");

  const out: ResolvedApprover[] = [];
  const primarySet = new Set<string>();
  const primaryIsExplicitNone =
    primaryRule.spec.approver_kind === "none"
    && (primaryRule.layer === "claim" || primaryRule.layer === "category");

  if (!primaryIsExplicitNone && primaryRule.spec.approver_kind !== "none") {
    const broken = await evaluateStoredRuleBroken(db, primaryRule.spec, input.clientGuid);
    const allowGeneralEscalation = primaryRule.layer === "general";
    if (!broken || allowGeneralEscalation) {
      let primaryIds = await userIdsFromSpec(db, primaryRule.spec, input.clientGuid);
      if (!primaryIds.length) primaryIds = await activeDirectors(db);
      const primaryReason = approverReasonForDb(primaryRule.layer === "general" ? "rule" : primaryRule.layer);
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
          reason: primaryReason,
        });
        primarySet.add(userId);
      }
    }
  }

  const claimSecond = claimId ? await loadClaimRouteSlot(db, claimId, input.actionCode, 2) : null;
  let useDefaultSecond = true;
  if (claimSecond) {
    if (claimSecond.approver_kind === "none") useDefaultSecond = false;
    else {
      const broken = await evaluateStoredRuleBroken(db, claimSecond, input.clientGuid);
      if (!broken) useDefaultSecond = false;
    }
  }
  let secondIds: string[] = [];
  let secondReason = "";
  if (claimSecond && !useDefaultSecond) {
    if (claimSecond.approver_kind !== "none") {
      secondIds = await userIdsFromSpec(db, claimSecond, input.clientGuid);
      secondReason = approverReasonForDb("claim");
    }
  } else if (useDefaultSecond) {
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
    if (secondReasons.length) {
      const role = secondRule.approver_kind === "user" ? "manager" : (secondRule.approver_role ?? "rop");
      secondIds = await pickFromRole(
        db,
        role,
        input.clientGuid,
        secondRule.approver_kind === "user" ? secondRule.approver_user_id : null,
      );
      secondReason = approverReasonForDb(secondReasons[0] ?? "second");
    }
  }

  const secondHadCandidates = secondIds.length > 0;
  if (secondIds.length) {
    const uniqueSecond = secondIds.filter((id) => !primarySet.has(id));
    if (!uniqueSecond.length && secondIds.length) {
      return { approvers: out, secondHadCandidates: true };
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
        reason: secondReason,
      });
    }
  }

  return { approvers: out, secondHadCandidates };
}

/** Все кандидаты каждого слота; на втором — без повтора user_id с первого. */
export function approversTargetsBySlot(resolved: ResolvedApprover[]): Map<1 | 2, ResolvedApprover[]> {
  const bySlot = new Map<1 | 2, ResolvedApprover[]>([
    [1, []],
    [2, []],
  ]);
  for (const r of resolved) {
    const list = bySlot.get(r.slot)!;
    if (!list.some((x) => x.userId === r.userId)) list.push(r);
  }
  const primaryIds = new Set(bySlot.get(1)!.map((t) => t.userId));
  bySlot.set(2, bySlot.get(2)!.filter((t) => !primaryIds.has(t.userId)));
  return bySlot;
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