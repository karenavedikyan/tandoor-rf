import type { Response } from "express";
import type { Pool } from "pg";
import { executePinnedHttpsRequest } from "../../bitrix24/pinned-request";
import { resolvePortalAddressesSafely } from "../../bitrix24/dns-resolve";
import { OperationDeadline } from "../../bitrix24/deadline";
import { loadedBitrixConfig, orkB24CallWithRetries, orkB24PinnedRequestForDownloads } from "./b24-read";
import { listTaskCommentAttachmentFileIds } from "./comments";

export const B24_FILE_MAX_BYTES = 20 * 1024 * 1024;

const ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
]);

function readField(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (key in record) return record[key];
    const lower = key.toLowerCase();
    if (lower in record) return record[lower];
  }
  return undefined;
}

export function isAllowedB24FileMime(mime: string): boolean {
  const m = mime.toLowerCase().split(";")[0]!.trim();
  if (m === "image/svg+xml") return false;
  return ALLOWED_MIME.has(m);
}

export async function assertB24FileLinkedToTask(
  pool: Pool,
  taskId: number,
  fileId: string,
): Promise<{ ok: true; claimId: string } | { ok: false; status: 404 }> {
  const claim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
  if (!claim.rows[0]) return { ok: false, status: 404 };
  const ids = await listTaskCommentAttachmentFileIds(taskId, claim.rows[0].id, pool);
  if (!ids.has(fileId)) return { ok: false, status: 404 };
  return { ok: true, claimId: claim.rows[0].id };
}

export async function streamB24FileToResponse(
  res: Response,
  fileId: string,
): Promise<{ status: number; code?: string }> {
  const fileRes = await orkB24CallWithRetries("disk.file.get", { id: fileId });
  if (!fileRes.ok) return { status: 502, code: "B24_UNAVAILABLE" };
  const f = fileRes.result as Record<string, unknown>;
  const mime = String(readField(f, ["CONTENT_TYPE", "contentType"]) ?? "application/octet-stream").split(";")[0]!.trim();
  if (!isAllowedB24FileMime(mime)) return { status: 415, code: "UNSUPPORTED_MEDIA" };
  const size = Number(readField(f, ["SIZE", "size"]) ?? 0);
  if (Number.isFinite(size) && size > B24_FILE_MAX_BYTES) return { status: 413, code: "FILE_TOO_LARGE" };
  const name = String(readField(f, ["NAME", "name"]) ?? "file");
  const downloadUrl = readField(f, ["DOWNLOAD_URL", "downloadUrl"]);
  if (typeof downloadUrl !== "string" || !downloadUrl.trim()) return { status: 502, code: "B24_UNAVAILABLE" };

  const config = loadedBitrixConfig();
  if (!config) return { status: 503, code: "B24_DISABLED" };

  const deadline = OperationDeadline.fromDuration(config.maxTotalDurationMs);
  const pinned = await resolvePortalAddressesSafely(config.portalHost, deadline);
  const pinnedRequest = orkB24PinnedRequestForDownloads() ?? executePinnedHttpsRequest;

  const streamResult = await pinnedRequest({
    url: new URL(downloadUrl),
    pinned,
    method: "GET",
    headers: { Accept: "*/*" },
    body: "",
    timeoutMs: Math.min(config.requestTimeoutMs, deadline.remainingMs()),
    maxResponseBytes: B24_FILE_MAX_BYTES + 1024,
    signal: undefined,
    responseBody: "binary",
  });

  if (!streamResult.statusCode || streamResult.statusCode < 200 || streamResult.statusCode >= 300) {
    return { status: 502, code: "B24_UNAVAILABLE" };
  }
  const buf = streamResult.bodyBuffer ?? Buffer.from(streamResult.body, "utf8");
  if (buf.length > B24_FILE_MAX_BYTES) return { status: 413, code: "FILE_TOO_LARGE" };

  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.status(200).send(buf);
  return { status: 200 };
}