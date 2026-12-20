export const ORK_CALLBACK_PAYLOAD = /^ork:(apr_[A-Za-z0-9]{8,40}):(ok|no|edit|skip)$/;
export const ORK_QUESTION_CALLBACK = /^orkq:(aq_[A-Za-z0-9]{8,40}):(o[1-4]|own)$/;

export function isOrkApprovalCallbackPayload(payload: string | null | undefined): boolean {
  return Boolean(payload && ORK_CALLBACK_PAYLOAD.test(payload.trim()));
}

export function isOrkAgentQuestionCallbackPayload(payload: string | null | undefined): boolean {
  return Boolean(payload && ORK_QUESTION_CALLBACK.test(payload.trim()));
}

type Update =
  | { type: "callback"; dedup: string; userId: bigint; callbackId: string; payload: string; channelUserId: bigint }
  | { type: "text"; dedup: string; userId: bigint; text: string }
  | { type: "ignored" };

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function posInt(v: unknown): bigint | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? BigInt(v) : null;
}

/** Parse MAX webhook body for ORK approval callbacks/messages. */
export function parseOrkMaxUpdate(raw: unknown): Update {
  const row = asObj(raw);
  if (!row || typeof row.update_type !== "string") return { type: "ignored" };
  const ts = typeof row.timestamp === "number" ? row.timestamp : 0;
  if (row.update_type === "message_callback") {
    const cb = asObj(row.callback);
    const user = asObj(cb?.user);
    const userId = posInt(user?.user_id);
    if (!cb || !userId || user?.is_bot === true) return { type: "ignored" };
    const callbackId = typeof cb.callback_id === "string" ? cb.callback_id.slice(0, 512) : "";
    const payload = typeof cb.payload === "string" ? cb.payload.trim().slice(0, 128) : "";
    if (!callbackId || (!isOrkApprovalCallbackPayload(payload) && !isOrkAgentQuestionCallbackPayload(payload))) {
      return { type: "ignored" };
    }
    return { type: "callback", dedup: `ork:cb:${callbackId}`, userId, callbackId, payload, channelUserId: userId };
  }
  if (row.update_type === "message_created") {
    const message = asObj(row.message);
    const sender = asObj(message?.sender);
    const userId = posInt(sender?.user_id);
    const recipient = asObj(message?.recipient);
    if (!message || !userId || sender?.is_bot === true) return { type: "ignored" };
    if (typeof recipient?.chat_type === "string" && recipient.chat_type !== "dialog") return { type: "ignored" };
    const body = asObj(message.body);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    const mid = typeof body?.mid === "string" ? body.mid : `${userId}:${ts}`;
    if (!text) return { type: "ignored" };
    return { type: "text", dedup: `ork:msg:${mid}`, userId, text: text.slice(0, 4000) };
  }
  return { type: "ignored" };
}

export function parseOrkTelegramCallback(payload: string | null | undefined, updateId: number): Update {
  if (!isOrkApprovalCallbackPayload(payload)) return { type: "ignored" };
  return {
    type: "callback",
    dedup: `ork:tg:cb:${updateId}`,
    userId: 0n,
    callbackId: String(updateId),
    payload: payload!.trim(),
    channelUserId: 0n,
  };
}