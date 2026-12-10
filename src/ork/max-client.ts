import { readBoundedResponseBody } from "../tanbot-telegram/bounded-body";
import { MAX_API_ORIGIN } from "../tanbot-max/config";
import { buildMaxInlineKeyboardAttachment, type MaxInlineButton } from "../tanbot-max/delivery-transport";
import { createMaxDispatcher, readMaxTlsCaBundle, wrapFetchWithMaxTls } from "../tanbot-max/tls-fetch";

/** Minimal MAX Bot API surface for the separate "ИИ-агент ОРК" bot. */
export type OrkMaxApi = {
  sendMessage(input: { userId: bigint; text: string; buttons?: MaxInlineButton[][] }): Promise<
    { ok: true; messageId: string | null; chatId: bigint | null } | { ok: false; code: string }
  >;
  editMessage(input: { messageId: string; text: string; buttons?: MaxInlineButton[][] }): Promise<{ ok: boolean; code?: string }>;
  answerCallback(input: { callbackId: string; notification: string }): Promise<{ ok: boolean; code?: string }>;
};

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 65_536;

function body(text: string, buttons?: MaxInlineButton[][]): Record<string, unknown> {
  // Explicit empty attachments removes an existing keyboard on edit.
  return { text, attachments: buttons?.length ? [buildMaxInlineKeyboardAttachment(buttons)] : [] };
}

export function createOrkMaxApi(token: string, fetchImpl: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env): OrkMaxApi {
  const fetchWithTls = wrapFetchWithMaxTls(fetchImpl, createMaxDispatcher(readMaxTlsCaBundle(env)));

  async function call(method: "POST" | "PUT", url: string, payload: unknown): Promise<{ ok: boolean; code?: string; json?: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchWithTls(url, {
        method,
        headers: { Authorization: token, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      });
      const read = await readBoundedResponseBody(response, MAX_RESPONSE_BYTES);
      if (!response.ok) return { ok: false, code: `HTTP_${response.status}` };
      let json: unknown = null;
      if (read.ok) {
        try {
          json = JSON.parse(read.text);
        } catch {
          json = null;
        }
      }
      if (json && typeof json === "object" && (json as { success?: unknown }).success === false) {
        return { ok: false, code: "API_ERROR" };
      }
      return { ok: true, json };
    } catch (error) {
      return { ok: false, code: error instanceof Error && error.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR" };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async sendMessage({ userId, text, buttons }) {
      const result = await call("POST", `${MAX_API_ORIGIN}/messages?user_id=${encodeURIComponent(userId.toString())}`, body(text, buttons));
      if (!result.ok) return { ok: false, code: result.code ?? "ERROR" };
      const message = (result.json as { message?: { body?: { mid?: unknown }; recipient?: { chat_id?: unknown } } } | null)?.message;
      const mid = typeof message?.body?.mid === "string" ? message.body.mid : null;
      const chat = message?.recipient?.chat_id;
      return { ok: true, messageId: mid, chatId: typeof chat === "number" && Number.isInteger(chat) ? BigInt(chat) : null };
    },
    async editMessage({ messageId, text, buttons }) {
      return call("PUT", `${MAX_API_ORIGIN}/messages?message_id=${encodeURIComponent(messageId)}`, body(text, buttons));
    },
    async answerCallback({ callbackId, notification }) {
      return call("POST", `${MAX_API_ORIGIN}/answers?callback_id=${encodeURIComponent(callbackId)}`, { notification });
    },
  };
}

let override: OrkMaxApi | null | undefined;

/** Tests inject a mock MAX; production builds the client from env. */
export function setOrkMaxApiForTests(api: OrkMaxApi | null | undefined): void {
  override = api;
}

export function resolveOrkMaxApi(config: { maxBotToken: string | null; maxDeliveryEnabled: boolean }): OrkMaxApi | null {
  if (override !== undefined) return override;
  if (!config.maxDeliveryEnabled || !config.maxBotToken) return null;
  return createOrkMaxApi(config.maxBotToken);
}
