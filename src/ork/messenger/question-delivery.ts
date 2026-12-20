import type { Pool, PoolClient } from "pg";
import { listMessengerAccounts } from "../../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../../tanbot-telegram/outbox";
import { loadOrkConfig } from "../config";
import {
  effectiveNotifyUserId,
  isWithinWorkHours,
  loadUserWorkSettings,
  nextWorkStartDelaySeconds,
} from "../work-settings";
import { ORK_AGENT_QUESTION_OUTBOX_EVENT, ORK_AGENT_QUESTION_REMINDER_EVENT } from "./question-outbox-presentation";
import { loadOrkAgentQuestionView } from "./question-view";

type Db = Pool | PoolClient;

async function withClient(pool: Pool, fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function enqueueAgentQuestionMessengerDeliveries(pool: Pool, questionId: string): Promise<void> {
  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) return;
  const view = await loadOrkAgentQuestionView(pool, questionId);
  if (!view || view.status !== "open") return;
  const nowRow = await pool.query<{ now: Date }>("SELECT NOW() AS now");
  const now = nowRow.rows[0]!.now;
  await withClient(pool, async (client) => {
    const notifyUserId = await effectiveNotifyUserId(client, view.addressee_user_id);
    const settings = await loadUserWorkSettings(client, notifyUserId);
    const inHours = isWithinWorkHours(now, settings.workStart, settings.workEnd);
    const delaySeconds = view.test_mode || inHours ? 0 : nextWorkStartDelaySeconds(now, settings.workStart);
    for (const channel of ["max", "telegram"] as const) {
      const accounts = (await listMessengerAccounts(client, channel, notifyUserId)).filter(
        (a) => !a.stopped_at && a.notifications_enabled,
      );
      for (const account of accounts) {
        const key = `ork:aq:${questionId}:req:${channel}:${account.messenger_user_id}`;
        const payload = { questionId, addresseeUserId: view.addressee_user_id, notifyUserId };
        if (delaySeconds > 0) {
          await client.query(
            `INSERT INTO tanbot_notification_outbox
              (idempotency_key, user_id, channel, event_type, payload, target_messenger_user_id, next_attempt_at)
             VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6, NOW() + ($7::int * interval '1 second'))
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [key, notifyUserId, channel, ORK_AGENT_QUESTION_OUTBOX_EVENT, JSON.stringify(payload), account.messenger_user_id, delaySeconds],
          );
        } else {
          await enqueueNotificationOutbox(client, {
            idempotencyKey: key,
            userId: notifyUserId,
            channel,
            eventType: ORK_AGENT_QUESTION_OUTBOX_EVENT,
            payload,
          });
        }
        await client.query(
          `INSERT INTO ork_agent_question_messenger_deliveries
            (question_id, addressee_user_id, notify_user_id, channel, messenger_user_id, status, delivery_kind, outbox_idempotency_key)
           VALUES ($1, $2::uuid, $3::uuid, $4, $5, 'pending', 'request', $6)
           ON CONFLICT (question_id, notify_user_id, channel, messenger_user_id, delivery_kind) DO NOTHING`,
          [questionId, view.addressee_user_id, notifyUserId, channel, account.messenger_user_id, key],
        );
      }
    }
  });
}

export async function enqueueAgentQuestionReminderMessenger(
  pool: Pool,
  questionId: string,
  idempotencySuffix: string,
): Promise<void> {
  const view = await loadOrkAgentQuestionView(pool, questionId);
  if (!view || view.status !== "open") return;
  const nowRow = await pool.query<{ now: Date }>("SELECT NOW() AS now");
  const now = nowRow.rows[0]!.now;
  const client = await pool.connect();
  try {
  const notifyUserId = await effectiveNotifyUserId(client, view.addressee_user_id);
  const settings = await loadUserWorkSettings(client, notifyUserId);
  if (!isWithinWorkHours(now, settings.workStart, settings.workEnd) && !view.test_mode) return;
  for (const channel of ["max", "telegram"] as const) {
    const accounts = (await listMessengerAccounts(client, channel, notifyUserId)).filter(
      (a) => !a.stopped_at && a.notifications_enabled,
    );
    for (const account of accounts) {
      const key = `ork:aq:${questionId}:rem:${idempotencySuffix}:${channel}:${account.messenger_user_id}`;
      await enqueueNotificationOutbox(client, {
        idempotencyKey: key,
        userId: notifyUserId,
        channel,
        eventType: ORK_AGENT_QUESTION_REMINDER_EVENT,
        payload: { questionId, addresseeUserId: view.addressee_user_id, notifyUserId, reminder: true },
      });
    }
  }
  } finally {
    client.release();
  }
}

export async function recordOrkQuestionOutboxSent(
  client: PoolClient,
  input: {
    questionId: string;
    addresseeUserId: string;
    notifyUserId: string;
    channel: "max" | "telegram";
    messengerUserId: string;
    messageRef: string | null;
    chatRef: string | null;
    idempotencyKey: string;
    deliveryKind: "request" | "reminder";
  },
): Promise<void> {
  await client.query(
    `INSERT INTO ork_agent_question_messenger_deliveries
      (question_id, addressee_user_id, notify_user_id, channel, messenger_user_id, message_ref, chat_ref, status, delivery_kind, outbox_idempotency_key, updated_at)
     VALUES ($1, $2::uuid, $3::uuid, $4, $5, $6, $7, 'sent', $8, $9, NOW())
     ON CONFLICT (question_id, notify_user_id, channel, messenger_user_id, delivery_kind) DO UPDATE SET
       message_ref = COALESCE(EXCLUDED.message_ref, ork_agent_question_messenger_deliveries.message_ref),
       chat_ref = COALESCE(EXCLUDED.chat_ref, ork_agent_question_messenger_deliveries.chat_ref),
       status = 'sent', updated_at = NOW()`,
    [
      input.questionId,
      input.addresseeUserId,
      input.notifyUserId,
      input.channel,
      input.messengerUserId,
      input.messageRef,
      input.chatRef,
      input.deliveryKind,
      input.idempotencyKey,
    ],
  );
}