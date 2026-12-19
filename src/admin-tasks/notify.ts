import type { PoolClient } from "pg";
import { loadOrkConfig } from "../ork/config";
import { listMessengerAccounts } from "../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../tanbot-telegram/outbox";
import { insertLkNotification } from "../tan-tracker/lk-notifications";
import { ADMIN_TASK_LK_EVENT, ADMIN_TASK_OUTBOX_EVENT } from "./constants";
import { buildAdminTaskMessageText } from "./message";

export async function listActiveAdminUserIds(client: PoolClient): Promise<string[]> {
  const r = await client.query<{ id: string }>(
    `SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY created_at`,
  );
  return r.rows.map((row) => row.id);
}

export async function notifyAdminsAboutTask(
  client: PoolClient,
  input: {
    taskId: string;
    kind: string;
    title: string;
    todo: string;
    path: string;
    deliveryKey: string;
  },
): Promise<void> {
  const body = buildAdminTaskMessageText({
    title: input.title,
    todo: input.todo,
    path: input.path,
    origin: loadOrkConfig().publicOrigin,
  });
  const lkTitle = "Нужно ваше действие";
  const adminIds = await listActiveAdminUserIds(client);
  for (const userId of adminIds) {
    await insertLkNotification(client, {
      userId,
      transferId: null,
      eventType: ADMIN_TASK_LK_EVENT,
      title: lkTitle,
      body: body.slice(0, 2000),
      idempotencyKey: `admin-task:lk:${input.deliveryKey}:${userId}`,
    });
  }

  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) return;

  for (const userId of adminIds) {
    for (const channel of ["max", "telegram"] as const) {
      const accounts = (await listMessengerAccounts(client, channel, userId)).filter(
        (a) => !a.stopped_at && a.notifications_enabled,
      );
      for (const account of accounts) {
        const idempotencyKey = `admin-task:${input.deliveryKey}:${channel}:${userId}:${account.messenger_user_id}`;
        await enqueueNotificationOutbox(client, {
          idempotencyKey,
          userId,
          channel,
          eventType: ADMIN_TASK_OUTBOX_EVENT,
          payload: { text: body },
        });
      }
    }
  }
}