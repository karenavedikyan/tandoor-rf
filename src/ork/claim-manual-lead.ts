import type { Pool, PoolClient } from "pg";
import { canCreateOrkClaim, type OrkActor } from "./access";
import { userCanAccessClientGuid } from "./client-zone";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { applyAgentMetaToFields, type ClaimAgentMetaPatch } from "./claim-agent-fields";
import { OrkError } from "./errors";
import { ORK_CATEGORIES, ORK_TYPES, toMskIso } from "./format";
import { orkStageTitle } from "./stage-catalog";
import { OrkValidationError, parseText } from "./validate";
import { withTx, loadOrkSettings } from "./service";
import { patchClaimStageByHuman } from "./claim-human-actions";
import { assertClaimHumanMutationAllowed, assertClaimWritableByAgent } from "./claim-lifecycle";
import { v3JsonManagerField } from "../clients/v3/json-paths";

type Db = Pool | PoolClient;

export function isManualLeadClaim(manualBy: string | null | undefined): boolean {
  return Boolean(manualBy);
}

export async function assertAgentMayWriteClaim(db: Db, claimId: string): Promise<void> {
  const row = await assertClaimWritableByAgent(db, claimId);
  if (row.manual_by) {
    throw new OrkError(409, "manual_lead", "Рекламация ведётся вручную в ЛК; запись агента недоступна.");
  }
}

export async function assertAgentMayWriteByTaskId(db: Db, b24TaskId: number): Promise<void> {
  const r = await db.query<{ id: string; manual_by: string | null }>(
    `SELECT id::text, manual_by::text FROM ork_claims WHERE b24_task_id = $1`,
    [b24TaskId],
  );
  if (!r.rows[0]) return;
  await assertAgentMayWriteClaim(db, r.rows[0].id);
}

export type CreateManualClaimInput = {
  lkClientGuid: string;
  category: string;
  claimType: string;
  amountEstimate: number | null;
  dueAt: string;
  leadMode: "agents" | "manual";
  description: string;
};

async function loadClientForNewClaim(
  db: Db,
  actor: OrkActor,
  lkClientGuid: string,
): Promise<{
  guid: string;
  client_name: string;
  client_inn: string;
  client_phone: string;
  client_is_top: boolean;
  client_is_key: boolean;
  manager_name: string;
  manager_b24_id: number | null;
}> {
  if (!canCreateOrkClaim(actor)) {
    const allowed = await userCanAccessClientGuid(db, actor.userId, actor.lkRole as never, lkClientGuid);
    if (!allowed) throw new OrkError(403, "FORBIDDEN", "Нет доступа к выбранному клиенту.");
  }
  const r = await db.query<{
    guid_client: string;
    name_client: string;
    inn: string | null;
    phone: string | null;
    manager_name: string | null;
    manager_b24_id: string | null;
  }>(
    `SELECT le.guid_client::text, NULLIF(TRIM(le.name_client), '') AS name_client,
            NULLIF(TRIM(le.inn), '') AS inn,
            NULLIF(TRIM(le.telephone->>0), '') AS phone,
            NULLIF(TRIM(${v3JsonManagerField("le", "nameManager")}), '') AS manager_name,
            NULL::text AS manager_b24_id
       FROM onec_v3_legal_entities le
      WHERE le.guid_client = $1::uuid`,
    [lkClientGuid],
  );
  const row = r.rows[0];
  if (!row || !row.name_client) throw new OrkValidationError("Клиент не найден.");
  const mgrB24 = row.manager_b24_id && /^\d+$/.test(row.manager_b24_id) ? Number(row.manager_b24_id) : null;
  return {
    guid: row.guid_client,
    client_name: row.name_client,
    client_inn: row.inn ?? "",
    client_phone: row.phone ?? "",
    client_is_top: false,
    client_is_key: false,
    manager_name: row.manager_name ?? "",
    manager_b24_id: mgrB24,
  };
}

