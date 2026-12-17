import type { Pool, PoolClient } from "pg";
import type { OrkActor } from "./access";
import { canViewClaim } from "./claim-access";
import { canManageDeletedClaims } from "./claim-lifecycle";
import { formatOrkStageAgentLine } from "./stage-catalog";
import { loadOrkAgentTitleCatalog } from "./agents-catalog";

type Db = Pool | PoolClient;

export type SimilarClaimCase = {
  id: string;
  claim_no: string;
  client_name: string;
  stage_name: string | null;
  amount_estimate: number | null;
  relation: "same_client" | "repeat";
  is_deleted: boolean;
};

export async function loadSimilarClaimCases(
  db: Db,
  actor: OrkActor,
  input: {
    claimId: string;
    lkClientGuid: string | null;
    repeatOf: string[];
    limit?: number;
  },
): Promise<SimilarClaimCase[]> {
  const catalog = await loadOrkAgentTitleCatalog(db);
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 20);
  const candidates: Array<{ id: string; relation: SimilarClaimCase["relation"] }> = [];
  const seen = new Set<string>([input.claimId]);

  if (input.lkClientGuid) {
    const r = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claims
        WHERE lk_client_guid = $1::uuid AND id <> $2::uuid
          AND archived_at IS NULL AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT $3`,
      [input.lkClientGuid, input.claimId, limit],
    );
    for (const row of r.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      candidates.push({ id: row.id, relation: "same_client" });
    }
  }

  const repeatB24 = (input.repeatOf ?? [])
    .map((id) => Number(String(id).trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (repeatB24.length) {
    const deletedSql = canManageDeletedClaims(actor) ? "" : " AND deleted_at IS NULL";
    const r = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claims WHERE b24_task_id = ANY($1::bigint[])${deletedSql}`,
      [repeatB24],
    );
    for (const row of r.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      candidates.push({ id: row.id, relation: "repeat" });
    }
  }

  const out: SimilarClaimCase[] = [];
  for (const c of candidates) {
    const row = await db.query<{
      id: string;
      claim_no: string;
      client_name: string;
      stage: string | null;
      amount_estimate: string | null;
      lk_client_guid: string | null;
      manager_b24_id: string | null;
      category: string | null;
      claim_type: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT id::text, claim_no, client_name, stage, amount_estimate::text, lk_client_guid::text, manager_b24_id::text, category, claim_type, deleted_at
         FROM ork_claims WHERE id = $1::uuid`,
      [c.id],
    );
    const claim = row.rows[0];
    if (!claim) continue;
    if (claim.deleted_at && !canManageDeletedClaims(actor)) continue;
    if (!(await canViewClaim(db, actor, claim))) continue;
    const amt = claim.amount_estimate ? Number(claim.amount_estimate) : null;
    out.push({
      id: claim.id,
      claim_no: claim.claim_no,
      client_name: claim.client_name,
      stage_name: claim.stage
        ? formatOrkStageAgentLine({ stage: claim.stage, category: claim.category, catalog }).stage_name
        : null,
      amount_estimate: amt !== null && Number.isFinite(amt) && amt > 0 ? amt : null,
      relation: c.relation,
      is_deleted: claim.deleted_at != null,
    });
    if (out.length >= limit) break;
  }
  return out;
}