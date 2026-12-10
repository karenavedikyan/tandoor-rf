import type { Pool, PoolClient } from "pg";
import { loadOrkConfig } from "../config";
import { writeOrkAudit } from "../audit";
import { loadTanbotMaxStage2Config } from "../../tanbot-max/stage2-config";
import { loadTanbotTelegramStage2Config } from "../../tanbot-telegram/stage2-config";
import { buildApprovalMessengerButtons, buildApprovalMessengerText } from "./presentation";
import { loadOrkApprovalView } from "./approval-view";
import { resolveTanbotMaxMessageApi } from "./tanbot-message-api";

export async function editApprovalMessengerDeliveries(
  pool: Pool | PoolClient,
  approvalId: string,
  footer: (approverUserId: string) => string | null,
  keepButtonsFor: Set<string> = new Set(),
): Promise<void> {
  const view = await loadOrkApprovalView(pool, approvalId);
  if (!view) return;
  const orkConfig = loadOrkConfig();
  const base = buildApprovalMessengerText(view);
  const rows = await pool.query<{
    approver_user_id: string;
    channel: "max" | "telegram";
    messenger_user_id: string;
    message_ref: string;
  }>(
    `SELECT approver_user_id::text, channel, messenger_user_id, message_ref
       FROM ork_approval_messenger_deliveries
      WHERE approval_id=$1 AND status='sent' AND message_ref IS NOT NULL`,
    [approvalId],
  );
  const maxCfg = loadTanbotMaxStage2Config();
  const tgCfg = loadTanbotTelegramStage2Config();
  const maxToken = maxCfg.ok ? maxCfg.config.botToken : null;
  const tgToken = tgCfg.ok ? tgCfg.config.botToken : null;
  const maxApi = resolveTanbotMaxMessageApi(maxToken, orkConfig.messengerDeliveryEnabled);
  const appOrigin = maxCfg.ok ? maxCfg.config.appOrigin : orkConfig.publicOrigin;
  for (const row of rows.rows) {
    const tail = footer(row.approver_user_id);
    if (tail === null) continue;
    const text = `${base}\n\n${tail}`;
    const buttons = keepButtonsFor.has(row.approver_user_id)
      ? buildApprovalMessengerButtons(view, appOrigin)
      : undefined;
    if (row.channel === "max" && maxApi) {
      const result = await maxApi.editMessage({ messageId: row.message_ref, text, buttons });
      await writeOrkAudit(pool, {
        channel: "max_out",
        action: "approval.edit_message",
        actorUserId: row.approver_user_id,
        target: approvalId,
        details: { ok: result.ok, code: result.code },
      });
    } else if (row.channel === "telegram" && tgToken) {
      const body: Record<string, unknown> = {
        chat_id: row.messenger_user_id,
        message_id: row.message_ref,
        text,
      };
      if (buttons) {
        body.reply_markup = {
          inline_keyboard: buttons.map((r) =>
            r.map((b) =>
              b.type === "callback"
                ? { text: b.text, callback_data: b.payload }
                : b.type === "link"
                  ? { text: b.text, url: b.url }
                  : { text: b.text, callback_data: "ork:noop" },
            ),
          ),
        };
      }
      const fetchImpl = globalThis.fetch;
      const url = `https://api.telegram.org/bot${tgToken}/editMessageText`;
      const response = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
      await writeOrkAudit(pool, {
        channel: "telegram_out",
        action: "approval.edit_message",
        actorUserId: row.approver_user_id,
        target: approvalId,
        details: { ok: response?.ok === true },
      });
    }
  }
}