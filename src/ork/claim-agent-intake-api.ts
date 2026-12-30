import type { Pool, PoolClient } from "pg";
import { computeClaimIntake } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";
import { listClaimAttachmentsVisibleInLk } from "./claim-attachments";

type Db = Pool | PoolClient;

/** Full B24 task text as it was sent in claim.created; the card event keeps only a short copy. */
export async function loadB24TaskDescription(db: Db, claimId: string): Promise<string> {
  const r = await db.query<{ description: string | null }>(
    `SELECT o.payload->>'description' AS description
       FROM ork_claims c
       JOIN ork_agent_webhook_outbox o ON o.delivery_id = 'b24-task:' || c.b24_task_id || ':created'
      WHERE c.id = $1::uuid`,
    [claimId],
  );
  return r.rows[0]?.description ?? "";
}

export async function loadClaimAgentIntakeBundle(db: Db, claimId: string) {
  const row = await db.query<{
    client_name: string;
    client_inn: string;
    client_phone: string;
    manager_name: string;
    manager_b24_id: string | null;
    category: string | null;
    fields: Record<string, unknown>;
    b24_task_title: string;
    waiting_client: unknown;
  }>(
    `SELECT client_name, client_inn, client_phone, manager_name, manager_b24_id::text, category, fields,
            b24_task_title, waiting_client
       FROM ork_claims WHERE id = $1::uuid`,
    [claimId],
  );
  const c = row.rows[0];
  if (!c) return null;
  const intake = computeClaimIntake(await loadClaimIntakeSource(db, claimId));
  const attachments = await listClaimAttachmentsVisibleInLk(db, claimId);
  return {
    intake,
    client: { name: c.client_name, inn: c.client_inn, phone: c.client_phone },
    manager: { name: c.manager_name, b24_id: c.manager_b24_id ? Number(c.manager_b24_id) : null },
    category: c.category,
    fields: c.fields,
    b24_task_title: c.b24_task_title,
    b24_task_description: await loadB24TaskDescription(db, claimId),
    waiting_client: c.waiting_client,
    attachments: attachments.map((a) => ({
      id: a.id,
      source: a.source,
      name: a.name,
      size: a.byte_size,
      mime: a.mime_type,
      kind: a.kind,
      b24_file_id: a.b24_file_id ? Number(a.b24_file_id) : null,
      created_at: a.created_at instanceof Date ? a.created_at.toISOString() : String(a.created_at),
    })),
  };
}