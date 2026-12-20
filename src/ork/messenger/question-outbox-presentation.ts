import type { PoolClient } from "pg";
import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { loadOrkAgentTitleCatalog } from "../agents-catalog";
import {
  buildAgentQuestionMessengerButtons,
  buildAgentQuestionMessengerText,
  buildAgentQuestionTelegramKeyboard,
} from "./question-presentation";
import { loadOrkAgentQuestionView } from "./question-view";

export const ORK_AGENT_QUESTION_OUTBOX_EVENT = "ork.agent_question.request";
export const ORK_AGENT_QUESTION_REMINDER_EVENT = "ork.agent_question.reminder";

export function isOrkAgentQuestionOutboxEvent(eventType: string): boolean {
  return eventType === ORK_AGENT_QUESTION_OUTBOX_EVENT || eventType === ORK_AGENT_QUESTION_REMINDER_EVENT;
}

export async function buildOrkAgentQuestionMaxOutboxDelivery(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; inlineButtons?: MaxInlineButton[][] }> {
  const questionId = String(payload.questionId ?? "");
  const view = await loadOrkAgentQuestionView(client, questionId);
  if (!view) return { text: "Вопрос агента недоступен." };
  const catalog = await loadOrkAgentTitleCatalog(client);
  const reminder = payload.reminder === true;
  return {
    text: buildAgentQuestionMessengerText(view, reminder, catalog),
    inlineButtons: buildAgentQuestionMessengerButtons(view, appOrigin),
  };
}

export async function buildOrkAgentQuestionTelegramOutboxSendBody(
  client: PoolClient,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; disable_web_page_preview: boolean; reply_markup?: ReturnType<typeof buildAgentQuestionTelegramKeyboard> }> {
  const questionId = String(payload.questionId ?? "");
  const view = await loadOrkAgentQuestionView(client, questionId);
  if (!view) return { text: "Вопрос агента недоступен.", disable_web_page_preview: true };
  const catalog = await loadOrkAgentTitleCatalog(client);
  const reminder = payload.reminder === true;
  return {
    text: buildAgentQuestionMessengerText(view, reminder, catalog),
    disable_web_page_preview: true,
    reply_markup: buildAgentQuestionTelegramKeyboard(view, appOrigin),
  };
}