import type { Pool, PoolClient } from "pg";
import {
  LEGAL_CITY_SQL,
  LEGAL_STATUS_SQL,
  legalPaymentTypeSql,
} from "../clients/v3/list-sql-expressions";
import { v3CategoryNameSql, v3JsonManagerField } from "../clients/v3/json-paths";

type Db = Pool | PoolClient;

export type ClaimClientEnrichment = {
  legal_name: string | null;
  client_category: string | null;
  city: string | null;
  client_status: string | null;
  payment_type: string | null;
  territory: string | null;
  manager_name: string | null;
  regional_name: string | null;
  rop_name: string | null;
};

const EMPTY: ClaimClientEnrichment = {
  legal_name: null,
  client_category: null,
  city: null,
  client_status: null,
  payment_type: null,
  territory: null,
  manager_name: null,
  regional_name: null,
  rop_name: null,
};

export async function loadClaimClientEnrichmentByGuids(
  db: Db,
  guids: string[],
): Promise<Map<string, ClaimClientEnrichment>> {
  const map = new Map<string, ClaimClientEnrichment>();
  if (!guids.length) return map;
  const r = await db.query<{
    guid: string;
    legal_name: string | null;
    client_category: string | null;
    city: string | null;
    client_status: string | null;
    payment_type: string | null;
    territory: string | null;
    manager_name: string | null;
    regional_name: string | null;
    rop_name: string | null;
  }>(
    `SELECT le.guid_client::text AS guid,
            NULLIF(TRIM(le.name_client), '') AS legal_name,
            NULLIF(TRIM(${v3CategoryNameSql("le")}), '') AS client_category,
            ${LEGAL_CITY_SQL} AS city,
            ${LEGAL_STATUS_SQL} AS client_status,
            ${legalPaymentTypeSql("le")} AS payment_type,
            NULLIF(TRIM(le.name_holding), '') AS territory,
            NULLIF(TRIM(${v3JsonManagerField("le", "nameManager")}), '') AS manager_name,
            NULLIF(TRIM(${v3JsonManagerField("le", "nameRegionalManager")}), '') AS regional_name,
            NULLIF(TRIM(${v3JsonManagerField("le", "nameHeadOfSales")}), '') AS rop_name
       FROM onec_v3_legal_entities le
      WHERE le.guid_client = ANY($1::uuid[])`,
    [guids],
  );
  for (const row of r.rows) {
    map.set(row.guid, {
      legal_name: row.legal_name,
      client_category: row.client_category,
      city: row.city,
      client_status: row.client_status,
      payment_type: row.payment_type,
      territory: row.territory,
      manager_name: row.manager_name,
      regional_name: row.regional_name,
      rop_name: row.rop_name,
    });
  }
  return map;
}

export function mergeClientEnrichment(
  base: ClaimClientEnrichment,
  clientExt: Record<string, unknown> | null | undefined,
  claimManagerName: string,
): ClaimClientEnrichment {
  const ext = clientExt && typeof clientExt === "object" && !Array.isArray(clientExt) ? clientExt : {};
  const pick = (key: keyof ClaimClientEnrichment): string | null => {
    const from1c = base[key];
    if (from1c) return from1c;
    const raw = ext[key];
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  };
  return {
    legal_name: pick("legal_name"),
    client_category: pick("client_category"),
    city: pick("city"),
    client_status: pick("client_status"),
    payment_type: pick("payment_type"),
    territory: pick("territory"),
    manager_name: pick("manager_name") ?? (claimManagerName.trim() || null),
    regional_name: pick("regional_name"),
    rop_name: pick("rop_name"),
  };
}

export { EMPTY as emptyClientEnrichment };