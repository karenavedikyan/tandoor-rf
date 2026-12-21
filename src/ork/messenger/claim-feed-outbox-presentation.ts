import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";

export const ORK_CLAIM_FEED_OUTBOX_EVENT = "ork.claim.feed";

export function isOrkClaimFeedOutboxEvent(eventType: string): boolean {
  return eventType === ORK_CLAIM_FEED_OUTBOX_EVENT;
}

export function claimLkOpenUrl(appOrigin: string, claimId: string): string {
  const base = appOrigin.replace(/\/$/, "");
  return `${base}/ork/claims/${claimId}`;
}

export function buildOrkClaimFeedMessengerText(payload: Record<string, unknown>): string {
  const claimNo = String(payload.claimNo ?? "");
  const clientName = String(payload.clientName ?? "");
  const title = String(payload.title ?? "");
  return `Рекламация №${claimNo} · ${clientName}\n${title}`;
}

export function buildOrkClaimFeedMessengerButtons(
  claimId: string,
  appOrigin: string,
): MaxInlineButton[][] {
  return [[{ type: "link", text: "Открыть в ЛК", url: claimLkOpenUrl(appOrigin, claimId) }]];
}

export function buildOrkClaimFeedTelegramKeyboard(claimId: string, appOrigin: string) {
  return {
    inline_keyboard: [
      [{ text: "Открыть в ЛК", url: claimLkOpenUrl(appOrigin, claimId) }],
    ],
  };
}

export async function buildOrkClaimFeedTelegramOutboxSendBody(
  _client: unknown,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; disable_web_page_preview: boolean; reply_markup?: ReturnType<typeof buildOrkClaimFeedTelegramKeyboard> }> {
  const claimId = String(payload.claimId ?? "");
  return {
    text: buildOrkClaimFeedMessengerText(payload),
    disable_web_page_preview: true,
    reply_markup: buildOrkClaimFeedTelegramKeyboard(claimId, appOrigin),
  };
}

export async function buildOrkClaimFeedMaxOutboxDelivery(
  _client: unknown,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; inlineButtons?: MaxInlineButton[][] }> {
  const claimId = String(payload.claimId ?? "");
  return {
    text: buildOrkClaimFeedMessengerText(payload),
    inlineButtons: buildOrkClaimFeedMessengerButtons(claimId, appOrigin),
  };
}