function parseCreateInput(body: Record<string, unknown>): CreateManualClaimInput {
  const lkClientGuid = typeof body.lk_client_guid === "string" ? body.lk_client_guid.trim() : "";
  if (!/^[0-9a-f-]{36}$/i.test(lkClientGuid)) throw new OrkValidationError("lk_client_guid: выберите клиента.");
  const category = typeof body.category === "string" ? body.category.trim().toUpperCase() : "";
  if (!ORK_CATEGORIES[category]) throw new OrkValidationError("category: ВХ, МК, Фурнитура, НП.");
  const claimType = typeof body.claim_type === "string" ? body.claim_type.trim() : "";
  if (!claimType || !["defect", "mechanical", "shortage"].includes(claimType)) {
    throw new OrkValidationError("claim_type: брак, механика, недопоставка.");
  }
  const amountRaw = body.amount_estimate;
  const amountEstimate =
    amountRaw === undefined || amountRaw === null || amountRaw === ""
      ? null
      : Number(amountRaw);
  if (amountEstimate !== null && (!Number.isFinite(amountEstimate) || amountEstimate < 0)) {
    throw new OrkValidationError("amount_estimate: неотрицательное число.");
  }
  const dueAt = typeof body.due_at === "string" ? body.due_at.trim() : "";
  if (!dueAt || !/^\d{4}-\d{2}-\d{2}$/.test(dueAt)) {
    throw new OrkValidationError("due_at: дата срока (ГГГГ-ММ-ДД).");
  }
  const leadRaw = typeof body.lead_mode === "string" ? body.lead_mode.trim() : "";
  const leadMode = leadRaw === "manual" ? "manual" : leadRaw === "agents" ? "agents" : null;
  if (!leadMode) throw new OrkValidationError("lead_mode: agents | manual.");
  const description = parseText(body.description, "description", 4000, true);
  return { lkClientGuid, category, claimType, amountEstimate, dueAt, leadMode, description };
}

async function enqueueClaimCreated(
  db: Db,
  claim: { id: string; b24_task_id: string; claim_no: string; test_mode: boolean },
  author: { userId: string; name: string },
): Promise<number | null> {
  return enqueueAgentEvent(db, buildDeliveryId("claim", claim.id, "created"), "claim.created", {
    event: "claim.created",
    claim_b24_task_id: Number(claim.b24_task_id),
    claim_no: claim.claim_no,
    test_mode: claim.test_mode,
    source: "lk",
    author: { name: author.name, user_id: author.userId },
    created_at: toMskIso(new Date()),
  });
}

export async function createManualOrkClaim(
  pool: Pool,
  actor: OrkActor,
  body: Record<string, unknown>,
): Promise<{ claim_id: string; claim_no: string }> {
  const input = parseCreateInput(body);
  const client = await loadClientForNewClaim(pool, actor, input.lkClientGuid);
  const settings = await loadOrkSettings(pool);
  const testMode = settings.globalTestMode;
  const manualImmediately = input.leadMode === "manual";

  const result = await withTx(pool, async (db) => {
    const ids = await db.query<{ b24: string; no: string }>(
      `SELECT nextval('ork_lk_manual_b24_task_id_seq')::text AS b24, nextval('ork_lk_claim_no_seq')::text AS no`,
    );
    const b24TaskId = Number(ids.rows[0]!.b24);
    const claimNo = ids.rows[0]!.no.padStart(4, "0");
    const dueIso = `${input.dueAt}T18:00:00+03:00`;
    const fields = {
      defect_reason: input.description,
      source: "ЛК",
      business_line: null,
    };
    const sla = { decision_due: dueIso };
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (
         b24_task_id, claim_no, b24_url, appeal_created_at, client_name, client_inn, client_phone,
         client_is_top, client_is_key, manager_name, manager_b24_id, lk_client_guid, fields,
         category, claim_type, stage, sla, amount_estimate, test_mode, lk_source,
         manual_by, manual_at, agent_status_label, current_agent_code
       ) VALUES (
         $1, $2, NULL, NOW(), $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11::jsonb,
         $12, $13, 'P1', $14::jsonb, $15, $16, 'lk',
         CASE WHEN $17 THEN $18::uuid ELSE NULL END,
         CASE WHEN $17 THEN NOW() ELSE NULL END,
         CASE WHEN $17 THEN 'В работе' ELSE '' END,
         NULL
       )
       RETURNING id::text`,
      [
        b24TaskId,
        claimNo,
        client.client_name,
        client.client_inn,
        client.client_phone,
        client.client_is_top,
        client.client_is_key,
        client.manager_name,
        client.manager_b24_id,
        client.guid,
        JSON.stringify(fields),
        input.category,
        input.claimType,
        JSON.stringify(sla),
        input.amountEstimate,
        testMode,
        manualImmediately,
        actor.userId,
      ],
    );
    const claimId = ins.rows[0]!.id;
    let timeline = "Рекламация заведена вручную в ЛК.";
    if (!manualImmediately) timeline += " Передана агентам.";
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'claim_manual_created', $2, $3::uuid, $4, $5::jsonb)`,
      [
        claimId,
        timeline,
        actor.userId,
        actor.fullName,
        JSON.stringify({ lead_mode: input.leadMode, category: input.category, type: input.claimType }),
      ],
    );
    const claimRow = { id: claimId, b24_task_id: String(b24TaskId), claim_no: claimNo, test_mode: testMode };
    let outboxId: number | null = null;
    if (!manualImmediately) {
      outboxId = await enqueueClaimCreated(db, claimRow, { userId: actor.userId, name: actor.fullName });
    }
    return { claim_id: claimId, claim_no: claimNo, outboxId };
  });
  deliverSoon(pool, result.outboxId);
  return { claim_id: result.claim_id, claim_no: result.claim_no };
}

