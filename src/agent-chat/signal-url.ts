import { assertAllowedPortalHostname } from "../bitrix24/portal-host";
import { AgentChatValidationError } from "./validate";

function allowHttpInTest(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === "test";
}

/** Validates HTTPS signal URL (HTTP only in test). Throws AgentChatValidationError. */
export function parseAgentSignalWebhookUrl(raw: unknown, env: NodeJS.ProcessEnv = process.env): string {
  if (raw === undefined || raw === null) {
    throw new AgentChatValidationError("Укажите адрес сигнала.");
  }
  const trimmed = String(raw).trim();
  if (!trimmed) throw new AgentChatValidationError("Укажите адрес сигнала.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AgentChatValidationError("Укажите корректный HTTPS-адрес сигнала.");
  }
  if (url.username || url.password) {
    throw new AgentChatValidationError("Логин и пароль в адресе сигнала не допускаются.");
  }
  if (url.protocol === "https:") {
    try {
      assertAllowedPortalHostname(url.hostname);
    } catch {
      throw new AgentChatValidationError("Этот адрес сигнала не допускается.");
    }
    return url.toString();
  }
  if (url.protocol === "http:" && allowHttpInTest(env)) {
    return url.toString();
  }
  throw new AgentChatValidationError("Адрес сигнала должен начинаться с https://.");
}