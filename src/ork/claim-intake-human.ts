import type { Pool } from "pg";
import { buildDeliveryId, deliverSoon, enqueueAgentEvent } from "./agent-webhook";
import { canActOnClaimIntake } from "./claim-intake-access";
import { computeClaimIntake, isIntakeFieldKey, type IntakeFieldKey } from "./claim-intake";
import { loadClaimIntakeSource, mergeIntakeNoDataFlagClear } from "./claim-intake-load";
import { parseIntakeJsonFields } from "./claim-intake-guard";
import type { OrkActor } from "./access";
import { ORK_CATEGORIES } from "./format";
import { OrkError } from "./errors";
import { assertClaimHumanMutationAllowed } from "./claim-lifecycle";
import { loadOrkSettings, withTx } from "./service";
import { toMskIso } from "./format";

type PatchBody = { key?: string; value?: string; no_data?: boolean; reason?: string };

function valueMax(key: IntakeFieldKey): number {
  if (key === "defect" || key === "requirement") return 2000;
  if (key === "contact") return 300;
  return 500;
}

function intakeHumanWebhookPayload(
  row: { b24_task_id: string; claim_no: string; test_mode: boolean },
  claimId: string,
  actor: OrkActor,
  intakeChange: Record<string, unknown>,
  intake: ReturnType<typeof computeClaimIntake>,
  now: Date,
): Record<string, unknown> {
  return {
    event: "claim.updated_by_human",
    claim_b24_task_id: Number(row.b24_task_id),
    claim_no: row.claim_no,
    claim_id: claimId,
    test_mode: row.test_mode,
    author: { name: actor.fullName, user_id: actor.userId },
    changes: [],
    comment: null,
    updated_at: toMskIso(now),
    intake_changes: [intakeChange],
    intake,
  };
}

function applyIntakeValue(
  key: IntakeFieldKey,
  value: string,
  row: {
    client_name: string;
    client_phone: string;
    manager_name: string;
    category: string | null;
    fields: Record<string, unknown>;
  },
): Partial<typeof row> & { fields: Record<string, unknown> } {
  const fields = { ...row.fields };
  switch (key) {
    case "client":
      return { ...row, client_name: value, fields };
    case "contact":
      fields.client_contact = value;
      return { ...row, fields };
    case "manager":
      return { ...row, manager_name: value, fields };
    case "category":
      if (!Object.prototype.hasOwnProperty.call(ORK_CATEGORIES, value)) {
        throw new OrkError(422, "VALIDATION_ERROR", "Неизвестное направление.");
      }
      return { ...row, category: value, fields };
    case "product":
      fields.product = value;
      return { ...row, fields };
    case "qty":
      fields.qty = value;
      return { ...row, fields };
    case "realization":
      fields.realization_no = value;
      return { ...row, fields };
    case "defect":
      fields.defect_reason = value;
      return { ...row, fields };
    case "requirement":
      fields.client_requirement = value;
      return { ...row, fields };
    case "photo":
      throw new OrkError(422, "VALIDATION_ERROR", "Для фото используйте «Приложить файл».");
    default:
      return { ...row, fields };
  }
}