async function loadClaimLeadRow(db: Db, claimId: string, lock = false): Promise<{
  id: string;
  b24_task_id: string;
  claim_no: string;
  test_mode: boolean;
  manual_by: string | null;
  closed_at: Date | null;
  stage: string | null;
  current_agent_code: string | null;
  agent_status_label: string | null;
}> {
  const r = await db.query(
    `SELECT id::text, b24_task_id::text, claim_no, test_mode, manual_by::text, closed_at, stage,
            current_agent_code, agent_status_label
       FROM ork_claims WHERE id = $1::uuid ${lock ? "FOR UPDATE" : ""}`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
  return row as {
    id: string;
    b24_task_id: string;
    claim_no: string;
    test_mode: boolean;
    manual_by: string | null;
    closed_at: Date | null;
    stage: string | null;
    current_agent_code: string | null;
    agent_status_label: string | null;
  };
}

export async function takeClaimManualLead(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
): Promise<{ message: string; outbox_id: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const row = await loadClaimLeadRow(db, claimId, true);
    if (row.closed_at) throw new OrkValidationError("Рекламация закрыта.");
    if (row.manual_by) {
      if (row.manual_by === actorUserId) throw new OrkValidationError("Рекламация уже у вас в работе.");
      throw new OrkValidationError("Рекламация уже ведётся вручную.");
    }
    await db.query(
      `UPDATE ork_claims SET manual_by = $2::uuid, manual_at = NOW(),
              agent_status_label = COALESCE(NULLIF(agent_status_label, ''), 'В работе'),
              updated_at = NOW()
        WHERE id = $1::uuid`,
      [claimId, actorUserId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_manual_taken', $2, $3::uuid, $4)`,
      [claimId, `${actorName} взял рекламацию в ручное ведение.`, actorUserId, actorName],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "taken", actorUserId), "claim.taken", {
      event: "claim.taken",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      author: { name: actorName, user_id: actorUserId },
      updated_at: toMskIso(new Date()),
    });
    return { message: `№${row.claim_no}: ведёте вручную.`, outbox_id: outboxId };
  });
  deliverSoon(pool, result.outbox_id);
  return result;
}

export async function releaseClaimManualLead(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
): Promise<{ message: string; outbox_id: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const row = await loadClaimLeadRow(db, claimId, true);
    if (row.closed_at) throw new OrkValidationError("Рекламация закрыта.");
    if (!row.manual_by) throw new OrkValidationError("Рекламация не в ручном ведении.");
    if (row.manual_by !== actorUserId) {
      throw new OrkError(403, "FORBIDDEN", "Вернуть агенту может только тот, кто ведёт рекламацию.");
    }
    await db.query(
      `UPDATE ork_claims SET manual_by = NULL, manual_at = NULL, updated_at = NOW() WHERE id = $1::uuid`,
      [claimId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_manual_released', $2, $3::uuid, $4)`,
      [claimId, `${actorName} вернул рекламацию агентам.`, actorUserId, actorName],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "released", actorUserId), "claim.released", {
      event: "claim.released",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      author: { name: actorName, user_id: actorUserId },
      updated_at: toMskIso(new Date()),
    });
    return { message: `№${row.claim_no}: снова ведут агенты.`, outbox_id: outboxId };
  });
  deliverSoon(pool, result.outbox_id);
  return result;
}

