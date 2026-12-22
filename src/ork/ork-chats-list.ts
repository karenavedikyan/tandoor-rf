import type { Pool } from "pg";
import type { OrkActor } from "./access";
import { canListOrkClaims } from "./access";
import { block1ChatBatchScopeSql } from "./claim-chat-common-thread";
import { loadOrkClaimsList, type OrkClaimListItem } from "./claims-list";
import { OrkError } from "./errors";

export type OrkChatsListItem = {
  id: string;
  claim_no: string;
  client_name: string;
  stage: string | null;
  stage_title: string | null;
  b24_task_id: string | null;
  b24_url: string | null;
  created_at: string;
  last_message_at: string | null;
  last_message_author: string | null;
  last_message_text: string | null;
};

function toIso(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function mapListRow(
  row: OrkClaimListItem,
  last: { author_name: string; text: string; created_at: Date } | undefined,
  b24Url: string | null,
): OrkChatsListItem {
  return {
    id: String(row.id),
    claim_no: String(row.num ?? row.claim_no ?? ""),
    client_name: String(row.client ?? row.client_name ?? ""),
    stage: (row.stage as string | null) ?? null,
    stage_title: (row.stage_title as string | null) ?? null,
    b24_task_id: row.b24_task_id != null ? String(row.b24_task_id) : null,
    b24_url: b24Url,
    created_at: toIso((row.created ?? row.updated_at) as Date | string) ?? new Date(0).toISOString(),
    last_message_at: last ? toIso(last.created_at) : null,
    last_message_author: last?.author_name ?? null,
    last_message_text: last?.text ?? null,
  };
}

export async function loadOrkChatsList(pool: Pool, actor: OrkActor, qRaw: string): Promise<{ items: OrkChatsListItem[] }> {
  if (!canListOrkClaims(actor)) throw new OrkError(403, "FORBIDDEN", "Недостаточно прав.");
  const list = await loadOrkClaimsList(pool, actor);
  let rows = list.items.filter((row) => !row.archived_at && !row.deleted_at);
  const query = qRaw.trim().toLowerCase();
  if (query) {
    rows = rows.filter((row) => {
      const no = String(row.num ?? "").toLowerCase();
      const client = String(row.client ?? "").toLowerCase();
      return no.includes(query) || client.includes(query);
    });
  }

  const ids = rows.map((r) => String(r.id));
  const urlMap = new Map<string, string | null>();
  const lastMap = new Map<string, { author_name: string; text: string; created_at: Date }>();
  if (ids.length) {
    const urls = await pool.query<{ id: string; b24_url: string | null }>(
      `SELECT id::text, b24_url FROM ork_claims WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    for (const row of urls.rows) urlMap.set(row.id, row.b24_url);
    const scope = await block1ChatBatchScopeSql(pool, "m");
    const last = await pool.query<{ claim_id: string; author_name: string; text: string; created_at: Date }>(
      `SELECT DISTINCT ON (m.claim_id)
              m.claim_id::text, m.author_name, m.text, m.created_at
         FROM ork_claim_chat_messages m
        WHERE m.claim_id = ANY($1::uuid[])${scope}
        ORDER BY m.claim_id, m.id DESC`,
      [ids],
    );
    for (const row of last.rows) {
      lastMap.set(row.claim_id, { author_name: row.author_name, text: row.text, created_at: row.created_at });
    }
  }

  const items = rows
    .map((row) => mapListRow(row, lastMap.get(String(row.id)), urlMap.get(String(row.id)) ?? null))
    .sort((a, b) => {
      const ta = a.last_message_at ?? a.created_at;
      const tb = b.last_message_at ?? b.created_at;
      return tb.localeCompare(ta);
    });

  return { items };
}