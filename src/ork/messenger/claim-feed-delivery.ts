import type { PoolClient } from "pg";
import { listMessengerAccounts } from "../../tanbot/messenger-accounts";
import { loadOrkConfig } from "../config";
import {
  effectiveNotifyUserId,
  isWithinWorkHours,
  loadUserWorkSettings,
  nextWorkStartDelaySeconds,
} from "../work-settings";
import { ORK_CLAIM_FEED_OUTBOX_EVENT } from "./claim-feed-outbox-presentation";

async function insertClaimFeedOutboxRow(
  client: PoolClient,
  input: {
    key: string;
    notifyUserId: string;
    channel: "max" | "telegram";
    payload: Record<string, unknown>;
    messengerUserId: string;
    delaySeconds: number;
  },
): Promise<void> {
  if (input.delaySeconds > 0) {
    await client.query(
      `INSERT INTO tanbot_notification_outbox
        (idempotency_key, user_id, channel, event_type, payload, target_messenger_user_id, next_attempt_at)
       VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6, NOW() + ($7::int * interval '1 second'))
       ON CONFLICT (idempotency_key) DO UPDATE SET
         payload = EXCLUDED.payload,
         next_attempt_at = EXCLUDED.next_attempt_at,
         status = 'pending'
       WHERE tanbot_notification_outbox.status = 'pending'`,
      [
        input.key,
        input.notifyUserId,
        input.channel,
        ORK_CLAIM_FEED_OUTBOX_EVENT,
        JSON.stringify(input.payload),
        input.messengerUserId,
        input.delaySeconds,
      ],
    );
    return;
  }
  await client.query(
    `INSERT INTO tanbot_notification_outbox
      (idempotency_key, user_id, channel, event_type, payload, target_messenger_user_id)
     VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      input.key,
      input.notifyUserId,
      input.channel,
      ORK_CLAIM_FEED_OUTBOX_EVENT,
      JSON.stringify(input.payload),
      input.messengerUserId,
    ],
  );
}

export async function enqueueClaimFeedMessenger(
  client: PoolClient,
  input: {
    claimId: string;
    claimNo: string;
    clientName: string;
    notifyUserId: string;
    title: string;
    testMode: boolean;
    outboxEventKey: string;
    replacePendingStage?: boolean;
  },
): Promise<void> {
  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) return;
  const nowRow = await client.query<{ now: Date }>("SELECT NOW() AS now");
  const now = nowRow.rows[0]!.now;
  const notifyUserId = await effectiveNotifyUserId(client, input.notifyUserId);
  const settings = await loadUserWorkSettings(client, notifyUserId);
  const inHours = isWithinWorkHours(now, settings.workStart, settings.workEnd);
  const delaySeconds = input.testMode || inHours ? 0 : nextWorkStartDelaySeconds(now, settings.workStart);
  const payload = {
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    title: input.title,
    notifyUserId,
  };

  for (const channel of ["max", "telegram"] as const) {
    const accounts = (await listMessengerAccounts(client, channel, notifyUserId)).filter(
      (a) => !a.stopped_at && a.notifications_enabled,
    );
    const stagePrefix = `ork:claim-feed:${input.claimId}:${notifyUserId}:${channel}:stage:`;
    if (input.replacePendingStage) {
      await client.query(
        `UPDATE tanbot_notification_outbox SET status = 'cancelled', last_error_code = 'REPLACED'
          WHERE idempotency_key LIKE $1 AND status = 'pending'`,
        [`${stagePrefix}%`],
      );
    }
    for (const account of accounts) {
      const key = `ork:claim-feed:${input.claimId}:${notifyUserId}:${channel}:${input.outboxEventKey}:${account.messenger_user_id}`;
      await insertClaimFeedOutboxRow(client, {
        key,
        notifyUserId,
        channel,
        payload,
        messengerUserId: account.messenger_user_id,
        delaySeconds,
      });
    }
  }
}