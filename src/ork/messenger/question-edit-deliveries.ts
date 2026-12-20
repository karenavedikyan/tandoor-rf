import type { Pool, PoolClient } from "pg";
import { loadOrkConfig } from "../config";
import { writeOrkAudit } from "../audit";
import { loadTanbotMaxStage2Config } from "../../tanbot-max/stage2-config";
import { loadTanbotTelegramStage2Config } from "../../tanbot-telegram/stage2-config";
import { loadOrkAgentTitleCatalog } from "../agents-catalog";
import { buildAgentQuestionMessengerButtons, buildAgentQuestionMessengerText } from "./question-presentation";
import { loadOrkAgentQuestionView } from "./question-view";
import { resolveTanbotMaxMessageApi } from "./tanbot-message-api";

export async function editAgentQuestionMessengerDeliveries(
  pool: Pool | PoolClient,
  questionId: string,
  footer: () => string | null,
  keepButtons = false,
): Promise<void> {
  const view = await loadOrkAgentQuestionView(pool, questionId);
  if (!view) return;
  const catalog = await loadOrkAgentTitleCatalog(pool);
  const base = buildAgentQuestionMessengerText(view, false, catalog);
  const tail = footer();
  if (tail === null) return;
  const text = `${base}\n\n${tail}`;
  const orkConfig = loadOrkConfig();
  const rows = await pool.query<{
    channel: "max" | "telegram";
    messenger_user_id: string;
    message_ref: string;
  }>(
    `SELECT channel, messenger_user_id, message_ref FROM ork_agent_question_messenger_deliveries
      WHERE question_id=$1 AND status='sent' AND message_ref IS NOT NULL`,
    [questionId],
  );
  const maxCfg = loadTanbotMaxStage2Config();
  const tgCfg = loadTanbotTelegramStage2Config();
  const maxToken = maxCfg.ok ? maxCfg.config.botToken : null;
  const tgToken = tgCfg.ok ? tgCfg.config.botToken : null;
  const maxApi = resolveTanbotMaxMessageApi(maxToken, orkConfig.messengerDeliveryEnabled);
  const appOrigin = maxCfg.ok ? maxCfg.config.appOrigin : orkConfig.publicOrigin;
  const buttons = keepButtons ? buildAgentQuestionMessengerButtons(view, appOrigin) : undefined;
  for (const row of rows.rows) {
    if (row.channel === "max" && maxApi) {
      const result = await maxApi.editMessage({ messageId: row.message_ref, text, buttons });
      await writeOrkAudit(pool, {
        channel: "max_out",
        action: "agent_question.edit_message",
        target: questionId,
        details: { ok: result.ok, code: result.code },
      });
    } else if (row.channel === "telegram" && tgToken) {
      const body: Record<string, unknown> = { chat_id: row.messenger_user_id, message_id: row.message_ref, text };
      if (buttons) {
        body.reply_markup = {
          inline_keyboard: buttons.map((r) =>
            r.map((b) =>
              b.type === "callback"
                ? { text: b.text, callback_data: b.payload }
                : b.type === "link"
                  ? { text: b.text, url: b.url }
                  : { text: b.text, callback_data: "orkq:noop" },
            ),
          ),
        };
      }
      await fetch(`https://api.telegram.org/bot${tgToken}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).catch(() => undefined);
    }
  }
}