import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { buildApprovalMessengerButtons, buildApprovalMessengerText, buildApprovalTelegramKeyboard } from "./presentation";
import { loadOrkApprovalView } from "./approval-view";
import type { PoolClient } from "pg";

export const ORK_APPROVAL_OUTBOX_EVENT = "ork.approval.request";

export function isOrkApprovalOutboxEvent(eventType: string): boolean {
  return eventType === ORK_APPROVAL_OUTBOX_EVENT;
}

export async function buildOrkApprovalMaxOutboxDelivery(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; inlineButtons?: MaxInlineButton[][] }> {
  const approvalId = String(payload.approvalId ?? "");
  const view = await loadOrkApprovalView(client, approvalId);
  if (!view) return { text: "Запрос на согласование недоступен." };
  return { text: buildApprovalMessengerText(view), inlineButtons: buildApprovalMessengerButtons(view, appOrigin) };
}

export async function buildOrkApprovalTelegramOutboxSendBody(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; disable_web_page_preview: boolean; reply_markup?: ReturnType<typeof buildApprovalTelegramKeyboard> }> {
  const approvalId = String(payload.approvalId ?? "");
  const view = await loadOrkApprovalView(client, approvalId);
  if (!view) return { text: "Запрос на согласование недоступен.", disable_web_page_preview: true };
  return {
    text: buildApprovalMessengerText(view),
    disable_web_page_preview: true,
    reply_markup: buildApprovalTelegramKeyboard(view, appOrigin),
  };
}