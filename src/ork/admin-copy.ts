import type { Pool, PoolClient } from "pg";
import { listMessengerAccounts } from "../tanbot/messenger-accounts";
import { enqueueNotificationOutbox } from "../tanbot-telegram/outbox";
import { loadOrkConfig } from "./config";
import { redactPersonalData } from "./format";
import { ORK_ADMIN_COPY_OUTBOX_EVENT } from "./messenger/outbox-presentation";

type Db = Pool | PoolClient;

function isPool(db: Db): db is Pool {
  return typeof (db as Pool).connect === "function";
}

export type AdminCopyKind = "approval_created" | "approval_decision" | "agent_notify" | "approval_overdue";

export type AdminNotifySettings = {
  enabled: boolean;
  userId: string | null;
};

export async function loadAdminNotifySettings(db: Db): Promise<AdminNotifySettings> {
  const r = await db.query<{ admin_notify_copy: boolean; admin_notify_user_id: string | null }>(
    `SELECT admin_notify_copy, admin_notify_user_id::text FROM ork_settings WHERE id = 1`,
  );
  const row = r.rows[0];
  return { enabled: row?.admin_notify_copy ?? true, userId: row?.admin_notify_user_id ?? null };
}

async function adminIsApprover(db: Db, approvalId: string | null, adminUserId: string): Promise<boolean> {
  if (!approvalId) return false;
  const r = await db.query(
    `SELECT 1 FROM ork_approval_approvers WHERE approval_id = $1 AND user_id = $2::uuid`,
    [approvalId, adminUserId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function maybeSendAdminCopy(
  db: Db,
  input: {
    kind: AdminCopyKind;
    text: string;
    approvalId?: string | null;
    claimId?: string | null;
    testMode?: boolean;
  },
): Promise<void> {
  const settings = await loadAdminNotifySettings(db);
  if (!settings.enabled || !settings.userId) return;
  if (await adminIsApprover(db, input.approvalId ?? null, settings.userId)) return;

  const prefix = input.testMode ? "[ТЕСТ] " : "";
  const body = redactPersonalData(`${prefix}[копия] ${input.text}`);
  const summary = body.slice(0, 500);
  await db.query(
    `INSERT INTO ork_admin_copy_inbox (user_id, kind, approval_id, claim_id, summary)
     VALUES ($1::uuid, $2, $3, $4::uuid, $5)`,
    [settings.userId, input.kind, input.approvalId ?? null, input.claimId ?? null, summary],
  );

  const config = loadOrkConfig();
  if (!config.messengerDeliveryEnabled) return;

  let owned: PoolClient | null = null;
  const runner: PoolClient = isPool(db) ? (owned = await db.connect()) : db;
  try {
    const keyBase = `ork:admin-copy:${input.kind}:${input.approvalId ?? "n"}:${Date.now()}`;
    for (const channel of ["max", "telegram"] as const) {
      const accounts = (await listMessengerAccounts(runner, channel, settings.userId)).filter(
        (a) => !a.stopped_at && a.notifications_enabled,
      );
      for (const account of accounts) {
        const key = `${keyBase}:${channel}:${account.messenger_user_id}`;
        await enqueueNotificationOutbox(runner, {
          idempotencyKey: key,
          userId: settings.userId,
          channel,
          eventType: ORK_ADMIN_COPY_OUTBOX_EVENT,
          payload: { text: body },
        });
      }
    }
  } finally {
    owned?.release();
  }
}