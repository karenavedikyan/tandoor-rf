import type { Response } from "express";
import type { Pool } from "pg";
import { executePinnedHttpsRequest } from "../../bitrix24/pinned-request";
import { resolvePortalAddressesSafely } from "../../bitrix24/dns-resolve";
import { OperationDeadline } from "../../bitrix24/deadline";
import { loadedBitrixConfig, orkB24CallWithRetries, orkB24PinnedRequestForDownloads } from "./b24-read";
import { listClaimStoredB24AttachmentFileIds } from "./comments";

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

const EXTENSION_TO_MIME: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
};

function fileNameExtension(fileName: string): string {
  const base = fileName.trim();
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

/** MIME from allowed file name extension, or null if unknown / not on the allow list. */
export function mimeFromB24FileName(fileName: string): string | null {
  const ext = fileNameExtension(fileName);
  if (!ext) return null;
  const mime = EXTENSION_TO_MIME[ext];
  if (!mime || !isAllowedB24FileMime(mime)) return null;
  return mime;
}

/** Prefer B24 CONTENT_TYPE; fall back to file name when missing or generic octet-stream. */
export function resolveB24DownloadMime(contentType: unknown, fileName: string): string | null {
  const raw = typeof contentType === "string" ? contentType : "";
  let mime = raw.split(";")[0]!.trim().toLowerCase();
  if (!mime || mime === "application/octet-stream") {
    const fromName = mimeFromB24FileName(fileName);
    if (!fromName) return null;
    mime = fromName;
  }
  if (!isAllowedB24FileMime(mime)) return null;
  return mime;
}

/** True when buffer content clearly does not match the declared downloadable MIME. */
export function b24FileContentMimeMismatch(mime: string, buf: Buffer): boolean {
  const m = mime.toLowerCase().split(";")[0]!.trim();
  switch (m) {
    case "application/pdf":
      return buf.length < 4 || !buf.subarray(0, 4).equals(Buffer.from("%PDF"));
    case "image/jpeg":
      return buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff;
    case "image/png":
      return (
        buf.length < 8 ||
        !buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      );
    case "image/gif": {
      if (buf.length < 6) return true;
      const sig = buf.subarray(0, 6).toString("ascii");
      return sig !== "GIF87a" && sig !== "GIF89a";
    }
    case "image/webp":
      return buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP";
    default:
      return false;
  }
}

export async function assertB24FileLinkedToTask(
  pool: Pool,
  taskId: number,
  fileId: string,
): Promise<{ ok: true; claimId: string } | { ok: false; status: 404 }> {
  const claim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
  if (!claim.rows[0]) return { ok: false, status: 404 };
  const ids = await listClaimStoredB24AttachmentFileIds(pool, claim.rows[0].id);
  if (ids.has(fileId)) return { ok: true, claimId: claim.rows[0].id };
  const stored = await pool.query(
    `SELECT 1 FROM ork_claim_attachments WHERE claim_id = $1::uuid AND b24_file_id = $2::bigint LIMIT 1`,
    [claim.rows[0].id, fileId],
  );
  if (!stored.rows[0]) return { ok: false, status: 404 };
  return { ok: true, claimId: claim.rows[0].id };
}

export async function streamB24FileToResponse(
  res: Response,
  fileId: string,
): Promise<{ status: number; code?: string }> {
  const fileRes = await orkB24CallWithRetries("disk.file.get", { id: fileId });
  if (!fileRes.ok) return { status: 502, code: "B24_UNAVAILABLE" };
  const f = fileRes.result as Record<string, unknown>;
  const name = String(readField(f, ["NAME", "name"]) ?? "file");
  const mime = resolveB24DownloadMime(readField(f, ["CONTENT_TYPE", "contentType"]), name);
  if (!mime) return { status: 415, code: "UNSUPPORTED_MEDIA" };
  const size = Number(readField(f, ["SIZE", "size"]) ?? 0);
  if (Number.isFinite(size) && size > B24_FILE_MAX_BYTES) return { status: 413, code: "FILE_TOO_LARGE" };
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
  if (b24FileContentMimeMismatch(mime, buf)) return { status: 415, code: "UNSUPPORTED_MEDIA" };

  res.setHeader("Content-Type", mime);
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.status(200).send(buf);
  return { status: 200 };
}