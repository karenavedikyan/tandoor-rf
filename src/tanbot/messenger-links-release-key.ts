import { createHmac, timingSafeEqual } from "node:crypto";
import type { MessengerChannel } from "./messenger-accounts";

function releaseKeyPepper(): string {
  return process.env.TT_OTP_PEPPER?.trim() || "dev-messenger-links-release-pepper";
}

export function encodeMessengerLinkReleaseKey(input: {
  channel: MessengerChannel;
  isPrimary: boolean;
  messengerUserId: string;
}): string {
  const body = Buffer.from(
    `${input.channel}:${input.isPrimary ? "p" : "a"}:${input.messengerUserId}`,
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", releaseKeyPepper()).update(`ml:${body}`).digest("base64url");
  return `${body}.${sig}`;
}

export function decodeMessengerLinkReleaseKey(
  key: string,
): { channel: MessengerChannel; isPrimary: boolean; messengerUserId: string } | null {
  const trimmed = key.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = trimmed.slice(0, dot);
  const sig = trimmed.slice(dot + 1);
  const expected = createHmac("sha256", releaseKeyPepper()).update(`ml:${body}`).digest("base64url");
  try {
    const sigBuf = Buffer.from(sig, "utf8");
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return null;
  } catch {
    return null;
  }
  let decoded = "";
  try {
    decoded = Buffer.from(body, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const match = /^((?:max)|(?:telegram)):(p|a):([1-9]\d{0,18})$/.exec(decoded);
  if (!match) return null;
  return { channel: match[1] as MessengerChannel, isPrimary: match[2] === "p", messengerUserId: match[3]! };
}