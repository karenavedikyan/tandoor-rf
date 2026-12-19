import { buildTaskPortalUrl } from "../bitrix24/tasks/portal-url";
import { toMskShort } from "../ork/format";
import { loadedBitrixConfig, orkB24CallWithRetries } from "../ork/b24-events/b24-read";

export function buildReviewTaskPortalUrl(taskId: number, responsibleB24Id: number | null): string | null {
  if (!responsibleB24Id || !Number.isFinite(responsibleB24Id)) return null;
  const config = loadedBitrixConfig();
  if (!config) return null;
  const portalPublic = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() ?? null;
  return buildTaskPortalUrl(config.portalHost, portalPublic, String(taskId), String(responsibleB24Id));
}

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

function taskRecord(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const top = result as Record<string, unknown>;
  const task = top.task ?? top.TASK ?? top;
  if (!task || typeof task !== "object") return null;
  return task as Record<string, unknown>;
}

function stripTaskMarkup(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n")
    .replace(/<\/?p[^>]*>/gi, "\n")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\[(\/)?(b|i|u|s|code|url|video|img|list|table|tr|td|th|quote)(=[^\]]*)?\]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseUserId(record: Record<string, unknown>, keys: string[]): number | null {
  const raw = readField(record, keys);
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(String(raw).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export type AdminB24TaskDetail = {
  title: string | null;
  responsibleId: number | null;
  responsibleName: string | null;
  descriptionPlain: string | null;
  creatorName: string | null;
  deadlineLabel: string | null;
  attachmentsCount: number | null;
  b24Loaded: boolean;
};

async function fetchB24UserDisplayName(userId: number): Promise<string | null> {
  const userRes = await orkB24CallWithRetries("user.get", { id: userId });
  if (!userRes.ok || !userRes.result) return null;
  const users = Array.isArray(userRes.result) ? userRes.result : [userRes.result];
  const u = users[0] as Record<string, unknown> | undefined;
  if (!u) return null;
  const name = [u.LAST_NAME, u.NAME, u.SECOND_NAME].filter((x) => typeof x === "string" && x.trim()).join(" ").trim();
  return name || (typeof u.NAME === "string" && u.NAME.trim() ? u.NAME.trim() : null);
}

export async function fetchAdminB24TaskDetail(taskId: number): Promise<AdminB24TaskDetail> {
  const res = await orkB24CallWithRetries("tasks.task.get", {
    taskId,
    select: ["ID", "TITLE", "DESCRIPTION", "CREATED_BY", "DEADLINE", "RESPONSIBLE_ID", "UF_TASK_WEBDAV_FILES"],
  });
  if (!res.ok) {
    return {
      title: null,
      responsibleId: null,
      responsibleName: null,
      descriptionPlain: null,
      creatorName: null,
      deadlineLabel: null,
      attachmentsCount: null,
      b24Loaded: false,
    };
  }
  const record = taskRecord(res.result);
  if (!record) {
    return {
      title: null,
      responsibleId: null,
      responsibleName: null,
      descriptionPlain: null,
      creatorName: null,
      deadlineLabel: null,
      attachmentsCount: null,
      b24Loaded: false,
    };
  }

  const titleRaw = readField(record, ["title", "TITLE"]);
  const titleParsed =
    typeof titleRaw === "string" ? titleRaw.trim() : String(titleRaw ?? "").trim() || null;

  const responsibleId = parseUserId(record, ["responsibleId", "RESPONSIBLE_ID", "responsible_id"]);
  const responsibleName = responsibleId ? await fetchB24UserDisplayName(responsibleId) : null;

  const descRaw = readField(record, ["description", "DESCRIPTION"]);
  let descriptionPlain: string | null = null;
  if (typeof descRaw === "string" && descRaw.trim()) {
    const plain = stripTaskMarkup(descRaw);
    descriptionPlain = plain.length > 1500 ? `${plain.slice(0, 1500)}…` : plain;
  }

  const createdBy = parseUserId(record, ["createdBy", "CREATED_BY", "created_by"]);
  const creatorName = createdBy ? await fetchB24UserDisplayName(createdBy) : null;

  const deadlineRaw = readField(record, ["deadline", "DEADLINE"]);
  let deadlineLabel: string | null = null;
  if (typeof deadlineRaw === "string" && deadlineRaw.trim()) {
    const d = new Date(deadlineRaw);
    deadlineLabel = Number.isNaN(d.getTime()) ? null : toMskShort(d);
  }

  let attachmentsCount: number | null = null;
  const filesRaw = readField(record, ["ufTaskWebdavFiles", "UF_TASK_WEBDAV_FILES", "ufTaskFileIds", "UF_TASK_FILE_IDS"]);
  if (Array.isArray(filesRaw)) {
    attachmentsCount = filesRaw.length;
  } else if (filesRaw && typeof filesRaw === "object") {
    attachmentsCount = Object.keys(filesRaw as Record<string, unknown>).length;
  }

  return {
    title: titleParsed,
    responsibleId,
    responsibleName,
    descriptionPlain,
    creatorName,
    deadlineLabel,
    attachmentsCount,
    b24Loaded: true,
  };
}