import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { buildApprovalMessengerButtons, buildApprovalMessengerText, buildApprovalTelegramKeyboard } from "./presentation";
import { loadOrkApprovalView } from "./approval-view";
import { loadOrkAgentTitleCatalog } from "../agents-catalog";
import type { PoolClient } from "pg";

export const ORK_APPROVAL_OUTBOX_EVENT = "ork.approval.request";
export const ORK_APPROVAL_REMINDER_OUTBOX_EVENT = "ork.approval.reminder";
export const ORK_ADMIN_COPY_OUTBOX_EVENT = "ork.admin.copy";
export const ADMIN_TASK_NOTIFY_OUTBOX_EVENT = "admin.task.notify";
export const ORK_EXPERT_INFORM_OUTBOX_EVENT = "ork.expert.inform";

export function isOrkApprovalOutboxEvent(eventType: string): boolean {
  return eventType === ORK_APPROVAL_OUTBOX_EVENT || eventType === ORK_APPROVAL_REMINDER_OUTBOX_EVENT;
}

export function isOrkAdminCopyOutboxEvent(eventType: string): boolean {
  return eventType === ORK_ADMIN_COPY_OUTBOX_EVENT;
}

export function isAdminTaskNotifyOutboxEvent(eventType: string): boolean {
  return eventType === ADMIN_TASK_NOTIFY_OUTBOX_EVENT;
}

export function isOrkExpertInformOutboxEvent(eventType: string): boolean {
  return eventType === ORK_EXPERT_INFORM_OUTBOX_EVENT;
}

export function buildOrkAdminCopyOutboxText(payload: Record<string, unknown>): { text: string } {
  return { text: typeof payload.text === "string" ? payload.text : "[копия]" };
}

export async function buildOrkApprovalMaxOutboxDelivery(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; inlineButtons?: MaxInlineButton[][] }> {
  const approvalId = String(payload.approvalId ?? "");
  const view = await loadOrkApprovalView(client, approvalId);
  if (!view) return { text: "Запрос на согласование недоступен." };
  const reminderType = typeof payload.reminderType === "string" ? payload.reminderType : null;
  const catalog = await loadOrkAgentTitleCatalog(client);
  return {
    text: buildApprovalMessengerText(view, reminderType, catalog),
    inlineButtons: buildApprovalMessengerButtons(view, appOrigin),
  };
}

export async function buildOrkApprovalTelegramOutboxSendBody(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; disable_web_page_preview: boolean; reply_markup?: ReturnType<typeof buildApprovalTelegramKeyboard> }> {
  const approvalId = String(payload.approvalId ?? "");
  const view = await loadOrkApprovalView(client, approvalId);
  if (!view) return { text: "Запрос на согласование недоступен.", disable_web_page_preview: true };
  const reminderType = typeof payload.reminderType === "string" ? payload.reminderType : null;
  const catalog = await loadOrkAgentTitleCatalog(client);
  return {
    text: buildApprovalMessengerText(view, reminderType, catalog),
    disable_web_page_preview: true,
    reply_markup: buildApprovalTelegramKeyboard(view, appOrigin),
  };
}