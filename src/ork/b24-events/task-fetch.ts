import { buildTaskPortalUrl } from "../../bitrix24/tasks/portal-url";
import { loadedBitrixConfig, orkB24Call, orkB24CallWithRetries, notifyB24ReadFailure } from "./b24-read";

function readField(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record) return record[key];
    const lower = key.toLowerCase();
    if (lower in record) return record[lower];
    const upper = key.toUpperCase();
    if (upper in record) return record[upper];
  }
  return undefined;
}
import type { Pool, PoolClient } from "pg";
import { writeOrkAudit } from "../audit";

type Db = Pool | PoolClient;

export type FetchB24TaskFailureMode = "notify" | "audit_only";

export type FetchedB24Task = {
  taskId: number;
  title: string;
  responsibleId: number | null;
  createdAt: string | null;
  b24Url: string | null;
  description: string;
  createdById: number | null;
  createdByName: string;
  crm: unknown;
  attachments: import("../agent-event-types").ClaimB24CommentAttachment[];
};

function taskRecord(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const top = result as Record<string, unknown>;
  const task = top.task ?? top.TASK ?? top;
  if (!task || typeof task !== "object") return null;
  return task as Record<string, unknown>;
}

function parseResponsible(record: Record<string, unknown>): number | null {
  const raw = readField(record, ["responsibleId", "RESPONSIBLE_ID", "responsible_id"]);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function reportTaskGetFailure(
  db: Db,
  taskId: number,
  claimId: string | null | undefined,
  code: string,
  failureMode: FetchB24TaskFailureMode,
): Promise<void> {
  if (failureMode === "audit_only") {
    await writeOrkAudit(db, {
      channel: "lk",
      action: "b24.read_failed",
      target: String(taskId),
      details: { code, action: "tasks.task.get" },
    });
    return;
  }
  await notifyB24ReadFailure(db, { action: "tasks.task.get", taskId, claimId }, code);
}

export async function fetchB24Task(
  db: Db,
  taskId: number,
  claimId?: string | null,
  opts?: { failureMode?: FetchB24TaskFailureMode; singleAttempt?: boolean },
): Promise<FetchedB24Task | null> {
  const failureMode = opts?.failureMode ?? "notify";
  const b24Call = opts?.singleAttempt ? orkB24Call : orkB24CallWithRetries;
  const res = await b24Call("tasks.task.get", {
    taskId,
    select: ["ID", "TITLE", "RESPONSIBLE_ID", "CREATED_DATE", "DESCRIPTION", "CREATED_BY", "UF_CRM_TASK", "UF_TASK_WEBDAV_FILES"],
  });
  if (!res.ok) {
    await reportTaskGetFailure(db, taskId, claimId, res.code, failureMode);
    return null;
  }
  const record = taskRecord(res.result);
  if (!record) {
    await reportTaskGetFailure(db, taskId, claimId, "INVALID_ENVELOPE", failureMode);
    return null;
  }
  const titleRaw = readField(record, ["title", "TITLE"]);
  const title = typeof titleRaw === "string" ? titleRaw.trim() : String(titleRaw ?? "").trim();
  const responsibleId = parseResponsible(record);
  const createdRaw = readField(record, ["createdDate", "CREATED_DATE"]);
  const createdAt = typeof createdRaw === "string" ? createdRaw : null;
  const config = loadedBitrixConfig();
  const portalPublic = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() ?? null;
  const b24Url =
    config && responsibleId
      ? buildTaskPortalUrl(config.portalHost, portalPublic, String(taskId), String(responsibleId))
      : null;
  let description = "";
  let createdById: number | null = null;
  let createdByName = "";
  let crm: unknown = null;
  let attachments: FetchedB24Task["attachments"] = [];
  try {
    const { fetchB24TaskExtraFields } = await import("./task-attachments");
    const extra = await fetchB24TaskExtraFields(db, taskId, record);
    description = extra.description;
    createdById = extra.createdById;
    createdByName = extra.createdByName;
    crm = extra.crm;
    attachments = extra.attachments;
  } catch {
    await notifyB24ReadFailure(db, { action: "tasks.task.get.extra", taskId, claimId }, "EXTRA_FIELDS");
  }
  return { taskId, title, responsibleId, createdAt, b24Url, description, createdById, createdByName, crm, attachments };
}