import type { Pool, PoolClient } from "pg";
import { ORK_EXPERT_CATEGORY_CODES } from "./format";
import { orkAgentTitleLooksLikeStage, type AgentTitleRow } from "./stage-catalog";
import { OrkError } from "./errors";
import { isKnownOrkAgentZoneStageCode, isOrkStageCacheLoaded } from "./stage-registry";
import { OrkValidationError } from "./validate";

type Db = Pool | PoolClient;

export const ORK_AGENT_ZONE_STAGE_CODES = [
  "P1", "P2", "P3", "P4", "P5", "P6", "P7",
  "M1", "M2", "M3", "M4", "M5",
  "F1", "F2", "F3", "F4", "F5",
] as const;

const ZONE_STAGE_SET = new Set<string>(ORK_AGENT_ZONE_STAGE_CODES);

function isAgentZoneStageCode(code: string): boolean {
  if (isOrkStageCacheLoaded()) return isKnownOrkAgentZoneStageCode(code);
  return ZONE_STAGE_SET.has(code);
}
const ZONE_CATEGORY_SET = new Set<string>(ORK_EXPERT_CATEGORY_CODES);

export type AgentCatalogItem = {
  code: string;
  section: string;
  title: string;
  responsibility: string;
  sort_order: number;
  active: boolean;
  stages?: string[];
  categories?: string[];
};

export function parseAgentZoneStages(raw: unknown, fieldPath: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new OrkValidationError(`${fieldPath}: ожидается массив кодов этапов.`);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = String(raw[i] ?? "").trim();
    if (!code) continue;
    if (!isAgentZoneStageCode(code)) throw new OrkValidationError(`${fieldPath}[${i}]: неизвестный этап ${code}.`);
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

export function parseAgentZoneCategories(raw: unknown, fieldPath: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new OrkValidationError(`${fieldPath}: ожидается массив категорий.`);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const code = String(raw[i] ?? "").trim().toUpperCase();
    if (!code) continue;
    if (!ZONE_CATEGORY_SET.has(code)) throw new OrkValidationError(`${fieldPath}[${i}]: неизвестная категория ${code}.`);
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

export async function syncAgentCatalog(db: Db, items: AgentCatalogItem[]): Promise<{ created: number; deactivated: number }> {
  if (!items.length) throw new OrkError(422, "VALIDATION_ERROR", "Список агентов пуст.");
  const codes = items.map((i) => i.code);
  let created = 0;
  for (const item of items) {
    if (orkAgentTitleLooksLikeStage(item.title)) {
      console.warn(`[ork] agents.sync: agent title looks like a stage name (code=${item.code})`);
    }
    const stages = item.stages ?? [];
    const categories = item.categories ?? [];
    const r = await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, stages, categories, last_seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (code) DO UPDATE SET
         section = CASE WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.section ELSE EXCLUDED.section END,
         title = CASE WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.title ELSE EXCLUDED.title END,
         responsibility = CASE WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.responsibility ELSE EXCLUDED.responsibility END,
         sort_order = CASE WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.sort_order ELSE EXCLUDED.sort_order END,
         active = CASE WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.active ELSE TRUE END,
         stages = CASE
           WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.stages
           WHEN $9::boolean THEN EXCLUDED.stages
           ELSE ork_agents.stages
         END,
         categories = CASE
           WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.categories
           WHEN $10::boolean THEN EXCLUDED.categories
           ELSE ork_agents.categories
         END,
         last_seen_at = NOW(),
         updated_at = NOW()
       RETURNING (xmax = 0) AS inserted`,
      [
        item.code,
        item.section,
        item.title,
        item.responsibility,
        item.sort_order,
        item.active,
        stages,
        categories,
        item.stages !== undefined,
        item.categories !== undefined,
      ],
    );
    if (r.rows[0]?.inserted) created += 1;
  }
  const off = await db.query(
    `UPDATE ork_agents SET active = FALSE, updated_at = NOW()
      WHERE code <> ALL($1::text[]) AND active AND NOT ui_managed`,
    [codes],
  );
  return { created, deactivated: off.rowCount ?? 0 };
}

/** Title kept on UPSERT when incoming name is empty or equals the agent code. */
export function agentTitleAfterUpsert(incomingTitle: string, agentCode: string, existingTitle: string): string {
  const t = incomingTitle.trim();
  if (t && t !== agentCode) return t;
  return existingTitle.trim() || t || agentCode;
}

export async function loadOrkAgentTitleCatalog(db: Db): Promise<AgentTitleRow[]> {
  const r = await db.query<{ code: string; title: string }>(
    `SELECT code, title FROM ork_agents WHERE section = 'ork' AND active ORDER BY sort_order, code`,
  );
  return r.rows;
}

export async function ensureAgentKnown(db: Db, code: string, title?: string): Promise<void> {
  const incoming = title?.trim() || code;
  await db.query(
    `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, last_seen_at)
     VALUES ($1, 'ork', $2, '', 999, TRUE, NOW())
     ON CONFLICT (code) DO UPDATE SET
       title = CASE
         WHEN to_jsonb(ork_agents)->>'ui_managed' = 'true' THEN ork_agents.title
         WHEN EXCLUDED.title <> '' AND EXCLUDED.title IS DISTINCT FROM ork_agents.code THEN EXCLUDED.title
         ELSE ork_agents.title
       END,
       last_seen_at = NOW(),
       updated_at = NOW()`,
    [code, incoming],
  );
}