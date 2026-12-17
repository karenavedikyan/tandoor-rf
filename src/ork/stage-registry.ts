import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { setOrkStageRuntimeCatalog } from "./stage-catalog";
import { OrkValidationError } from "./validate";

type Db = Pool | PoolClient;

export type OrkStageGroup = "P" | "M" | "F" | "action";

export type OrkStageDbRow = {
  code: string;
  title: string;
  scale_short: string;
  stage_group: OrkStageGroup;
  after_code: string | null;
  default_agent: string;
  hidden: boolean;
  is_base: boolean;
  created_at: Date;
  updated_at: Date;
  updated_by: string | null;
};

export type OrkStageCatalogRow = {
  title: string;
  defaultAgent: string | null;
  scaleShort?: string;
  group: OrkStageGroup;
  hidden: boolean;
  is_base: boolean;
  order: number;
};

type StageCache = {
  catalog: Readonly<Record<string, OrkStageCatalogRow>>;
  claimStageCodes: ReadonlySet<string>;
  zoneStageCodes: ReadonlySet<string>;
  mCodes: readonly string[];
  fCodes: readonly string[];
  orderedByGroup: Readonly<Record<OrkStageGroup, readonly OrkStageDbRow[]>>;
  agentList: readonly OrkStageAgentItem[];
};

export type OrkStageAgentItem = {
  code: string;
  title: string;
  short: string;
  group: OrkStageGroup;
  order: number;
  default_agent: string;
  hidden: boolean;
};

let cache: StageCache | null = null;

export function invalidateOrkStageCache(): void {
  cache = null;
}

function orderStagesInGroup(rows: OrkStageDbRow[]): OrkStageDbRow[] {
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const heads = rows.filter((r) => !r.after_code || !byCode.has(r.after_code));
  const head = heads.sort((a, b) => a.code.localeCompare(b.code))[0];
  if (!head) return [...rows].sort((a, b) => a.code.localeCompare(b.code));
  const out: OrkStageDbRow[] = [];
  const seen = new Set<string>();
  let cur: OrkStageDbRow | undefined = head;
  while (cur && !seen.has(cur.code)) {
    seen.add(cur.code);
    out.push(cur);
    cur = rows.find((r) => r.after_code === cur!.code);
  }
  for (const r of rows) {
    if (!seen.has(r.code)) out.push(r);
  }
  return out;
}

function buildCache(rows: OrkStageDbRow[]): StageCache {
  const orderedByGroup: Record<OrkStageGroup, OrkStageDbRow[]> = { P: [], M: [], F: [], action: [] };
  for (const row of rows) {
    orderedByGroup[row.stage_group].push(row);
  }
  for (const g of Object.keys(orderedByGroup) as OrkStageGroup[]) {
    orderedByGroup[g] = orderStagesInGroup(orderedByGroup[g]);
  }

  const catalog: Record<string, OrkStageCatalogRow> = {};
  const claimStageCodes = new Set<string>();
  const zoneStageCodes = new Set<string>();
  const agentList: OrkStageAgentItem[] = [];

  for (const group of ["P", "M", "F", "action"] as const) {
    orderedByGroup[group].forEach((row, idx) => {
      catalog[row.code] = {
        title: row.title,
        defaultAgent: row.default_agent || null,
        scaleShort: row.scale_short || undefined,
        group: row.stage_group,
        hidden: row.hidden,
        is_base: row.is_base,
        order: idx + 1,
      };
      if (group !== "action") {
        claimStageCodes.add(row.code);
        zoneStageCodes.add(row.code);
      }
      agentList.push({
        code: row.code,
        title: row.title,
        short: row.scale_short || row.title,
        group: row.stage_group,
        order: idx + 1,
        default_agent: row.default_agent,
        hidden: row.hidden,
      });
    });
  }

  return {
    catalog,
    claimStageCodes,
    zoneStageCodes,
    mCodes: orderedByGroup.M.map((r) => r.code),
    fCodes: orderedByGroup.F.map((r) => r.code),
    orderedByGroup,
    agentList,
  };
}

function syncRuntimeCatalog(next: StageCache): void {
  const runtime: Record<string, { title: string; defaultAgent: string | null; scaleShort?: string; group: OrkStageGroup }> = {};
  for (const [code, row] of Object.entries(next.catalog)) {
    runtime[code] = {
      title: row.title,
      defaultAgent: row.defaultAgent,
      scaleShort: row.scaleShort,
      group: row.group,
    };
  }
  setOrkStageRuntimeCatalog(runtime);
}

export async function refreshOrkStageCache(db: Db): Promise<void> {
  const r = await db.query<OrkStageDbRow>(
    `SELECT code, title, scale_short, stage_group, after_code, default_agent, hidden, is_base,
            created_at, updated_at, updated_by::text
       FROM ork_stages ORDER BY stage_group, code`,
  );
  if (!r.rowCount) {
    cache = null;
    setOrkStageRuntimeCatalog(null);
    return;
  }
  cache = buildCache(r.rows);
  syncRuntimeCatalog(cache);
}

