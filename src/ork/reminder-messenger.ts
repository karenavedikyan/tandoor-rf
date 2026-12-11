import type { Pool, PoolClient } from "pg";
import { listMessengerAccounts } from "../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../tanbot-telegram/outbox";
import { loadOrkConfig } from "./config";
import { effectiveNotifyUserId } from "./work-settings";
import { ORK_APPROVAL_REMINDER_OUTBOX_EVENT } from "./messenger/outbox-presentation";

type Db = Pool | PoolClient;

function isPool(db: Db): db is Pool {
  return typeof (db as Pool).connect === "function";
}

export async function enqueueApprovalReminderMessenger(
  db: Db,
  input: {
    approvalId: string;
    approverUserId: string;
    reminderType: "pre_due" | "overdue";
    idempotencySuffix: string;
  },
): Promise<void> {
  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) return;

  let owned: PoolClient | null = null;
  const runner: PoolClient = isPool(db) ? (owned = await db.connect()) : db;
  try {
    const notifyUserId = await effectiveNotifyUserId(runner, input.approverUserId);
    for (const channel of ["max", "telegram"] as const) {
      const accounts = (await listMessengerAccounts(runner, channel, notifyUserId)).filter(
        (a) => !a.stopped_at && a.notifications_enabled,
      );
      for (const account of accounts) {
        const key = `ork:reminder:${input.reminderType}:${input.approvalId}:${input.approverUserId}:${channel}:${account.messenger_user_id}:${input.idempotencySuffix}`;
        await enqueueNotificationOutbox(runner, {
          idempotencyKey: key,
          userId: notifyUserId,
          channel,
          eventType: ORK_APPROVAL_REMINDER_OUTBOX_EVENT,
          payload: {
            approvalId: input.approvalId,
            approverUserId: input.approverUserId,
            notifyUserId,
            reminderType: input.reminderType,
          },
        });
      }
    }
  } finally {
    owned?.release();
  }
}