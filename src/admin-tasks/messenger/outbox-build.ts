import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;
import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { getAdminTaskById } from "../service";
import { buildAdminTaskContext } from "../context";
import { enrichAdminTasksWithSubjects } from "../subject";
import {
  buildAdminTaskMessengerBody,
  buildAdminTaskMessengerButtons,
  buildAdminTaskTelegramKeyboard,
} from "./presentation";

export async function buildAdminTaskMaxOutboxDelivery(
  client: Db,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{ text: string; inlineButtons?: MaxInlineButton[][] }> {
  const taskId = String(payload.taskId ?? "");
  const row = await getAdminTaskById(client, taskId);
  if (!row || row.status !== "open") {
    return { text: "Задача администратору уже закрыта или недоступна." };
  }
  const subjects = await enrichAdminTasksWithSubjects(client, [row]);
  const context = await buildAdminTaskContext(client, row);
  const actions = context?.actions ?? [];
  return {
    text: buildAdminTaskMessengerBody({
      title: row.title,
      subject: subjects.get(row.id) ?? row.title,
      todo: row.todo,
    }),
    inlineButtons: buildAdminTaskMessengerButtons(row.kind, row.id, actions, appOrigin),
  };
}

export async function buildAdminTaskTelegramOutboxSendBody(
  client: Db,
  payload: Record<string, unknown>,
  appOrigin: string,
): Promise<{
  text: string;
  disable_web_page_preview: boolean;
  reply_markup?: ReturnType<typeof buildAdminTaskTelegramKeyboard>;
}> {
  const taskId = String(payload.taskId ?? "");
  const row = await getAdminTaskById(client, taskId);
  if (!row || row.status !== "open") {
    return { text: "Задача администратору уже закрыта или недоступна.", disable_web_page_preview: true };
  }
  const subjects = await enrichAdminTasksWithSubjects(client, [row]);
  const context = await buildAdminTaskContext(client, row);
  const actions = context?.actions ?? [];
  return {
    text: buildAdminTaskMessengerBody({
      title: row.title,
      subject: subjects.get(row.id) ?? row.title,
      todo: row.todo,
    }),
    disable_web_page_preview: true,
    reply_markup: buildAdminTaskTelegramKeyboard(row.kind, row.id, actions, appOrigin),
  };
}