export async function ensureOrkStageCache(db: Db): Promise<void> {
  if (!cache) await refreshOrkStageCache(db);
}

function requireCache(): StageCache {
  if (!cache) throw new OrkError(503, "SERVICE_UNAVAILABLE", "Справочник этапов не загружен.");
  return cache;
}

export function getOrkStageRuntimeCatalog(): Readonly<Record<string, OrkStageCatalogRow>> {
  return requireCache().catalog;
}

export function isKnownOrkClaimStageCode(code: string): boolean {
  if (!cache) return false;
  return cache.claimStageCodes.has(code.trim());
}

export function isOrkStageCacheLoaded(): boolean {
  return cache !== null;
}

export function isKnownOrkAgentZoneStageCode(code: string): boolean {
  if (!cache) return false;
  return cache.zoneStageCodes.has(code.trim());
}

export function getOrkBranchMCodes(): readonly string[] {
  return requireCache().mCodes;
}

export function getOrkBranchFCodes(): readonly string[] {
  return requireCache().fCodes;
}

export function getOrkMainPCodes(): readonly string[] {
  return requireCache().orderedByGroup.P.map((r) => r.code);
}

export function listOrkStagesForAgentApi(): readonly OrkStageAgentItem[] {
  return requireCache().agentList;
}

export type OrkStageUiItem = {
  code: string;
  title: string;
  scale_short: string;
  group: OrkStageGroup;
  order: number;
  default_agent: string;
  hidden: boolean;
  is_base: boolean;
};

export function listOrkStagesForAdminUi(): readonly OrkStageUiItem[] {
  const c = requireCache();
  const out: OrkStageUiItem[] = [];
  for (const group of ["P", "M", "F", "action"] as const) {
    for (const row of c.orderedByGroup[group]) {
      const cat = c.catalog[row.code];
      out.push({
        code: row.code,
        title: row.title,
        scale_short: row.scale_short,
        group: row.stage_group,
        order: cat?.order ?? 0,
        default_agent: row.default_agent,
        hidden: row.hidden,
        is_base: row.is_base,
      });
    }
  }
  return out;
}

export function listOrkStagesForStageChange(opts: {
  currentStage?: string | null;
}): Array<{ code: string; name: string }> {
  const c = requireCache();
  const current = (opts.currentStage ?? "").trim();
  const out: Array<{ code: string; name: string }> = [];
  for (const group of ["P", "M", "F"] as const) {
    for (const row of c.orderedByGroup[group]) {
      if (row.hidden && row.code !== current) continue;
      out.push({ code: row.code, name: row.title });
    }
  }
  return out;
}

const GROUP_PREFIX: Record<Exclude<OrkStageGroup, "action">, string> = { P: "P", M: "M", F: "F" };

