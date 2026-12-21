import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { OrkValidationError } from "./validate";
import type { OrkActor } from "./access";
import { canEditOrkClaimSettings } from "./access";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { shortPersonName, draftKindLabel } from "./format";
import { withTx } from "./service";
import { listAgentQuestionAssignees } from "./agent-questions-lk";

type Db = Pool | PoolClient;

export type DraftHandoffRow = {
  draft_kind: string;
  assignee_user_id: string;
  assignee_name: string;
  handed_off_by: string;
  handed_off_at: Date;
};

export async function loadDraftHandoffs(db: Db, claimId: string): Promise<DraftHandoffRow[]> {
  const r = await db.query<DraftHandoffRow>(
    `SELECT h.draft_kind, h.assignee_user_id::text, u.full_name AS assignee_name,
            h.handed_off_by::text, h.handed_off_at
       FROM ork_claim_draft_handoff h
       JOIN users u ON u.id = h.assignee_user_id
      WHERE h.claim_id = $1::uuid`,
    [claimId],
  );
  return r.rows;
}

async function isAssigneeEligible(db: Db, userId: string): Promise<boolean> {
  const list = await listAgentQuestionAssignees(db);
  return list.some((x) => x.user_id === userId);
}

export async function canActOnDraftHandoff(
  db: Db,
  claimId: string,
  kind: string,
  actor: OrkActor,
): Promise<{ canDecide: boolean; handoff: DraftHandoffRow | null }> {
  const r = await db.query<DraftHandoffRow>(
    `SELECT h.draft_kind, h.assignee_user_id::text, u.full_name AS assignee_name,
            h.handed_off_by::text, h.handed_off_at
       FROM ork_claim_draft_handoff h
       JOIN users u ON u.id = h.assignee_user_id
      WHERE h.claim_id = $1::uuid AND h.draft_kind = $2`,
    [claimId, kind],
  );
  const handoff = r.rows[0] ?? null;
  if (!handoff) {
    return { canDecide: canEditOrkClaimSettings(actor), handoff: null };
  }
  return {
    canDecide: actor.userId === handoff.assignee_user_id || canEditOrkClaimSettings(actor),
    handoff,
  };
}

export async function reassignDraftHandoff(
  pool: Pool,
  claimId: string,
  kind: string,
  actor: OrkActor,
  body: { user_id?: string; return_to_self?: boolean },
): Promise<{ message: string }> {
  return withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const pendingApr = await db.query(
      `SELECT 1 FROM ork_approvals WHERE claim_id = $1::uuid AND draft_kind = $2 AND status = 'pending' LIMIT 1`,
      [claimId, kind],
    );
    if ((pendingApr.rowCount ?? 0) > 0) {
      throw new OrkError(409, "USE_APPROVAL", "Черновик связан с согласованием — передайте через согласование.");
    }
    const existing = await loadDraftHandoffs(db, claimId);
    const cur = existing.find((h) => h.draft_kind === kind) ?? null;

    if (body.return_to_self) {
      if (!cur || cur.handed_off_by !== actor.userId) {
        if (!(actor.lkRole === "admin" || canEditOrkClaimSettings(actor))) {
          throw new OrkError(403, "FORBIDDEN", "Вернуть может только передавший.");
        }
      }
      if (!cur) throw new OrkValidationError("Черновик не передавали.");
      await db.query(`DELETE FROM ork_claim_draft_handoff WHERE claim_id = $1::uuid AND draft_kind = $2`, [claimId, kind]);
      const name = cur.assignee_name;
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
         VALUES ($1::uuid, 'draft_handoff_returned', $2, $3::uuid, $4, $5::jsonb)`,
        [
          claimId,
          `Согласование возвращено: ${shortPersonName(name)}`,
          actor.userId,
          actor.fullName,
          JSON.stringify({ draft_kind: kind }),
        ],
      );
      return { message: "Черновик возвращён вам." };
    }

    const targetUserId = String(body.user_id || "").trim();
    if (!targetUserId) throw new OrkValidationError("Выберите сотрудника.");
    if (targetUserId === actor.userId && cur && cur.assignee_user_id === actor.userId) {
      throw new OrkValidationError("Выберите другого сотрудника.");
    }
    if (cur && targetUserId === cur.assignee_user_id) {
      throw new OrkValidationError("Выберите другого сотрудника.");
    }
    if (!(await isAssigneeEligible(db, targetUserId))) {
      throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник недоступен для этой рекламации.");
    }
    const toName = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid AND status = 'active'`, [
      targetUserId,
    ]);
    if (!toName.rowCount) throw new OrkError(422, "VALIDATION_ERROR", "Сотрудник недоступен.");

    await db.query(
      `INSERT INTO ork_claim_draft_handoff (claim_id, draft_kind, assignee_user_id, handed_off_by, handed_off_at)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, NOW())
       ON CONFLICT (claim_id, draft_kind) DO UPDATE SET
         assignee_user_id = EXCLUDED.assignee_user_id,
         handed_off_by = EXCLUDED.handed_off_by,
         handed_off_at = NOW()`,
      [claimId, kind, targetUserId, actor.userId],
    );
    const label = draftKindLabel(kind);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'draft_handed_off', $2, $3::uuid, $4, $5::jsonb)`,
      [
        claimId,
        `Согласование передано: ${shortPersonName(toName.rows[0]!.full_name)} (${label})`,
        actor.userId,
        actor.fullName,
        JSON.stringify({ draft_kind: kind, to_user_id: targetUserId }),
      ],
    );
    return { message: `Черновик «${label}» передан ${shortPersonName(toName.rows[0]!.full_name)}.` };
  });
}