export type ManualFieldPatch = {
  stage?: string;
  business_line?: string | null;
  status_label?: string | null;
  due_at?: string | null;
  responsible_user_id?: string | null;
  manager_summary?: string | null;
  publish_manager_summary?: boolean;
};

export async function patchClaimManualLeadFields(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  patch: ManualFieldPatch,
): Promise<{ message: string | null; outbox_id: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
  });
  const row = await loadClaimLeadRow(pool, claimId);
  if (!row.manual_by) throw new OrkError(409, "NOT_MANUAL", "Изменения доступны только в ручном ведении.");
  if (row.manual_by !== actorUserId) {
    throw new OrkError(403, "FORBIDDEN", "Редактировать может только ведущий рекламацию.");
  }
  if (row.closed_at) throw new OrkValidationError("Рекламация закрыта.");

  if (patch.stage) {
    const r = await patchClaimStageByHuman(pool, claimId, actor, patch.stage, null, []);
    return { message: r.message, outbox_id: r.outboxId };
  }

  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{ fields: Record<string, unknown>; sla: Record<string, unknown>; claim_no: string; b24_task_id: string; test_mode: boolean }>(
      `SELECT fields, sla, claim_no, b24_task_id::text, test_mode FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const c = claim.rows[0]!;
    const changes: Array<{ field: string; before: unknown; after: unknown }> = [];
    const set: string[] = [];
    const vals: unknown[] = [claimId];
    let n = 2;
    let nextFields = { ...(c.fields ?? {}) } as Record<string, unknown>;
    let fieldsDirty = false;

    if (patch.business_line !== undefined) {
      nextFields = applyAgentMetaToFields(nextFields, { business_line: patch.business_line } as ClaimAgentMetaPatch, {});
      fieldsDirty = true;
      changes.push({ field: "business_line", before: (c.fields as { business_line?: unknown })?.business_line ?? null, after: patch.business_line });
    }
    if (patch.status_label !== undefined) {
      set.push(`agent_status_label = $${n}`);
      vals.push(patch.status_label ?? "");
      n += 1;
      changes.push({ field: "agent_status_label", before: row.agent_status_label, after: patch.status_label });
    }
    if (patch.due_at !== undefined) {
      const sla = { ...(c.sla ?? {}) } as Record<string, unknown>;
      const before = sla.decision_due ?? null;
      if (patch.due_at) {
        const dueIso = /^\d{4}-\d{2}-\d{2}$/.test(patch.due_at) ? `${patch.due_at}T18:00:00+03:00` : patch.due_at;
        sla.decision_due = dueIso;
      } else {
        delete sla.decision_due;
      }
      set.push(`sla = $${n}::jsonb`);
      vals.push(JSON.stringify(sla));
      n += 1;
      changes.push({ field: "due_at", before, after: sla.decision_due ?? null });
    }
    if (patch.responsible_user_id !== undefined) {
      set.push(`responsible_user_id = $${n}::uuid`);
      vals.push(patch.responsible_user_id || null);
      n += 1;
      changes.push({ field: "responsible_user_id", before: null, after: patch.responsible_user_id });
    }
    if (patch.manager_summary !== undefined) {
      nextFields.manager_summary_draft = patch.manager_summary;
      fieldsDirty = true;
      changes.push({ field: "manager_summary", before: c.fields?.manager_summary_draft ?? null, after: patch.manager_summary });
    }
    if (patch.publish_manager_summary) {
      const text = String(nextFields.manager_summary_draft ?? patch.manager_summary ?? "").trim();
      nextFields.manager_summary_published = text;
      nextFields.manager_summary_published_at = new Date().toISOString();
      fieldsDirty = true;
    }
    if (fieldsDirty) {
      set.push(`fields = $${n}::jsonb`);
      vals.push(JSON.stringify(nextFields));
      n += 1;
    }

    if (!set.length) throw new OrkValidationError("Нет изменений.");
    await db.query(`UPDATE ork_claims SET ${set.join(", ")}, updated_at = NOW() WHERE id = $1::uuid`, vals);

    const timelineParts = changes.map((ch) => {
      if (ch.field === "business_line") return `Направление: ${ch.after || "—"}`;
      if (ch.field === "agent_status_label") return `Статус: ${ch.after || "—"}`;
      if (ch.field === "due_at") return `Срок: ${ch.after || "—"}`;
      if (ch.field === "responsible_user_id") return "Ответственный обновлён";
      if (ch.field === "manager_summary") return "Текст для менеджера обновлён";
      return null;
    }).filter(Boolean);
    if (timelineParts.length) {
      await db.query(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
         VALUES ($1::uuid, 'claim_stage_human', $2, $3::uuid, $4, $5::jsonb)`,
        [claimId, timelineParts.join(". "), actorUserId, actorName, JSON.stringify({ manual: true, changes })],
      );
    }

    const outboxId = changes.length
      ? await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "human", Date.now()), "claim.updated_by_human", {
          event: "claim.updated_by_human",
          claim_b24_task_id: Number(c.b24_task_id),
          claim_no: c.claim_no,
          test_mode: c.test_mode,
          author: { name: actorName, user_id: actorUserId },
          changes,
          comment: null,
          updated_at: toMskIso(new Date()),
        })
      : null;
    return { message: `№${c.claim_no}: сохранено.`, outbox_id: outboxId };
  });
  deliverSoon(pool, result.outbox_id);
  return result;
}