export function nextCustomStageCode(group: Exclude<OrkStageGroup, "action">, existingCodes: Iterable<string>): string {
  const prefix = GROUP_PREFIX[group];
  const used = new Set<string>();
  for (const code of existingCodes) {
    if (code.startsWith(prefix)) used.add(code);
  }
  for (let n = 1; n < 100; n += 1) {
    const candidate = `${prefix}${n}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new OrkValidationError("Не удалось назначить код этапа.");
}

export function assertValidDefaultAgent(code: string | null | undefined): void {
  const c = (code ?? "").trim();
  if (!c) throw new OrkValidationError("Укажите агента по умолчанию.");
  if (c === "category_expert") return;
  const known = new Set([
    "coordinator", "expert_mk", "expert_vh", "expert_hw", "expert_floor",
    "mechanics", "client_analyst", "deadline_control",
  ]);
  if (!known.has(c)) throw new OrkValidationError("Неизвестный код агента по умолчанию.");
}

async function loadStageRow(db: Db, code: string): Promise<OrkStageDbRow | null> {
  const r = await db.query<OrkStageDbRow>(
    `SELECT code, title, scale_short, stage_group, after_code, default_agent, hidden, is_base,
            created_at, updated_at, updated_by::text FROM ork_stages WHERE code = $1`,
    [code],
  );
  return r.rows[0] ?? null;
}

async function insertStageAudit(
  db: Db,
  actorUserId: string,
  target: string,
  before: unknown,
  after: unknown,
): Promise<void> {
  await db.query(
    `INSERT INTO ork_approval_rule_audit (actor_user_id, target, before, after)
     VALUES ($1::uuid, $2, $3::jsonb, $4::jsonb)`,
    [actorUserId, target, JSON.stringify(before ?? null), JSON.stringify(after ?? null)],
  );
}

export async function patchOrkStage(
  db: Db,
  actorUserId: string,
  code: string,
  body: {
    title?: string;
    scale_short?: string;
    default_agent?: string;
    hidden?: boolean;
  },
): Promise<void> {
  await ensureOrkStageCache(db);
  const prior = await loadStageRow(db, code);
  if (!prior) throw new OrkError(404, "NOT_FOUND", "Этап не найден.");
  const title = body.title !== undefined ? body.title.trim() : prior.title;
  const scaleShort = body.scale_short !== undefined ? body.scale_short.trim() : prior.scale_short;
  const defaultAgent = body.default_agent !== undefined ? body.default_agent.trim() : prior.default_agent;
  const hidden = body.hidden !== undefined ? Boolean(body.hidden) : prior.hidden;
  if (!title) throw new OrkValidationError("Название этапа обязательно.");
  if (title.length > 200) throw new OrkValidationError("Название слишком длинное.");
  if (scaleShort.length > 80) throw new OrkValidationError("Короткая подпись слишком длинная.");
  assertValidDefaultAgent(defaultAgent);
  await db.query(
    `UPDATE ork_stages SET title=$2, scale_short=$3, default_agent=$4, hidden=$5,
        updated_at=NOW(), updated_by=$6::uuid WHERE code=$1`,
    [code, title, scaleShort, defaultAgent, hidden, actorUserId],
  );
  await insertStageAudit(db, actorUserId, `stage:${code}`, prior, { title, scale_short: scaleShort, default_agent: defaultAgent, hidden });
  invalidateOrkStageCache();
  await refreshOrkStageCache(db);
}

export async function createOrkStage(
  db: Db,
  actorUserId: string,
  body: {
    title: string;
    scale_short: string;
    group: OrkStageGroup;
    after_code: string | null;
    default_agent: string;
  },
): Promise<{ code: string }> {
  await ensureOrkStageCache(db);
  if (body.group === "action") throw new OrkValidationError("Свои этапы можно добавить только в группы P, M или F.");
  const title = body.title.trim();
  const scaleShort = body.scale_short.trim();
  if (!title) throw new OrkValidationError("Название этапа обязательно.");
  assertValidDefaultAgent(body.default_agent);
  const all = await db.query<{ code: string; stage_group: string }>(`SELECT code, stage_group FROM ork_stages`);
  const code = nextCustomStageCode(body.group, all.rows.map((r) => r.code));
  let afterCode = body.after_code?.trim() || null;
  if (afterCode) {
    const after = all.rows.find((r) => r.code === afterCode);
    if (!after || after.stage_group !== body.group) {
      throw new OrkValidationError("Этап «после» должен быть из той же группы.");
    }
  }
  let client: PoolClient | null = null;
  if ("connect" in db) client = await (db as Pool).connect();
  const runDb: Db = client ?? db;
  try {
    if (client) await client.query("BEGIN");
    const successor = afterCode
      ? await runDb.query<{ code: string }>(`SELECT code FROM ork_stages WHERE after_code = $1`, [afterCode])
      : { rows: [] as Array<{ code: string }> };
    await runDb.query(
      `INSERT INTO ork_stages (code, title, scale_short, stage_group, after_code, default_agent, hidden, is_base, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,FALSE,FALSE,$7::uuid)`,
      [code, title, scaleShort, body.group, afterCode, body.default_agent.trim(), actorUserId],
    );
    for (const row of successor.rows) {
      await runDb.query(`UPDATE ork_stages SET after_code=$2, updated_at=NOW(), updated_by=$3::uuid WHERE code=$1`, [
        row.code,
        code,
        actorUserId,
      ]);
    }
    await insertStageAudit(runDb, actorUserId, `stage:${code}`, null, {
      code,
      title,
      scale_short: scaleShort,
      group: body.group,
      after_code: afterCode,
      default_agent: body.default_agent,
    });
    if (client) await client.query("COMMIT");
  } catch (e) {
    if (client) await client.query("ROLLBACK");
    throw e;
  } finally {
    client?.release();
  }
  invalidateOrkStageCache();
  await refreshOrkStageCache(db);
  return { code };
}

export async function deleteOrkStage(db: Db, actorUserId: string, code: string): Promise<void> {
  await ensureOrkStageCache(db);
  const prior = await loadStageRow(db, code);
  if (!prior) throw new OrkError(404, "NOT_FOUND", "Этап не найден.");
  if (prior.is_base) throw new OrkError(409, "FORBIDDEN", "Базовый этап удалить нельзя.");
  let client: PoolClient | null = null;
  if ("connect" in db) client = await (db as Pool).connect();
  const runDb: Db = client ?? db;
  try {
    if (client) await client.query("BEGIN");
    const successors = await runDb.query<{ code: string }>(`SELECT code FROM ork_stages WHERE after_code = $1`, [code]);
    for (const row of successors.rows) {
      await runDb.query(`UPDATE ork_stages SET after_code=$2, updated_at=NOW(), updated_by=$3::uuid WHERE code=$1`, [
        row.code,
        prior.after_code,
        actorUserId,
      ]);
    }
    await runDb.query(`DELETE FROM ork_stages WHERE code=$1`, [code]);
    await insertStageAudit(runDb, actorUserId, `stage:${code}`, prior, { deleted: true });
    if (client) await client.query("COMMIT");
  } catch (e) {
    if (client) await client.query("ROLLBACK");
    throw e;
  } finally {
    client?.release();
  }
  invalidateOrkStageCache();
  await refreshOrkStageCache(db);
}

export function isOrkStageHidden(code: string): boolean {
  if (!cache) return false;
  return Boolean(cache.catalog[code]?.hidden);
}