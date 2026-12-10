import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export async function resolveClaimClientGuid(db: Db, inn: string): Promise<string | null> {
  const trimmed = inn.trim();
  if (!trimmed) return null;
  const r = await db.query<{ guid_client: string }>(
    `SELECT guid_client::text FROM onec_v3_legal_entities
      WHERE NULLIF(TRIM(inn), '') = $1
      ORDER BY last_imported_at DESC NULLS LAST, guid_client
      LIMIT 1`,
    [trimmed],
  );
  return r.rows[0]?.guid_client ?? null;
}

export async function attachClaimClientGuid(db: Db, claimId: string, inn: string): Promise<string | null> {
  const guid = await resolveClaimClientGuid(db, inn);
  if (!guid) {
    await db.query("UPDATE ork_claims SET lk_client_guid = NULL, updated_at = NOW() WHERE id = $1::uuid", [claimId]);
    return null;
  }
  await db.query("UPDATE ork_claims SET lk_client_guid = $2::uuid, updated_at = NOW() WHERE id = $1::uuid", [claimId, guid]);
  return guid;
}