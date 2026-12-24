import type { Pool, PoolClient } from "pg";
import {
  actionCodeForClaim,
  mapStageToActionCode,
  resolveApprovers,
} from "./approval-resolve";
import { expertWantsClaim, listActiveProjectExperts } from "./expert-inform";
import { OrkError } from "./errors";
import { loadOrkSettings, secondApproverReasons } from "./service";
import { EFFECTIVE_USER_B24_SQL } from "../shared/b24-user-id";

type Db = Pool | PoolClient;

export type AddresseeSource = "stage_role" | "agent" | "reassigned";

export type ResolvedAddressee = { userId: string; source: AddresseeSource };

type ClaimBrief = {
  id: string;
  category: string | null;
  stage: string;
  client_is_top: boolean;
  client_is_key: boolean;
  amount_estimate: string | null;
  repeat_of: string[];
  lk_client_guid: string | null;
  responsible_user_id: string | null;
  agent_blocks: unknown;
};

async function activeUserByB24Id(db: Db, b24Id: number): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id::text FROM users u
      LEFT JOIN ork_profiles p ON p.user_id = u.id AND p.active
      WHERE u.status = 'active' AND ${EFFECTIVE_USER_B24_SQL} = $1::bigint
      LIMIT 1`,
    [b24Id],
  );
  return r.rows[0]?.id ?? null;
}

async function firstOrkHead(db: Db): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id::text FROM ork_profiles p
      JOIN users u ON u.id = p.user_id
     WHERE p.active AND u.status = 'active'
       AND ('ork_head' = ANY (p.ork_roles) OR p.ork_role = 'ork_head')
     ORDER BY u.full_name LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

async function firstAdmin(db: Db): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT id::text FROM users WHERE status = 'active' AND role = 'admin' ORDER BY created_at LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

async function pickExpertForClaim(db: Db, claim: ClaimBrief): Promise<string | null> {
  const experts = (await listActiveProjectExperts(db)).filter((e) =>
    expertWantsClaim(e, {
      category: claim.category,
      stage: claim.stage,
      agent_blocks: claim.agent_blocks,
    }),
  );
  if (!experts.length) return null;
  const prior = await db.query<{ expert_user_id: string }>(
    `SELECT expert_user_id::text FROM ork_claim_expert_requests
      WHERE claim_id = $1::uuid ORDER BY requested_at DESC LIMIT 10`,
    [claim.id],
  );
  const priorSet = new Set(prior.rows.map((r) => r.expert_user_id));
  const fromPrior = experts.find((e) => priorSet.has(e.user_id));
  if (fromPrior) return fromPrior.user_id;
  const names = await db.query<{ id: string; full_name: string }>(
    `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
    [experts.map((e) => e.user_id)],
  );
  const sorted = [...names.rows].sort((a, b) => a.full_name.localeCompare(b.full_name, "ru"));
  return sorted[0]?.id ?? experts[0]!.user_id;
}

async function pickFactoryCoordinator(db: Db): Promise<string | null> {
  const r = await db.query<{ user_id: string }>(
    `SELECT p.user_id::text FROM ork_profiles p
      JOIN users u ON u.id = p.user_id
     WHERE p.active AND u.status = 'active' AND p.factory_coordinator
     ORDER BY u.full_name LIMIT 1`,
  );
  return r.rows[0]?.user_id ?? null;
}

export async function resolveClaimLkFeedRecipient(db: Db, claimId: string): Promise<string | null> {
  const r = await db.query<ClaimBrief>(
    `SELECT c.id::text AS id, c.category, c.stage, c.client_is_top, c.client_is_key, c.amount_estimate::text,
            COALESCE(c.repeat_of, '{}') AS repeat_of, c.lk_client_guid::text, c.responsible_user_id::text, c.agent_blocks
       FROM ork_claims c WHERE c.id = $1::uuid`,
    [claimId],
  );
  const claim = r.rows[0];
  if (!claim?.stage) return null;
  if (claim.responsible_user_id) {
    const ok = await db.query("SELECT 1 FROM users WHERE id=$1::uuid AND status='active'", [claim.responsible_user_id]);
    if (ok.rowCount) return claim.responsible_user_id;
  }
  return fallbackChain(db, claim);
}

