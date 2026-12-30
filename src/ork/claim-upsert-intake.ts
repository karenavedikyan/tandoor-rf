import type { PoolClient } from "pg";
import type { ClaimInput } from "./validate";
import { computeClaimIntake } from "./claim-intake";
import { parseIntakeJsonFields, assertIntakeCompleteForStageLeave } from "./claim-intake-guard";
import { claimHasB24UnresolvedMediaSignal } from "./claim-attachments";
import { OrkError } from "./errors";

type PriorRow = {
  id: string;
  fields: Record<string, unknown>;
  client_name: string;
  client_phone: string;
  manager_name: string;
  category: string | null;
  intake_flags: unknown;
  intake_no_data: unknown;
  closed_at: Date | null;
};

export async function assertIntakeCompleteForUpsert(
  db: PoolClient,
  claimId: string,
  input: ClaimInput,
  prior: PriorRow,
): Promise<void> {
  const priorFields = (prior.fields ?? {}) as Record<string, unknown>;
  const mergedFields = { ...priorFields };
  const incoming = input.fields as Record<string, unknown>;
  for (const key of input.fieldsTouched) {
    mergedFields[key] = incoming[key] ?? null;
  }
  const { intake_no_data, intake_flags } = parseIntakeJsonFields(prior.intake_no_data, prior.intake_flags);
  const flags = input.intakeFlagsReplace ? input.intakeFlags : intake_flags;
  const client_name = input.client.name || prior.client_name;
  const client_phone = input.client.phone || prior.client_phone;
  const manager_name = input.manager.name || prior.manager_name;
  const category = input.category || prior.category;
  const kinds = await db.query<{ kind: string }>(
    `SELECT DISTINCT kind FROM ork_claim_attachments WHERE claim_id = $1::uuid AND kind IN ('image', 'video')`,
    [claimId],
  );
  const attachment_kinds = new Set(kinds.rows.map((k) => k.kind));
  const has_b24_unresolved_media = await claimHasB24UnresolvedMediaSignal(db, claimId);
  const intake = computeClaimIntake({
    client_name,
    client_phone,
    manager_name,
    category,
    fields: mergedFields,
    intake_no_data,
    intake_flags: flags,
    attachment_kinds,
    has_media_links: Array.isArray(mergedFields.media) && mergedFields.media.length > 0,
    has_b24_unresolved_media,
    closed: Boolean(prior.closed_at),
  });
  if (intake.missing.length) {
    const names = intake.missing.map((m) => m.label).join(", ");
    throw new OrkError(409, "INTAKE_INCOMPLETE", `Этап «Приём» нельзя закрыть. Не хватает: ${names}. Заполните поля или отметьте «Данных нет» в разделе «Данные рекламации».`, {
      missing: intake.missing,
    });
  }
}