export async function patchClaimIntakeByHuman(
  pool: Pool,
  claimId: string,
  actor: OrkActor,
  body: PatchBody,
): Promise<{ intake: ReturnType<typeof computeClaimIntake>; message: string; outboxId: number | null }> {
  const keyRaw = typeof body.key === "string" ? body.key.trim() : "";
  if (!isIntakeFieldKey(keyRaw)) throw new OrkError(422, "VALIDATION_ERROR", "Неизвестное поле.");
  const key = keyRaw;

  const result = await withTx(pool, async (db) => {
    await assertClaimHumanMutationAllowed(db, claimId, { actor, lock: true });
    const claim = await db.query<{
      b24_task_id: string;
      claim_no: string;
      test_mode: boolean;
      manual_by: string | null;
      closed_at: Date | null;
      archived_at: Date | null;
      deleted_at: Date | null;
      responsible_user_id: string | null;
      client_name: string;
      client_phone: string;
      manager_name: string;
      category: string | null;
      fields: Record<string, unknown>;
      intake_no_data: unknown;
      intake_flags: unknown;
    }>(
      `SELECT b24_task_id::text, claim_no, test_mode, manual_by::text, closed_at, archived_at, deleted_at,
              responsible_user_id::text, client_name, client_phone, manager_name, category, fields,
              intake_no_data, intake_flags
         FROM ork_claims WHERE id = $1::uuid FOR UPDATE`,
      [claimId],
    );
    const row = claim.rows[0];
    if (!row) throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    if (row.closed_at) throw new OrkError(409, "CLAIM_CLOSED", "Рекламация закрыта.");
    if (!canActOnClaimIntake(actor, row)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");

    let { intake_no_data, intake_flags } = parseIntakeJsonFields(row.intake_no_data, row.intake_flags);
    const intakeBefore = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const priorItem = intakeBefore.items.find((i) => i.key === key);
    const label = priorItem?.label ?? key;
    if (body.no_data === true) {
      if (priorItem && (priorItem.state === "filled" || priorItem.state === "no_data")) {
        throw new OrkError(409, "INTAKE_STATE", "Поле уже заполнено или отмечено «Данных нет».");
      }
    } else if (body.no_data !== true && priorItem?.state === "filled" && !intake_flags[key]) {
      throw new OrkError(409, "INTAKE_STATE", "Поле уже заполнено.");
    }
    let eventText: string;
    let intakeChange: Record<string, unknown>;

    if (body.no_data === true) {
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (reason.length < 3 || reason.length > 300) {
        throw new OrkError(422, "VALIDATION_ERROR", "Причина: от 3 до 300 символов.");
      }
      intake_no_data = {
        ...intake_no_data,
        [key]: { reason, by_user_id: actor.userId, by_name: actor.fullName, at: toMskIso(new Date()) },
      };
      delete intake_flags[key];
      eventText = `Данные рекламации: «${label}»: данных нет. Причина: ${reason}`;
      intakeChange = { key, action: "no_data", reason };
    } else {
      const value = typeof body.value === "string" ? body.value.trim() : "";
      if (!value) throw new OrkError(422, "VALIDATION_ERROR", "Укажите значение.");
      if (value.length > valueMax(key)) throw new OrkError(422, "VALIDATION_ERROR", "Слишком длинное значение.");
      const rowFields = (row.fields ?? {}) as Record<string, unknown>;
      const filledBy =
        rowFields.intake_filled_by && typeof rowFields.intake_filled_by === "object" && !Array.isArray(rowFields.intake_filled_by)
          ? { ...(rowFields.intake_filled_by as Record<string, string>) }
          : {};
      filledBy[key] = actor.fullName;
      const merged = applyIntakeValue(key, value, {
        client_name: row.client_name,
        client_phone: row.client_phone,
        manager_name: row.manager_name,
        category: row.category,
        fields: { ...rowFields, intake_filled_by: filledBy },
      });
      const cleared = mergeIntakeNoDataFlagClear(intake_no_data, intake_flags, key);
      intake_no_data = cleared.intake_no_data;
      intake_flags = cleared.intake_flags;
      await db.query(
        `UPDATE ork_claims SET client_name = $2, client_phone = $3, manager_name = $4, category = $5,
                fields = $6::jsonb, intake_no_data = $7::jsonb, intake_flags = $8::jsonb, updated_at = NOW()
          WHERE id = $1::uuid`,
        [
          claimId,
          merged.client_name,
          merged.client_phone,
          merged.manager_name,
          merged.category,
          JSON.stringify(merged.fields),
          JSON.stringify(intake_no_data),
          JSON.stringify(intake_flags),
        ],
      );
      eventText =
        key === "contact"
          ? `Данные рекламации: «${label}» заполнено.`
          : `Данные рекламации: «${label}» заполнено: ${value.slice(0, 200)}`;
      intakeChange = {
        key,
        action: "filled",
        value: key === "contact" ? "[redacted]" : value.slice(0, 500),
      };
      const evIns = await db.query<{ id: string }>(
        `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
         VALUES ($1::uuid, 'claim_intake_human', $2, $3::uuid, $4) RETURNING id::text`,
        [claimId, eventText, actor.userId, actor.fullName],
      );
      const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
      const settings = await loadOrkSettings(db);
      const manualMode = Boolean(row.manual_by);
      let outboxId: number | null = null;
      const eventId = evIns.rows[0]?.id ?? String(Date.now());
      if (!manualMode && settings.executor === "agents") {
        const now = new Date();
        outboxId = await enqueueAgentEvent(
          db,
          buildDeliveryId("intake", claimId, key, eventId),
          "claim.updated_by_human",
          intakeHumanWebhookPayload(row, claimId, actor, intakeChange, intake, now),
        );
      }
      const message =
        intake.missing.length === 0
          ? `поле «${label}» заполнено. Все данные собраны, этап «Приём» можно закрывать.`
          : `поле «${label}» заполнено`;
      return { intake, message, outboxId };
    }

    await db.query(
      `UPDATE ork_claims SET intake_no_data = $2::jsonb, intake_flags = $3::jsonb, updated_at = NOW() WHERE id = $1::uuid`,
      [claimId, JSON.stringify(intake_no_data), JSON.stringify(intake_flags)],
    );
    const evIns = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_intake_human', $2, $3::uuid, $4) RETURNING id::text`,
      [claimId, eventText, actor.userId, actor.fullName],
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
    const settings = await loadOrkSettings(db);
    let outboxId: number | null = null;
    const eventId = evIns.rows[0]?.id ?? String(Date.now());
    if (!row.manual_by && settings.executor === "agents") {
      const now = new Date();
      outboxId = await enqueueAgentEvent(
        db,
        buildDeliveryId("intake", claimId, key, eventId),
        "claim.updated_by_human",
        intakeHumanWebhookPayload(row, claimId, actor, intakeChange, intake, now),
      );
    }
    const message =
      intake.missing.length === 0
        ? `отмечено «Данных нет». Все данные собраны, этап «Приём» можно закрывать.`
        : `отмечено «Данных нет»`;
    return { intake, message, outboxId };
  });

  if (result.outboxId) deliverSoon(pool, result.outboxId);
  return result;
}