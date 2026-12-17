import type { Pool, PoolClient } from "pg";

export type OrkExecutorKind = "agents" | "cowork";

type Db = Pool | PoolClient;

export type OrkExecutorMeta = {
  executor: OrkExecutorKind;
  executorChangedAt: string | null;
  executorChangedBy: { id: string; fullName: string } | null;
};

export async function loadOrkExecutor(db: Db): Promise<OrkExecutorKind> {
  const r = await db.query<{ executor: OrkExecutorKind }>(
    `SELECT executor FROM ork_settings WHERE id = 1`,
  );
  const row = r.rows[0];
  return row?.executor === "cowork" ? "cowork" : "agents";
}

export async function loadOrkExecutorMeta(db: Db): Promise<OrkExecutorMeta> {
  const r = await db.query<{
    executor: OrkExecutorKind;
    executor_changed_at: Date | null;
    executor_changed_by: string | null;
    full_name: string | null;
  }>(
    `SELECT s.executor, s.executor_changed_at, s.executor_changed_by::text,
            u.full_name
       FROM ork_settings s
       LEFT JOIN users u ON u.id = s.executor_changed_by
      WHERE s.id = 1`,
  );
  const row = r.rows[0];
  const executor = row?.executor === "cowork" ? "cowork" : "agents";
  return {
    executor,
    executorChangedAt: row?.executor_changed_at ? row.executor_changed_at.toISOString() : null,
    executorChangedBy:
      row?.executor_changed_by && row.full_name
        ? { id: row.executor_changed_by, fullName: row.full_name }
        : null,
  };
}

export async function countOpenOrkClaims(db: Db): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_claims
      WHERE closed_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL`,
  );
  return Number(r.rows[0]?.n ?? 0);
}