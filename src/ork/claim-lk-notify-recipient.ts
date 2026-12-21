import type { PoolClient } from "pg";

async function firstOrkHead(db: PoolClient): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT u.id::text FROM ork_profiles p
      JOIN users u ON u.id = p.user_id
     WHERE p.active AND u.status = 'active'
       AND ('ork_head' = ANY (p.ork_roles) OR p.ork_role = 'ork_head')
     ORDER BY u.full_name LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

async function firstAdmin(db: PoolClient): Promise<string | null> {
  const r = await db.query<{ id: string }>(
    `SELECT id::text FROM users WHERE status = 'active' AND role = 'admin' ORDER BY created_at LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

export async function resolveClaimEventRecipient(client: PoolClient, claimId: string): Promise<string | null> {
  const r = await client.query<{ responsible_user_id: string | null }>(
    `SELECT responsible_user_id::text FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const responsible = r.rows[0]?.responsible_user_id;
  if (responsible) {
    const ok = await client.query(`SELECT 1 FROM users WHERE id = $1::uuid AND status = 'active'`, [responsible]);
    if (ok.rowCount) return responsible;
  }
  const head = await firstOrkHead(client);
  if (head) return head;
  return firstAdmin(client);
}