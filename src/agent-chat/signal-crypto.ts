import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const AAD = Buffer.from("agent-chat-signal:v1", "utf8");

function deriveKey(env: NodeJS.ProcessEnv): Buffer | null {
  const raw = env.LK_ANALYST_CHAT_SECRET_KEY?.trim();
  if (!raw || raw.length < 16) return null;
  const asB64 = Buffer.from(raw, "base64");
  if (asB64.length === 32) return asB64;
  return createHash("sha256").update(raw, "utf8").digest();
}

export function isAgentChatSignalSecretConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return deriveKey(env) !== null;
}

export function missingAgentChatSignalSecretMessage(): string {
  return "Сигнал недоступен: на сервере не задан LK_ANALYST_CHAT_SECRET_KEY.";
}

export function encryptAgentChatSignalToken(plain: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = deriveKey(env);
  if (!key) throw new Error("MISSING_SECRET");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString("base64url")).join(".");
}

export function decryptAgentChatSignalToken(encrypted: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = deriveKey(env);
  if (!key) throw new Error("MISSING_SECRET");
  const parts = encrypted.split(".").map((p) => Buffer.from(p, "base64url"));
  if (parts.length !== 3 || parts[0].length !== 12 || parts[1].length !== 16) {
    throw new Error("INVALID_CIPHERTEXT");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, parts[0]);
  decipher.setAAD(AAD);
  decipher.setAuthTag(parts[1]);
  return Buffer.concat([decipher.update(parts[2]), decipher.final()]).toString("utf8");
}