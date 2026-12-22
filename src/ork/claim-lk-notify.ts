import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;
import {
  ORK_CLAIM_APPROVAL_EVENT,
  ORK_CLAIM_CLOSED_EVENT,
  ORK_CLAIM_EXPERT_EVENT,
  ORK_CLAIM_STAGE_EVENT,
  orkClaimLkBody,
} from "./claim-lk-event-types";
import { resolveClaimEventRecipient } from "./claim-lk-notify-recipient";
import { enqueueClaimFeedMessenger } from "./messenger/claim-feed-delivery";

export type ClaimLkFeedKind = "stage_passed" | "closed" | "approval_decided" | "expert_answered";

export async function notifyClaimLkFeedEventToUser(
  client: PoolClient,
  input: {
    recipientUserId: string;
    claimId: string;
    claimNo: string;
    clientName: string;
    testMode: boolean;
    title: string;
    actorUserId: string | null;
    idempotencyKey: string;
    eventType: string;
    outboxEventKey: string;
    replacePendingStage?: boolean;
  },
): Promise<void> {
  if (input.actorUserId && input.recipientUserId === input.actorUserId) return;
  const body = orkClaimLkBody(input.claimNo, input.clientName);
  await client.query(
    `INSERT INTO tt_lk_notifications (user_id, transfer_id, claim_id, event_type, title, body, idempotency_key)
     VALUES ($1::uuid, NULL, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      input.recipientUserId,
      input.claimId,
      input.eventType,
      input.title,
      body,
      input.idempotencyKey,
    ],
  );
  await enqueueClaimFeedMessenger(client, {
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    notifyUserId: input.recipientUserId,
    title: input.title,
    testMode: input.testMode,
    outboxEventKey: input.outboxEventKey,
    replacePendingStage: Boolean(input.replacePendingStage),
  });
}

/** Колокольчик ЛК без доставки в Telegram/MAX (чат с агентом и др.). */
export async function notifyClaimLkBellOnlyToUser(
  client: Db,
  input: {
    recipientUserId: string;
    claimId: string;
    title: string;
    actorUserId: string | null;
    idempotencyKey: string;
    eventType: string;
    body?: string;
  },
): Promise<void> {
  if (input.actorUserId && input.recipientUserId === input.actorUserId) return;
  await client.query(
    `INSERT INTO tt_lk_notifications (user_id, transfer_id, claim_id, event_type, title, body, idempotency_key)
     VALUES ($1::uuid, NULL, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      input.recipientUserId,
      input.claimId,
      input.eventType,
      input.title,
      input.body ?? "",
      input.idempotencyKey,
    ],
  );
}

export async function notifyApprovalDecidedForRequester(
  client: PoolClient,
  input: {
    approvalId: string;
    claimId: string;
    claimNo: string;
    clientName: string;
    testMode: boolean;
    actionTitle: string;
    decision: "ok" | "no" | "edit";
    actorUserId: string;
  },
): Promise<void> {
  const req = await client.query<{ actor_user_id: string }>(
    `SELECT actor_user_id::text FROM ork_claim_events
      WHERE approval_id = $1 AND kind = 'approval_requested_human'
      ORDER BY created_at LIMIT 1`,
    [input.approvalId],
  );
  const requester = req.rows[0]?.actor_user_id;
  if (!requester) return;
  let title: string;
  if (input.decision === "ok") title = `Согласовано: ${input.actionTitle}`;
  else if (input.decision === "edit") title = `Возвращено на правку: ${input.actionTitle}`;
  else title = `Отклонено: ${input.actionTitle}`;
  await notifyClaimLkFeedEventToUser(client, {
    recipientUserId: requester,
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    testMode: input.testMode,
    title,
    actorUserId: input.actorUserId,
    idempotencyKey: `ork:approval:decided:${input.approvalId}:${input.decision}`,
    eventType: ORK_CLAIM_APPROVAL_EVENT,
    outboxEventKey: `approval:${input.approvalId}:${input.decision}`,
  });
}

export async function notifyExpertAnsweredForRequester(
  client: PoolClient,
  input: {
    claimId: string;
    claimNo: string;
    clientName: string;
    testMode: boolean;
    requesterUserId: string;
    expertUserId: string;
    requestId: string;
  },
): Promise<void> {
  await notifyClaimLkFeedEventToUser(client, {
    recipientUserId: input.requesterUserId,
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    testMode: input.testMode,
    title: "Эксперт ответил",
    actorUserId: input.expertUserId,
    idempotencyKey: `ork:expert:answered:${input.requestId}`,
    eventType: ORK_CLAIM_EXPERT_EVENT,
    outboxEventKey: `expert:${input.requestId}`,
  });
}

export async function notifyClaimLkFeedEvent(
  client: PoolClient,
  input: {
    claimId: string;
    claimNo: string;
    clientName: string;
    testMode: boolean;
    kind: ClaimLkFeedKind;
    title: string;
    actorUserId: string | null;
    idempotencyKey: string;
    stageFeed?: boolean;
    priorStage?: string;
  },
): Promise<void> {
  const recipient = await resolveClaimEventRecipient(client, input.claimId);
  if (!recipient) return;
  if (input.actorUserId && recipient === input.actorUserId) return;

  const eventType = input.kind === "closed" ? ORK_CLAIM_CLOSED_EVENT : ORK_CLAIM_STAGE_EVENT;
  const body = orkClaimLkBody(input.claimNo, input.clientName);
  const outboxEventKey =
    input.kind === "closed"
      ? `closed:${input.claimId}`
      : `stage:${input.priorStage ?? "unknown"}:${input.idempotencyKey}`;

  if (input.stageFeed) {
    await client.query(
      `UPDATE tt_lk_notifications SET title = $3, body = $4, created_at = NOW()
        WHERE user_id = $1::uuid AND claim_id = $2::uuid AND read_at IS NULL
          AND event_type = $5`,
      [recipient, input.claimId, input.title, body, ORK_CLAIM_STAGE_EVENT],
    );
    const updated = await client.query(
      `SELECT id FROM tt_lk_notifications
        WHERE user_id = $1::uuid AND claim_id = $2::uuid AND read_at IS NULL AND event_type = $3`,
      [recipient, input.claimId, ORK_CLAIM_STAGE_EVENT],
    );
    if ((updated.rowCount ?? 0) > 0) {
      await enqueueClaimFeedMessenger(client, {
        claimId: input.claimId,
        claimNo: input.claimNo,
        clientName: input.clientName,
        notifyUserId: recipient,
        title: input.title,
        testMode: input.testMode,
        outboxEventKey,
        replacePendingStage: true,
      });
      return;
    }
  }

  await client.query(
    `INSERT INTO tt_lk_notifications (user_id, transfer_id, claim_id, event_type, title, body, idempotency_key)
     VALUES ($1::uuid, NULL, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [recipient, input.claimId, eventType, input.title, body, input.idempotencyKey],
  );

  await enqueueClaimFeedMessenger(client, {
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    notifyUserId: recipient,
    title: input.title,
    testMode: input.testMode,
    outboxEventKey,
    replacePendingStage: Boolean(input.stageFeed),
  });
}