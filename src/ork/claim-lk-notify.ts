import type { PoolClient } from "pg";
import { resolveClaimEventRecipient } from "./claim-lk-notify-recipient";
import { enqueueClaimFeedMessenger } from "./messenger/claim-feed-delivery";

const ORK_CLAIM_LK_EVENT = "ork.claim.feed";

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
  },
): Promise<void> {
  if (input.actorUserId && input.recipientUserId === input.actorUserId) return;
  const body = `${input.claimNo} · ${input.clientName}`;
  await client.query(
    `INSERT INTO tt_lk_notifications (user_id, transfer_id, claim_id, event_type, title, body, idempotency_key)
     VALUES ($1::uuid, NULL, $2::uuid, 'ork.claim.feed', $3, $4, $5)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [input.recipientUserId, input.claimId, input.title, body, input.idempotencyKey],
  );
  await enqueueClaimFeedMessenger(client, {
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    notifyUserId: input.recipientUserId,
    title: input.title,
    testMode: input.testMode,
    replacePending: false,
  });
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
  const title =
    input.decision === "ok"
      ? `Согласовано: ${input.actionTitle}`
      : `Отклонено: ${input.actionTitle}`;
  await notifyClaimLkFeedEventToUser(client, {
    recipientUserId: requester,
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    testMode: input.testMode,
    title,
    actorUserId: input.actorUserId,
    idempotencyKey: `ork:approval:decided:${input.approvalId}:${input.decision}`,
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
  },
): Promise<void> {
  const recipient = await resolveClaimEventRecipient(client, input.claimId);
  if (!recipient) return;
  if (input.actorUserId && recipient === input.actorUserId) return;

  const body = `${input.claimNo} · ${input.clientName}`;

  if (input.stageFeed) {
    await client.query(
      `UPDATE tt_lk_notifications SET title = $3, body = $4, created_at = NOW()
        WHERE user_id = $1::uuid AND claim_id = $2::uuid AND read_at IS NULL
          AND event_type = $5`,
      [recipient, input.claimId, input.title, body, ORK_CLAIM_LK_EVENT],
    );
    const updated = await client.query(
      `SELECT id FROM tt_lk_notifications
        WHERE user_id = $1::uuid AND claim_id = $2::uuid AND read_at IS NULL AND event_type = $3`,
      [recipient, input.claimId, ORK_CLAIM_LK_EVENT],
    );
    if ((updated.rowCount ?? 0) > 0) {
      await enqueueClaimFeedMessenger(client, {
        claimId: input.claimId,
        claimNo: input.claimNo,
        clientName: input.clientName,
        notifyUserId: recipient,
        title: input.title,
        testMode: input.testMode,
        replacePending: true,
      });
      return;
    }
  }

  await client.query(
    `INSERT INTO tt_lk_notifications (user_id, transfer_id, claim_id, event_type, title, body, idempotency_key)
     VALUES ($1::uuid, NULL, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [recipient, input.claimId, ORK_CLAIM_LK_EVENT, input.title, body, input.idempotencyKey],
  );

  await enqueueClaimFeedMessenger(client, {
    claimId: input.claimId,
    claimNo: input.claimNo,
    clientName: input.clientName,
    notifyUserId: recipient,
    title: input.title,
    testMode: input.testMode,
    replacePending: Boolean(input.stageFeed),
  });
}