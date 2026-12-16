import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import {
  clip,
  ORK_CATEGORIES,
  ORK_TYPES,
  redactPersonalData,
  toMskShort,
} from "../format";
import { formatOrkStageAgentLine } from "../stage-catalog";
import type { AgentTitleRow } from "../stage-catalog";
import type { OrkApprovalView } from "./approval-view";

const RULE_LABELS: Record<string, string> = {
  threshold: "сумма выше порога",
  top_key: "ТОП/ключевой клиент",
  repeat: "повторная претензия",
  stage: "этап требует РОП",
};

const REMINDER_PREFIX: Record<string, string> = {
  pre_due: "⏰ Напоминание: до срока 1 час.",
  overdue: "⚠ Просрочено. Нужен ответ.",
};

export function buildApprovalMessengerText(
  a: OrkApprovalView,
  reminderType?: string | null,
  catalog: readonly AgentTitleRow[] = [],
): string {
  const tags = [a.category ? ORK_CATEGORIES[a.category] ?? a.category : null, a.claim_type ? ORK_TYPES[a.claim_type] ?? a.claim_type : null]
    .filter(Boolean)
    .join(", ");
  const stageTitle = formatOrkStageAgentLine({
    stage: a.stage,
    category: a.category,
    agent_code: a.agent_code,
    catalog,
  }).stage_title;
  const stageLine = `${stageTitle}${tags ? ` · ${tags}` : ""}`;
  const head = [`№${a.claim_no}`, a.client_name ? clip(a.client_name, 60) : null].filter(Boolean).join(" · ");
  const lines = [
    a.test_mode ? "[ТЕСТ]" : null,
    reminderType && REMINDER_PREFIX[reminderType] ? REMINDER_PREFIX[reminderType] : null,
    head,
    `Этап: ${stageLine}`,
    clip(a.question, 1500),
    a.due_at ? `Срок: ${toMskShort(a.due_at)}` : null,
    a.rules_applied.length ? `Нужен второй ответ: ${a.rules_applied.map((r) => RULE_LABELS[r] ?? r).join(", ")}` : null,
  ].filter((l): l is string => Boolean(l));
  return redactPersonalData(lines.join("\n"));
}

export function buildApprovalMessengerButtons(a: OrkApprovalView, appOrigin: string): MaxInlineButton[][] {
  const labels: Record<string, string> = { ok: "Ок", no: "Нет", edit: "Правка" };
  const row: MaxInlineButton[] = ["ok", "no", "edit"]
    .filter((o) => a.options.includes(o))
    .map((o) => ({ type: "callback", text: labels[o]!, payload: `ork:${a.id}:${o}` }));
  const origin = appOrigin.replace(/\/$/, "");
  return [row, [{ type: "link", text: "Открыть в ЛК", url: `${origin}/ork/claims/${a.claim_id}` }]];
}

export function buildApprovalTelegramKeyboard(a: OrkApprovalView, appOrigin: string) {
  const maxButtons = buildApprovalMessengerButtons(a, appOrigin);
  return {
    inline_keyboard: maxButtons.map((row) =>
      row.map((btn) =>
        btn.type === "callback"
          ? { text: btn.text, callback_data: btn.payload }
          : btn.type === "link"
            ? { text: btn.text, url: btn.url }
            : { text: btn.text, callback_data: "ork:noop" },
      ),
    ),
  };
}