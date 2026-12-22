import { loadBitrix24Config } from "../bitrix24/config";
import { OrkError } from "./errors";

function portalHost(): string | null {
  void loadBitrix24Config();
  const raw = process.env.BITRIX24_PORTAL_PUBLIC_URL?.trim() || "";
  if (!raw) return null;
  try {
    const url = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

export function assertClaimChatB24Link(
  link: string | null | undefined,
  opts?: { b24TaskId?: number | null },
): string | null {
  if (link === undefined || link === null) return null;
  const trimmed = String(link).trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new OrkError(422, "VALIDATION_ERROR", "Некорректная ссылка b24_link.");
  }
  if (url.protocol !== "https:") {
    throw new OrkError(422, "VALIDATION_ERROR", "Ссылка b24_link должна быть https.");
  }
  const host = portalHost();
  if (!host || url.host.toLowerCase() !== host) {
    throw new OrkError(422, "VALIDATION_ERROR", "Ссылка должна вести на портал задачи Битрикс24.");
  }
  if (opts?.b24TaskId != null && opts.b24TaskId > 0) {
    const want = String(opts.b24TaskId);
    const match = /\/tasks\/task\/view\/(\d+)/i.exec(url.pathname);
    if (!match || match[1] !== want) {
      throw new OrkError(422, "VALIDATION_ERROR", "Ссылка должна открывать задачу этой рекламации в Битрикс24.");
    }
  }
  return trimmed;
}