import crypto from "crypto";
import { MCP_TOKEN_PREFIX, MCP_TOKEN_RAW_BYTES } from "./constants";

export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

export function hashMcpToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateMcpToken(): string {
  const raw = crypto.randomBytes(MCP_TOKEN_RAW_BYTES).toString("base64url");
  return `${MCP_TOKEN_PREFIX}${raw}`;
}