import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MessengerChannel } from "./messenger-accounts";

const ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MIN_SECRET_LENGTH = 16;

function nonProductionFallbackSecret(): string {
  if (process.env.NODE_ENV === "test") {
    return "test-handoff-pepper-fixed";
  }
  return "local-dev-handoff-pepper-not-for-prod";
}

function resolveReleaseSecretRaw(): string | null {
  const dedicated = process.env.MESSENGER_LINKS_RELEASE_SECRET?.trim();
  if (dedicated) return dedicated;
  const pepper = process.env.TT_OTP_PEPPER?.trim();
  if (pepper) return pepper;
  if (process.env.NODE_ENV === "production") return null;
  return nonProductionFallbackSecret();
}

function releaseKeyMaterial(): Buffer | null {
  const secret = resolveReleaseSecretRaw();
  if (!secret) return null;
  if (process.env.NODE_ENV === "production" && secret.length < MIN_SECRET_LENGTH) {
    return null;
  }
  return createHash("sha256").update(`messenger-links-release:v1:${secret}`, "utf8").digest();
}

export function messengerLinksReleaseKeysAvailable(): boolean {
  return releaseKeyMaterial() !== null;
}

function requireReleaseKeyMaterial(): Buffer {
  const key = releaseKeyMaterial();
  if (!key) {
    throw Object.assign(new Error("Ключи освобождения не настроены."), { http: 503 });
  }
  return key;
}

const MESSENGER_ID_RE = /^[1-9]\d{0,18}$/;

export function encodeMessengerLinkReleaseKey(input: {
  channel: MessengerChannel;
  messengerUserId: string;
}): string {
  if (!MESSENGER_ID_RE.test(input.messengerUserId)) {
    throw Object.assign(new Error("Некорректный аккаунт."), { http: 409 });
  }
  const key = requireReleaseKeyMaterial();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  const plaintext = Buffer.from(`${input.channel}\0${input.messengerUserId}`, "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, ciphertext, tag]).toString("base64url");
}

export function decodeMessengerLinkReleaseKey(
  token: string,
): { channel: MessengerChannel; messengerUserId: string } | null {
  const key = releaseKeyMaterial();
  if (!key) return null;
  let raw: Buffer;
  try {
    raw = Buffer.from(token.trim(), "base64url");
  } catch {
    return null;
  }
  if (raw.length < IV_BYTES + TAG_BYTES + 1) return null;
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const sep = plain.indexOf("\0");
    if (sep <= 0) return null;
    const channel = plain.slice(0, sep);
    const messengerUserId = plain.slice(sep + 1);
    if (channel !== "max" && channel !== "telegram") return null;
    if (!MESSENGER_ID_RE.test(messengerUserId)) return null;
    return { channel, messengerUserId };
  } catch {
    return null;
  }
}

/** Regression guard: release tokens must not contain decimal messenger IDs in plaintext. */
export function releaseTokenLooksOpaque(token: string): boolean {
  const trimmed = token.trim();
  return trimmed.length >= 32 && /^[A-Za-z0-9_-]+$/.test(trimmed) && !trimmed.includes(".");
}

export function releaseTokensEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a.trim(), "utf8");
  const bb = Buffer.from(b.trim(), "utf8");
  if (ab.length !== bb.length) return false;
  try {
    return timingSafeEqual(ab, bb);
  } catch {
    return false;
  }
}