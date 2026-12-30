import type { Pool, PoolClient } from "pg";
import type { ClaimIntakeSource, IntakeFlagEntry, IntakeNoDataEntry } from "./claim-intake";
import { claimHasB24UnresolvedMediaSignal } from "./claim-attachments";
import { parseIntakeJsonFields } from "./claim-intake-guard";

type Db = Pool | PoolClient;

export async function loadClaimIntakeSource(db: Db, claimId: string): Promise<ClaimIntakeSource> {
  const r = await db.query<{
    client_name: string;
    client_phone: string;
    manager_name: string;
    category: string | null;
    fields: Record<string, unknown>;
    intake_no_data: unknown;
    intake_flags: unknown;
    closed_at: Date | null;
  }>(
    `SELECT client_name, client_phone, manager_name, category, fields, intake_no_data, intake_flags, closed_at
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const row = r.rows[0];
  if (!row) throw new Error("claim not found");
  const { intake_no_data, intake_flags } = parseIntakeJsonFields(row.intake_no_data, row.intake_flags);
  const kinds = await db.query<{ kind: string }>(
    `SELECT DISTINCT kind FROM ork_claim_attachments WHERE claim_id = $1::uuid AND kind IN ('image', 'video')`,
    [claimId],
  );
  const attachment_kinds = new Set(kinds.rows.map((k) => k.kind));
  const has_b24_unresolved_media = await claimHasB24UnresolvedMediaSignal(db, claimId);
  const fields = (row.fields ?? {}) as Record<string, unknown>;
  const filledRaw = fields.intake_filled_by;
  const filled_by =
    filledRaw && typeof filledRaw === "object" && !Array.isArray(filledRaw)
      ? (filledRaw as Partial<Record<string, string | null>>)
      : undefined;
  const media = fields.media;
  const has_media_links = Array.isArray(media) && media.length > 0;
  return {
    client_name: row.client_name ?? "",
    client_phone: row.client_phone ?? "",
    manager_name: row.manager_name ?? "",
    category: row.category,
    fields,
    intake_no_data,
    intake_flags,
    filled_by,
    attachment_kinds,
    has_media_links,
    has_b24_unresolved_media,
    closed: Boolean(row.closed_at),
  };
}

export function mergeIntakeNoDataFlagClear(
  intake_no_data: Record<string, IntakeNoDataEntry>,
  intake_flags: Record<string, IntakeFlagEntry>,
  key: string,
): { intake_no_data: Record<string, IntakeNoDataEntry>; intake_flags: Record<string, IntakeFlagEntry> } {
  const nextNo = { ...intake_no_data };
  const nextFlags = { ...intake_flags };
  delete nextNo[key];
  delete nextFlags[key];
  return { intake_no_data: nextNo, intake_flags: nextFlags };
}