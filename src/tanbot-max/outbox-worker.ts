import type { Pool, PoolClient } from "pg";
import type { TanbotMaxStage2Config } from "./stage2-config";
import type { MaxDeliveryTransport } from "./delivery-transport";
import { findAccountByUserId } from "./link-repository";
import { canDeliverTanTrackerOutboxNotification } from "../tanbot-telegram/tan-tracker-access";
import { transferStillExists } from "../tan-tracker/registry-cleanup/cancel-transfer-notifications";
import { isTanTrackerStaffOutboxEvent } from "../tan-tracker/tan-tracker-outbox-messages";
import { buildTanTrackerStaffMaxOutboxDelivery } from "../tan-tracker/staff-max-outbox-presentation";
import { isStaffExternalIntakeOutboxStillPending } from "../tan-tracker/staff-outbox-shared";
import { withMaxMainMenuButton } from "./main-menu-button";
import {
  buildOrkAdminCopyOutboxText,
  buildOrkApprovalMaxOutboxDelivery,
  isOrkAdminCopyOutboxEvent,
  isOrkExpertInformOutboxEvent,
  isOrkApprovalOutboxEvent,
  isAdminTaskNotifyOutboxEvent,
} from "../ork/messenger/outbox-presentation";
import { recordOrkOutboxSent } from "../ork/messenger/delivery";
import { adminTaskMessengerStillDue, recordAdminTaskOutboxSent } from "../admin-tasks/messenger/delivery";
import { buildAdminTaskMaxOutboxDelivery } from "../admin-tasks/messenger/outbox-build";
import { orkAgentQuestionMessengerStillDue, orkApprovalMessengerStillDue } from "../ork/messenger/outbox-guard";
import {
  buildOrkAgentQuestionMaxOutboxDelivery,
  isOrkAgentQuestionOutboxEvent,
} from "../ork/messenger/question-outbox-presentation";
import {
  buildOrkClaimFeedMaxOutboxDelivery,
  isOrkClaimFeedOutboxEvent,
} from "../ork/messenger/claim-feed-outbox-presentation";
import { recordOrkQuestionOutboxSent } from "../ork/messenger/question-delivery";

const MAX_ATTEMPTS = 8;

export type MaxOutboxProcessResult = {
  processed: number;
  sent: number;
  failed: number;
  cancelled: number;
};

