import { buildTaskPortalUrl } from "../../bitrix24/tasks/portal-url";
import { loadedBitrixConfig, orkB24Call, orkB24CallWithRetries, notifyB24ReadFailure } from "./b24-read";
import type { OrkB24CallOptions } from "./b24-read";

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
  parentId: number | null;
  title: string;
  responsibleId: number | null;
  accompliceIds: number[];
  auditorIds: number[];
  createdAt: string | null;
  b24Url: string | null;
  description: string;
  createdById: number | null;
  createdByName: string;
  crm: unknown;
  attachments: import("../agent-event-types").ClaimB24CommentAttachment[];
};

export function taskRecord(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const top = result as Record<string, unknown>;
  const task = top.task ?? top.TASK ?? top;
  if (!task || typeof task !== "object") return null;
  return task as Record<string, unknown>;
}

function parseParentTaskId(record: Record<string, unknown>): number | null {
  const raw = readField(record, ["parentId", "PARENT_ID", "parent_id"]);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseResponsible(record: Record<string, unknown>): number | null {
  const raw = readField(record, ["responsibleId", "RESPONSIBLE_ID", "responsible_id"]);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseUserIdList(record: Record<string, unknown>, keys: string[]): number[] {
  const raw = readField(record, keys);
  if (!raw || typeof raw !== "object") return [];
  return Object.values(raw as Record<string, unknown>)
    .map((v) => Number(String(v).trim()))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

/** Coordinator takes part in the task: responsible, co-executor or observer (task author does not count). */
export function isCoordinatorInTask(task: FetchedB24Task, coordId: number): boolean {
  return task.responsibleId === coordId || task.accompliceIds.includes(coordId) || task.auditorIds.includes(coordId);
}

function descriptionFromRecord(record: Record<string, unknown>): string {
  const descRaw = readField(record, ["description", "DESCRIPTION"]);
  return typeof descRaw === "string" ? descRaw : String(descRaw ?? "");
}

function buildTaskFromRecord(taskId: number, record: Record<string, unknown>): FetchedB24Task {
  const titleRaw = readField(record, ["title", "TITLE"]);
  const title = typeof titleRaw === "string" ? titleRaw.trim() : String(titleRaw ?? "").trim();
  const parentId = parseParentTaskId(record);
  const responsibleId = parseResponsible(record);
  const createdRaw = readField(record, ["createdDate", "CREATED_DATE"]);
  const createdAt = typeof createdRaw === "string" ? createdRaw : null;
  const config = loadedBitrixConfig();
  const portalPublic = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() ?? null;
  const b24Url =
    config && responsibleId
      ? buildTaskPortalUrl(config.portalHost, portalPublic, String(taskId), String(responsibleId))
      : null;
  return {
    taskId,
    parentId,
    title,
    responsibleId,
    accompliceIds: parseUserIdList(record, ["accomplices", "ACCOMPLICES"]),
    auditorIds: parseUserIdList(record, ["auditors", "AUDITORS"]),
    createdAt,
    b24Url,
    description: descriptionFromRecord(record),
    createdById: null,
    createdByName: "",
    crm: null,
    attachments: [],
  };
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

async function loadTaskExtraFields(
  db: Db,
  taskId: number,
  record: Record<string, unknown>,
  claimId: string | null | undefined,
  failureMode: FetchB24TaskFailureMode,
): Promise<Pick<FetchedB24Task, "description" | "createdById" | "createdByName" | "crm" | "attachments">> {
  try {
    const { fetchB24TaskExtraFields } = await import("./task-attachments");
    return await fetchB24TaskExtraFields(db, taskId, record);
  } catch {
    if (failureMode === "audit_only") {
      await writeOrkAudit(db, {
        channel: "lk",
        action: "b24.read_failed",
        target: String(taskId),
        details: { code: "EXTRA_FIELDS", action: "tasks.task.get.extra" },
      });
    } else {
      await notifyB24ReadFailure(db, { action: "tasks.task.get.extra", taskId, claimId }, "EXTRA_FIELDS");
    }
    return {
      description: descriptionFromRecord(record),
      createdById: null,
      createdByName: "",
      crm: null,
      attachments: [],
    };
  }
}

export async function fetchB24Task(
  db: Db,
  taskId: number,
  claimId?: string | null,
  opts?: {
    failureMode?: FetchB24TaskFailureMode;
    singleAttempt?: boolean;
    transportMaxAttempts?: number;
    intakeCoordinatorId?: number;
  },
): Promise<FetchedB24Task | null> {
  const failureMode = opts?.failureMode ?? "notify";
  const transportMaxAttempts =
    opts?.transportMaxAttempts ?? (opts?.singleAttempt ? 1 : undefined);
  const callOpts: OrkB24CallOptions | undefined =
    transportMaxAttempts !== undefined ? { maxAttempts: transportMaxAttempts } : undefined;
  const b24Call = opts?.singleAttempt
    ? (method: "tasks.task.get", body: Record<string, unknown>) => orkB24Call(method, body, callOpts)
    : (method: "tasks.task.get", body: Record<string, unknown>) => orkB24CallWithRetries(method, body);

  const res = await b24Call("tasks.task.get", {
    taskId,
    select: [
      "ID",
      "PARENT_ID",
      "TITLE",
      "RESPONSIBLE_ID",
      "ACCOMPLICES",
      "AUDITORS",
      "CREATED_DATE",
      "DESCRIPTION",
      "CREATED_BY",
      "UF_CRM_TASK",
      "UF_TASK_WEBDAV_FILES",
    ],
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

  const base = buildTaskFromRecord(taskId, record);
  const coordId = opts?.intakeCoordinatorId;
  if (coordId !== undefined && !isCoordinatorInTask(base, coordId)) {
    return base;
  }

  const extra = await loadTaskExtraFields(db, taskId, record, claimId, failureMode);
  return { ...base, ...extra };
}