async function fallbackChain(db: Db, claim: ClaimBrief): Promise<string | null> {
  if (claim.responsible_user_id) {
    const ok = await db.query("SELECT 1 FROM users WHERE id=$1::uuid AND status='active'", [claim.responsible_user_id]);
    if (ok.rowCount) return claim.responsible_user_id;
  }
  const head = await firstOrkHead(db);
  if (head) return head;
  return firstAdmin(db);
}

export async function resolveAgentQuestionAddressee(
  db: Db,
  claim: ClaimBrief,
  input: { amount: number | null; addresseeB24Id: number | null; agentPickedB24: boolean },
): Promise<ResolvedAddressee> {
  // На приёме вопросы агента всегда идут руководителю ОРК, кого бы агент ни указал.
  if (claim.stage === "P1") {
    const head = await firstOrkHead(db);
    if (head) return { userId: head, source: "stage_role" };
  }
  if (input.addresseeB24Id) {
    const uid = await activeUserByB24Id(db, input.addresseeB24Id);
    if (!uid) throw new OrkError(422, "ADDRESSEE_NOT_FOUND", "Адресат не найден.");
    return { userId: uid, source: "agent" };
  }
  if (input.amount !== null) {
    const settings = await loadOrkSettings(db);
    const amount = input.amount;
    const repeatHints = await secondApproverReasons(
      db,
      {
        id: claim.id,
        client_is_top: claim.client_is_top,
        client_is_key: claim.client_is_key,
        repeat_of: claim.repeat_of,
      } as never,
      claim.stage,
      amount,
      settings,
    );
    const actionCode = actionCodeForClaim({
      category: claim.category,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      stage: claim.stage,
    });
    const resolved = await resolveApprovers(db, {
      claimId: claim.id,
      category: claim.category,
      actionCode,
      stage: claim.stage,
      clientGuid: claim.lk_client_guid,
      amount,
      thresholdRub: settings.thresholdRub,
      clientIsTop: claim.client_is_top,
      clientIsKey: claim.client_is_key,
      repeatReasons: repeatHints,
    });
    const first = resolved.find((r) => r.slot === 1) ?? resolved[0];
    if (first?.userId) return { userId: first.userId, source: "stage_role" };
  }
  const stage = claim.stage;
  if (stage === "P3" || stage.startsWith("M")) {
    const expert = await pickExpertForClaim(db, claim);
    if (expert) return { userId: expert, source: "stage_role" };
  }
  if (stage.startsWith("F")) {
    const fc = await pickFactoryCoordinator(db);
    if (fc) return { userId: fc, source: "stage_role" };
  }
  const resp = claim.responsible_user_id;
  if (resp) {
    const ok = await db.query("SELECT 1 FROM users WHERE id=$1::uuid AND status='active'", [resp]);
    if (ok.rowCount) return { userId: resp, source: "stage_role" };
  }
  const fb = await fallbackChain(db, claim);
  if (fb) return { userId: fb, source: "stage_role" };
  throw new OrkError(422, "ADDRESSEE_NOT_FOUND", "Не удалось определить адресата.");
}

/** Подсказка для UI: кто получил бы вопрос агента по текущему правилу (без изменения правила). */
export async function previewAgentQuestionAddresseeName(db: Db, claim: ClaimBrief): Promise<string | null> {
  try {
    const raw = claim.amount_estimate;
    const amount =
      raw !== null && raw !== undefined && String(raw).trim() !== "" && Number.isFinite(Number(raw))
        ? Number(raw)
        : null;
    const resolved = await resolveAgentQuestionAddressee(db, claim, {
      amount,
      addresseeB24Id: null,
      agentPickedB24: false,
    });
    const u = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [resolved.userId]);
    return u.rows[0]?.full_name ?? null;
  } catch {
    return null;
  }
}

/** @internal for tests */
export function _mapStageAction(stage: string, category: string | null): string {
  let actionCode = mapStageToActionCode(stage, false, false);
  if (category === "SRV") actionCode = stage === "P4" ? "SRV_P4" : "SRV_DECISION";
  return actionCode;
}