export async function markClaimCompensationReceived(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  amount: number | null,
  comment: string | null,
): Promise<{ message: string; outbox_id: number | null }> {
  const actorUserId = actor.userId;
  const actorName = actor.fullName;
  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const row = await loadClaimLeadRow(db, claimId, true);
    if (row.closed_at) throw new OrkValidationError("Рекламация закрыта.");
    const stage = row.stage ?? "";
    const fieldsRow = await db.query<{ fields: Record<string, unknown> }>(`SELECT fields FROM ork_claims WHERE id = $1::uuid`, [claimId]);
    const fields = (fieldsRow.rows[0]?.fields ?? {}) as Record<string, unknown>;
    if (fields.compensation_marked) throw new OrkValidationError("Возмещение уже отмечено.");
    if (stage !== "F4" && stage !== "F5") {
      throw new OrkValidationError("Отметить возмещение можно на этапе F4 или F5.");
    }
    const nextStage = "F5";
    await db.query(
      `UPDATE ork_claims SET stage = $2, waiting_client = NULL, agent_status_label = '', fields = jsonb_set(
            jsonb_set(fields, '{compensation_marked}', 'true'::jsonb, true),
            '{compensation_amount}', to_jsonb($3::float8), true
          ), updated_at = NOW()
        WHERE id = $1::uuid`,
      [claimId, nextStage, amount ?? 0],
    );
    const amountText = amount != null && amount > 0 ? `${amount} ₽` : amount != null ? `${amount} ₽` : "";
    let timeline = amountText ? `Возмещение от фабрики получено: ${amountText}` : "Возмещение от фабрики получено.";
    if (comment?.trim()) timeline += ` ${comment.trim()}`;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label, payload)
       VALUES ($1::uuid, 'claim_compensation', $2, $3::uuid, $4, $5::jsonb)`,
      [claimId, timeline, actorUserId, actorName, JSON.stringify({ amount, comment })],
    );
    const outboxId = await enqueueAgentEvent(db, buildDeliveryId("claim", claimId, "stage", nextStage), "claim.stage_changed", {
      event: "claim.stage_changed",
      claim_b24_task_id: Number(row.b24_task_id),
      claim_no: row.claim_no,
      test_mode: row.test_mode,
      stage: nextStage,
      stage_title: orkStageTitle(nextStage),
      previous_stage: stage,
      author: { name: actorName, user_id: actorUserId },
      comment: comment?.trim() || null,
      updated_at: toMskIso(new Date()),
    });
    return { message: `№${row.claim_no}: возмещение отмечено.`, outbox_id: outboxId };
  });
  deliverSoon(pool, result.outbox_id);
  return result;
}

export function manualLeadExecutorLabel(manualBy: string | null, manualName: string | null, viewerUserId: string): string {
  if (!manualBy) return "";
  if (manualBy === viewerUserId) return "Вы, вручную";
  return manualName?.trim() || "Вручную";
}

export function claimTypeLabel(code: string | null): string {
  if (!code) return "";
  return ORK_TYPES[code] ?? code;
}