import type { Pool, PoolClient } from "pg";
import { EFFECTIVE_USER_B24_SQL } from "../../shared/b24-user-id";

type Db = Pool | PoolClient;

export type OrkStaffB24Member = {
  userId: string;
  fullName: string;
  b24UserId: number;
};

/**
 * ORK employees eligible as Bitrix24 task executors for auto-claim (excluding client-only managers).
 * LK users: status active or invited (not disabled); admin/director LK roles are never counted as staff.
 */
export async function listActiveOrkStaffB24Members(db: Db): Promise<OrkStaffB24Member[]> {
  const r = await db.query<{ user_id: string; full_name: string; b24_id: string }>(
    `SELECT u.id::text AS user_id, u.full_name, ${EFFECTIVE_USER_B24_SQL}::text AS b24_id
       FROM ork_profiles p
       JOIN users u ON u.id = p.user_id
      WHERE p.active AND u.status IN ('active', 'invited')
        AND u.role NOT IN ('admin', 'director')
        AND ${EFFECTIVE_USER_B24_SQL} IS NOT NULL
        AND (
          p.ork_role <> 'client_manager'
          OR EXISTS (
            SELECT 1 FROM unnest(COALESCE(p.ork_roles, ARRAY[]::text[])) r WHERE r <> 'client_manager'
          )
        )`,
  );
  const out: OrkStaffB24Member[] = [];
  const seen = new Set<number>();
  for (const row of r.rows) {
    const n = Number(row.b24_id);
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    out.push({ userId: row.user_id, fullName: row.full_name, b24UserId: n });
  }
  return out;
}

export async function isOrkStaffB24Responsible(db: Db, responsibleB24Id: number): Promise<OrkStaffB24Member | null> {
  const staff = await listActiveOrkStaffB24Members(db);
  return staff.find((m) => m.b24UserId === responsibleB24Id) ?? null;
}