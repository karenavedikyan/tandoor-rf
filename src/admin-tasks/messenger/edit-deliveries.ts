import type { Pool, PoolClient } from "pg";
import { loadOrkConfig } from "../../ork/config";
import { loadTanbotMaxStage2Config } from "../../tanbot-max/stage2-config";
import { loadTanbotTelegramStage2Config } from "../../tanbot-telegram/stage2-config";
import { resolveTanbotMaxMessageApi } from "../../ork/messenger/tanbot-message-api";
import { getAdminTaskById } from "../service";
import { enrichAdminTasksWithSubjects } from "../subject";
import { buildAdminTaskMessengerBody, adminTaskLkUrl } from "./presentation";
import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";

export async function editAdminTaskMessengerDeliveries(
  pool: Pool | PoolClient,
  taskId: string,
  resolvedLine: string,
): Promise<void> {
  const row = await getAdminTaskById(pool, taskId);
  if (!row) return;
  const subjects = await enrichAdminTasksWithSubjects(pool, [row]);
  const base = buildAdminTaskMessengerBody({
    title: row.title,
    subject: subjects.get(row.id) ?? row.title,
    todo: row.todo,
    resolvedLine,
  });
  const rows = await pool.query<{
    admin_user_id: string;
    channel: "max" | "telegram";
    messenger_user_id: string;
    message_ref: string;
  }>(
    `SELECT admin_user_id::text, channel, messenger_user_id, message_ref
       FROM admin_task_messenger_deliveries
      WHERE task_id = $1::uuid AND status = 'sent' AND message_ref IS NOT NULL`,
    [taskId],
  );
  const orkConfig = loadOrkConfig();
  const maxCfg = loadTanbotMaxStage2Config();
  const tgCfg = loadTanbotTelegramStage2Config();
  const maxToken = maxCfg.ok ? maxCfg.config.botToken : null;
  const tgToken = tgCfg.ok ? tgCfg.config.botToken : null;
  const maxApi = resolveTanbotMaxMessageApi(maxToken, orkConfig.messengerDeliveryEnabled);
  const appOrigin = maxCfg.ok ? maxCfg.config.appOrigin : orkConfig.publicOrigin;
  const linkOnly: MaxInlineButton[][] = [
    [{ type: "link", text: "Открыть в ЛК", url: adminTaskLkUrl(appOrigin, taskId) }],
  ];
  for (const delivery of rows.rows) {
    if (delivery.channel === "max" && maxApi) {
      await maxApi.editMessage({ messageId: delivery.message_ref, text: base, buttons: linkOnly });
    } else if (delivery.channel === "telegram" && tgToken) {
      const body: Record<string, unknown> = {
        chat_id: delivery.messenger_user_id,
        message_id: delivery.message_ref,
        text: base,
        reply_markup: {
          inline_keyboard: linkOnly.map((r) =>
            r.map((b) =>
              b.type === "link"
                ? { text: b.text, url: b.url }
                : { text: b.text, callback_data: "adm:noop" },
            ),
          ),
        },
      };
      const fetchImpl = globalThis.fetch;
      const url = `https://api.telegram.org/bot${tgToken}/editMessageText`;
      await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => null);
    }
  }
}