import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;

export async function recordAdminTaskOutboxSent(
  client: PoolClient,
  input: {
    taskId: string;
    adminUserId: string;
    channel: "max" | "telegram";
    messengerUserId: string;
    messageRef: string | null;
    chatRef: string | null;
    idempotencyKey: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO admin_task_messenger_deliveries
      (task_id, admin_user_id, channel, messenger_user_id, message_ref, chat_ref, status, outbox_idempotency_key, updated_at)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'sent', $7, NOW())
     ON CONFLICT (task_id, admin_user_id, channel, messenger_user_id) DO UPDATE SET
       message_ref = COALESCE(EXCLUDED.message_ref, admin_task_messenger_deliveries.message_ref),
       chat_ref = COALESCE(EXCLUDED.chat_ref, admin_task_messenger_deliveries.chat_ref),
       status = 'sent', updated_at = NOW()`,
    [
      input.taskId,
      input.adminUserId,
      input.channel,
      input.messengerUserId,
      input.messageRef,
      input.chatRef,
      input.idempotencyKey,
    ],
  );
}

export async function adminTaskMessengerStillDue(db: Db, taskId: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM admin_tasks WHERE id = $1::uuid AND status = 'open'`, [taskId]);
  return (r.rowCount ?? 0) > 0;
}

export async function markAdminTaskDeliveryPending(
  client: PoolClient,
  input: {
    taskId: string;
    adminUserId: string;
    channel: "max" | "telegram";
    messengerUserId: string;
    idempotencyKey: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO admin_task_messenger_deliveries
      (task_id, admin_user_id, channel, messenger_user_id, status, outbox_idempotency_key)
     VALUES ($1::uuid, $2::uuid, $3, $4, 'pending', $5)
     ON CONFLICT (task_id, admin_user_id, channel, messenger_user_id) DO NOTHING`,
    [input.taskId, input.adminUserId, input.channel, input.messengerUserId, input.idempotencyKey],
  );
}