import type { Pool, PoolClient } from "pg";
import { listMessengerAccounts } from "../../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../../tanbot-telegram/outbox";
import { loadOrkConfig } from "../config";
import { writeOrkAudit } from "../audit";
import {
  effectiveNotifyUserId,
  isUrgentApproval,
  isWithinWorkHours,
  loadUserWorkSettings,
  nextWorkStartDelaySeconds,
} from "../work-settings";
import { loadOrkApprovalView } from "./approval-view";
import { ORK_APPROVAL_OUTBOX_EVENT } from "./outbox-presentation";

type Db = Pool | PoolClient;

export async function recordOrkOutboxSent(
  client: PoolClient,
  input: {
    approvalId: string;
    approverUserId: string;
    notifyUserId: string;
    channel: "max" | "telegram";
    messengerUserId: string;
    messageRef: string | null;
    chatRef: string | null;
    idempotencyKey: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO ork_approval_messenger_deliveries
      (approval_id, approver_user_id, notify_user_id, channel, messenger_user_id, message_ref, chat_ref, status, outbox_idempotency_key, updated_at)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, 'sent', $8, NOW())
     ON CONFLICT (approval_id, approver_user_id, channel, messenger_user_id) DO UPDATE SET
       message_ref = COALESCE(EXCLUDED.message_ref, ork_approval_messenger_deliveries.message_ref),
       chat_ref = COALESCE(EXCLUDED.chat_ref, ork_approval_messenger_deliveries.chat_ref),
       status = 'sent', updated_at = NOW()`,
    [
      input.approvalId,
      input.approverUserId,
      input.notifyUserId,
      input.channel,
      input.messengerUserId,
      input.messageRef,
      input.chatRef,
      input.idempotencyKey,
    ],
  );
  await client.query(
    `UPDATE ork_approval_approvers SET max_delivery_status='sent'
      WHERE approval_id=$1 AND user_id=$2::uuid AND max_delivery_status IN ('not_sent', 'pending')`,
    [input.approvalId, input.approverUserId],
  );
}

async function scheduleOutbox(
  client: PoolClient,
  input: {
    idempotencyKey: string;
    userId: string;
    channel: "max" | "telegram";
    approvalId: string;
    approverUserId: string;
    notifyUserId: string;
    messengerUserId: string;
    delaySeconds: number;
  },
): Promise<void> {
  const payload = JSON.stringify({
    approvalId: input.approvalId,
    approverUserId: input.approverUserId,
    notifyUserId: input.notifyUserId,
  });
  await client.query(
    `INSERT INTO tanbot_notification_outbox
      (idempotency_key, user_id, channel, event_type, payload, target_messenger_user_id, next_attempt_at)
     VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6, NOW() + ($7::int * interval '1 second'))
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      input.idempotencyKey,
      input.userId,
      input.channel,
      ORK_APPROVAL_OUTBOX_EVENT,
      payload,
      input.messengerUserId,
      input.delaySeconds,
    ],
  );
  await client.query(
    `INSERT INTO ork_approval_messenger_deliveries
      (approval_id, approver_user_id, notify_user_id, channel, messenger_user_id, status, outbox_idempotency_key)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5, 'pending', $6)
     ON CONFLICT (approval_id, approver_user_id, channel, messenger_user_id) DO NOTHING`,
    [input.approvalId, input.approverUserId, input.notifyUserId, input.channel, input.messengerUserId, input.idempotencyKey],
  );
}

export async function enqueueApprovalMessengerDeliveries(
  pool: Pool,
  approvalId: string,
  onlyApproverUserIds?: Set<string>,
): Promise<void> {
  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) {
    await pool.query(
      `UPDATE ork_approval_approvers SET max_delivery_status='disabled' WHERE approval_id=$1 AND max_message_id IS NULL`,
      [approvalId],
    );
    return;
  }
  const view = await loadOrkApprovalView(pool, approvalId);
  if (!view || view.status !== "pending") return;
  const nowRow = await pool.query<{ now: Date }>("SELECT NOW() AS now");
  const now = nowRow.rows[0]!.now;

  const approvers = await pool.query<{ user_id: string }>(
    `SELECT user_id::text FROM ork_approval_approvers
      WHERE approval_id=$1 AND decision IS NULL AND closed_without_decision = FALSE`,
    [approvalId],
  );

  for (const ap of approvers.rows) {
    if (onlyApproverUserIds && !onlyApproverUserIds.has(ap.user_id)) continue;
    await withDeliveryClient(pool, async (client) => {
      const notifyUserId = await effectiveNotifyUserId(client, ap.user_id);
      const settings = await loadUserWorkSettings(client, notifyUserId);
      const skipMessengerToPrincipal = notifyUserId !== ap.user_id;
      const inHours = isWithinWorkHours(now, settings.workStart, settings.workEnd);
      const urgent = isUrgentApproval(view.due_at, now, settings.workStart, settings.workEnd);
      const allowNow = view.test_mode || inHours || (urgent && settings.urgentOutsideHours);
      const delaySeconds = allowNow ? 0 : nextWorkStartDelaySeconds(now, settings.workStart);

      let anyAccount = false;
      let anyEnabled = false;
      for (const channel of ["max", "telegram"] as const) {
        const accounts = (await listMessengerAccounts(client, channel, notifyUserId)).filter(
          (a) => !a.stopped_at && a.notifications_enabled,
        );
        for (const account of accounts) {
          anyAccount = true;
          anyEnabled = true;
          const key = `ork:${approvalId}:${ap.user_id}:${channel}:${account.messenger_user_id}`;
          if (delaySeconds > 0) {
            await scheduleOutbox(client, {
              idempotencyKey: key,
              userId: notifyUserId,
              channel,
              approvalId,
              approverUserId: ap.user_id,
              notifyUserId,
              messengerUserId: account.messenger_user_id,
              delaySeconds,
            });
          } else {
            await enqueueNotificationOutbox(client, {
              idempotencyKey: key,
              userId: notifyUserId,
              channel,
              eventType: ORK_APPROVAL_OUTBOX_EVENT,
              payload: { approvalId, approverUserId: ap.user_id, notifyUserId },
            });
            await client.query(
              `INSERT INTO ork_approval_messenger_deliveries
                (approval_id, approver_user_id, notify_user_id, channel, messenger_user_id, status, outbox_idempotency_key)
               VALUES ($1, $2::uuid, $3::uuid, $4, $5, 'pending', $6)
               ON CONFLICT (approval_id, approver_user_id, channel, messenger_user_id) DO NOTHING`,
              [approvalId, ap.user_id, notifyUserId, channel, account.messenger_user_id, key],
            );
          }
        }
      }
      const status = !anyAccount ? "not_linked" : anyEnabled ? (delaySeconds > 0 ? "not_sent" : "not_sent") : "not_linked";
      await client.query(
        `UPDATE ork_approval_approvers SET max_delivery_status=$3 WHERE approval_id=$1 AND user_id=$2::uuid`,
        [approvalId, ap.user_id, status === "not_sent" ? "not_sent" : status],
      );
      await writeOrkAudit(pool, {
        channel: "lk",
        action: "approval.messenger_enqueue",
        actorUserId: ap.user_id,
        target: approvalId,
        details: { notifyUserId, skipMessengerToPrincipal, delaySeconds, status },
      });
    });
  }
}

async function withDeliveryClient(pool: Pool, fn: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await fn(client);
  } finally {
    client.release();
  }
}