async function loadPendingMax(client: PoolClient, limit: number) {
  return client.query<{
    id: string;
    user_id: string;
    event_type: string;
    payload: Record<string, unknown>;
    attempt_count: number;
    target_messenger_user_id: string | null;
    idempotency_key: string;
  }>(
    `SELECT target_messenger_user_id::text,id::text, user_id::text, event_type, payload, attempt_count, idempotency_key
     FROM tanbot_notification_outbox
     WHERE channel = 'max' AND status = 'pending' AND next_attempt_at <= NOW()
     ORDER BY created_at
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [limit],
  );
}

export async function processTanbotMaxNotificationOutbox(
  pool: Pool,
  config: TanbotMaxStage2Config,
  transport: MaxDeliveryTransport,
  options: { limit?: number; deliveryEnabled?: boolean } = {},
): Promise<MaxOutboxProcessResult> {
  const limit = options.limit ?? 20;
  const deliveryEnabled = options.deliveryEnabled ?? config.deliveryEnabled;
  const result: MaxOutboxProcessResult = { processed: 0, sent: 0, failed: 0, cancelled: 0 };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batch = await loadPendingMax(client, limit);
    for (const row of batch.rows) {
      result.processed += 1;
      await client.query(`UPDATE tanbot_notification_outbox SET status = 'processing' WHERE id = $1::uuid`, [row.id]);

      if (!deliveryEnabled) {
        await client.query(
          `UPDATE tanbot_notification_outbox SET status = 'pending', next_attempt_at = NOW() + interval '1 minute'
           WHERE id = $1::uuid`,
          [row.id],
        );
        continue;
      }

      const account = await findAccountByUserId(client, row.user_id, row.target_messenger_user_id);
      if (!account || account.stopped_at || !account.notifications_enabled) {
        await client.query(
          `UPDATE tanbot_notification_outbox SET status = 'cancelled', last_error_code = 'NO_SUBSCRIPTION' WHERE id = $1::uuid`,
          [row.id],
        );
        result.cancelled += 1;
        continue;
      }

      const live = await client.query<{ status: string }>(
        `SELECT status FROM tanbot_notification_outbox WHERE id = $1::uuid`,
        [row.id],
      );
      if (live.rows[0]?.status !== "processing") {
        continue;
      }

      if (isTanTrackerStaffOutboxEvent(row.event_type)) {
        const transferId = String(row.payload.transferId ?? "");
        if (transferId && !(await transferStillExists(client, transferId))) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status = 'cancelled', last_error_code = 'TRANSFER_DELETED' WHERE id = $1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
        const hv = Number(row.payload.handoffVersion ?? 0);
        const allowed = await canDeliverTanTrackerOutboxNotification(
          client,
          row.user_id,
          transferId,
          hv,
          row.event_type,
        );
        if (!allowed) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status = 'cancelled', last_error_code = 'NO_ACCESS' WHERE id = $1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
      }

      if (row.event_type === "tan_tracker.external_created") {
        const transferId = String(row.payload.transferId ?? "");
        const hv = Number(row.payload.handoffVersion ?? 0);
        const stillPending = await isStaffExternalIntakeOutboxStillPending(
          client,
          transferId,
          hv,
          row.user_id,
        );
        if (!stillPending) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status='cancelled',last_error_code='STALE_EXTERNAL_INTAKE' WHERE id=$1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
      }

      if (isOrkApprovalOutboxEvent(row.event_type)) {
        const approvalId = String(row.payload.approvalId ?? "");
        const approverUserId = String(row.payload.approverUserId ?? row.user_id);
        const stillDue = await orkApprovalMessengerStillDue(client, approvalId, approverUserId);
        if (!stillDue) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status='cancelled', last_error_code='STALE_ORK_APPROVAL' WHERE id=$1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
      }

      if (isOrkAgentQuestionOutboxEvent(row.event_type)) {
        const questionId = String(row.payload.questionId ?? "");
        const addresseeUserId = String(row.payload.addresseeUserId ?? row.user_id);
        const stillDue = await orkAgentQuestionMessengerStillDue(client, questionId, addresseeUserId);
        if (!stillDue) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status='cancelled', last_error_code='STALE_ORK_QUESTION' WHERE id=$1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
      }

      if (isAdminTaskNotifyOutboxEvent(row.event_type)) {
        const taskId = String(row.payload.taskId ?? "");
        const stillDue = taskId ? await adminTaskMessengerStillDue(client, taskId) : false;
        if (!stillDue) {
          await client.query(
            `UPDATE tanbot_notification_outbox SET status='cancelled', last_error_code='STALE_ADMIN_TASK' WHERE id=$1::uuid`,
            [row.id],
          );
          result.cancelled += 1;
          continue;
        }
      }

      let text: string;
      let inlineButtons: ReturnType<typeof withMaxMainMenuButton> | undefined;
      let shareUrl: string | undefined;
      if (isOrkApprovalOutboxEvent(row.event_type)) {
        const orkDelivery = await buildOrkApprovalMaxOutboxDelivery(client, row.payload, config.appOrigin);
        text = orkDelivery.text;
        inlineButtons = orkDelivery.inlineButtons;
      } else if (isOrkAgentQuestionOutboxEvent(row.event_type)) {
        const orkDelivery = await buildOrkAgentQuestionMaxOutboxDelivery(client, row.payload, config.appOrigin);
        text = orkDelivery.text;
        inlineButtons = orkDelivery.inlineButtons;
      } else if (isOrkClaimFeedOutboxEvent(row.event_type)) {
        const feedDelivery = await buildOrkClaimFeedMaxOutboxDelivery(client, row.payload, config.appOrigin);
        text = feedDelivery.text;
        inlineButtons = feedDelivery.inlineButtons;
      } else if (isAdminTaskNotifyOutboxEvent(row.event_type)) {
        const adminDelivery = await buildAdminTaskMaxOutboxDelivery(client, row.payload, config.appOrigin);
        text = adminDelivery.text;
        inlineButtons = adminDelivery.inlineButtons;
      } else if (isOrkAdminCopyOutboxEvent(row.event_type) || isOrkExpertInformOutboxEvent(row.event_type)) {
        text = buildOrkAdminCopyOutboxText(row.payload).text;
        inlineButtons = undefined;
      } else if (isTanTrackerStaffOutboxEvent(row.event_type)) {
        const staffDelivery = buildTanTrackerStaffMaxOutboxDelivery(row.event_type, row.payload, config.appOrigin);
        text = staffDelivery.text;
        inlineButtons = withMaxMainMenuButton(staffDelivery.inlineButtons);
        shareUrl =
          typeof staffDelivery.shareUrl === "string" ? staffDelivery.shareUrl : undefined;
      } else {
        text = "Уведомление Тандор.";
        inlineButtons = withMaxMainMenuButton(undefined);
      }

      const send = await transport({
        token: config.botToken,
        userId: BigInt(account.max_user_id),
        text,
        inlineButtons,
        shareUrl: shareUrl ?? undefined,
        timeoutMs: config.requestTimeoutMs,
        maxResponseBytes: config.maxResponseBytes,
      }).catch(() => ({ ok: false as const, code: "NETWORK_ERROR", message: "Transport unavailable",
        retryable: true, retryAfterSeconds: 30 }));

      if (send.ok) {
        await client.query(
          `UPDATE tanbot_notification_outbox SET status = 'sent', sent_at = NOW(), attempt_count = attempt_count + 1 WHERE id = $1::uuid`,
          [row.id],
        );
        if (isOrkApprovalOutboxEvent(row.event_type) && account) {
          const mid =
            send.result && typeof send.result === "object"
              ? (send.result as { message?: { body?: { mid?: string } } }).message?.body?.mid ?? null
              : null;
          await recordOrkOutboxSent(client, {
            approvalId: String(row.payload.approvalId ?? ""),
            approverUserId: String(row.payload.approverUserId ?? row.user_id),
            notifyUserId: String(row.payload.notifyUserId ?? row.user_id),
            channel: "max",
            messengerUserId: account.max_user_id,
            messageRef: mid,
            chatRef: null,
            idempotencyKey: row.idempotency_key,
          });
        }
        if (isOrkAgentQuestionOutboxEvent(row.event_type) && account) {
          const mid =
            send.result && typeof send.result === "object"
              ? (send.result as { message?: { body?: { mid?: string } } }).message?.body?.mid ?? null
              : null;
          await recordOrkQuestionOutboxSent(client, {
            questionId: String(row.payload.questionId ?? ""),
            addresseeUserId: String(row.payload.addresseeUserId ?? row.user_id),
            notifyUserId: String(row.payload.notifyUserId ?? row.user_id),
            channel: "max",
            messengerUserId: account.max_user_id,
            messageRef: mid,
            chatRef: null,
            idempotencyKey: row.idempotency_key,
            deliveryKind: row.event_type === "ork.agent_question.reminder" ? "reminder" : "request",
          });
        }
        if (isAdminTaskNotifyOutboxEvent(row.event_type) && account) {
          const mid =
            send.result && typeof send.result === "object"
              ? (send.result as { message?: { body?: { mid?: string } } }).message?.body?.mid ?? null
              : null;
          await recordAdminTaskOutboxSent(client, {
            taskId: String(row.payload.taskId ?? ""),
            adminUserId: row.user_id,
            channel: "max",
            messengerUserId: account.max_user_id,
            messageRef: mid,
            chatRef: null,
            idempotencyKey: row.idempotency_key,
          });
        }
        result.sent += 1;
        continue;
      }

      const attempts = row.attempt_count + 1;
      const retryable = send.retryable === true && attempts < MAX_ATTEMPTS;
      const retryAfter = send.retryAfterSeconds ?? 30;
      if (!retryable || send.code === "FORBIDDEN") {
        await client.query(
          `UPDATE tanbot_notification_outbox SET status = 'failed', attempt_count = $2, last_error_code = $3 WHERE id = $1::uuid`,
          [row.id, attempts, send.code],
        );
        result.failed += 1;
      } else {
        await client.query(
          `UPDATE tanbot_notification_outbox SET status = 'pending', attempt_count = $2, last_error_code = $3,
           next_attempt_at = NOW() + ($4::int * interval '1 second') WHERE id = $1::uuid`,
          [row.id, attempts, send.code, retryAfter],
        );
        result.failed += 1;
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return result;
}
