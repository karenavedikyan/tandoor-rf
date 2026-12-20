import crypto from "node:crypto";

export function generateAgentApiKey(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashAgentApiKey(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

export function apiKeyHashesMatch(storedHex: string, key: string): boolean {
  const a = Buffer.from(storedHex, "hex");
  const b = Buffer.from(hashAgentApiKey(key), "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}