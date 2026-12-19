import type { Pool } from "pg";
import { toMskShort } from "../ork/format";
import type { AdminTaskRow } from "./service";

export type AdminTaskDoneMeta = {
  done_by_name: string | null;
  resolution_line: string;
};

function doneChannelLabel(channel: string | null): string {
  if (channel === "lk") return "ЛК";
  if (channel === "manual") return "вручную";
  return "автоматически";
}

export function formatAdminTaskResolutionLine(row: AdminTaskRow, doneByName: string | null): string {
  const text = row.result_text?.trim() || "—";
  const who = doneByName?.trim() || "—";
  const when = row.done_at ? toMskShort(row.done_at) : "—";
  const where = doneChannelLabel(row.done_channel);
  return `Решение: ${text} · ${who} · ${when} · ${where}`;
}

export async function enrichAdminTasksDoneMeta(
  pool: Pool,
  rows: AdminTaskRow[],
): Promise<Map<string, AdminTaskDoneMeta>> {
  const out = new Map<string, AdminTaskDoneMeta>();
  const doneRows = rows.filter((r) => r.status === "done");
  if (!doneRows.length) return out;

  const userIds = [...new Set(doneRows.map((r) => r.done_by).filter(Boolean))] as string[];
  const names = new Map<string, string>();
  if (userIds.length) {
    const r = await pool.query<{ id: string; full_name: string }>(
      `SELECT id::text, full_name FROM users WHERE id = ANY($1::uuid[])`,
      [userIds],
    );
    for (const row of r.rows) names.set(row.id, row.full_name?.trim() || "—");
  }

  for (const row of doneRows) {
    const doneByName = row.done_by ? names.get(row.done_by) ?? null : null;
    out.set(row.id, {
      done_by_name: doneByName,
      resolution_line: formatAdminTaskResolutionLine(row, doneByName),
    });
  }
  return out;
}