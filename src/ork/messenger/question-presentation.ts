import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { clip, ORK_CATEGORIES, ORK_TYPES, redactPersonalData } from "../format";
import { formatOrkStageAgentLine } from "../stage-catalog";
import type { AgentTitleRow } from "../stage-catalog";
import type { OrkAgentQuestionView } from "./question-view";

const MESSENGER_TEXT_CLIP = 500;

function optionButtons(q: OrkAgentQuestionView): MaxInlineButton[] {
  if (q.kind === "client_text") {
    const rows: MaxInlineButton[] = q.options.map((o, i) => ({
      type: "callback",
      text: `Текст ${i + 1}`,
      payload: `orkq:${q.id}:${o.key}`,
    }));
    rows.push({ type: "callback", text: "Свой текст", payload: `orkq:${q.id}:own` });
    return rows;
  }
  const rows = q.options.map((o) => ({
    type: "callback" as const,
    text: clip(o.label ?? o.key, 40),
    payload: `orkq:${q.id}:${o.key}`,
  }));
  rows.push({ type: "callback", text: "Свой ответ", payload: `orkq:${q.id}:own` });
  return rows;
}

export function buildAgentQuestionMessengerText(
  q: OrkAgentQuestionView,
  reminder?: boolean,
  catalog: readonly AgentTitleRow[] = [],
): string {
  const head =
    q.kind === "client_text"
      ? `Текст клиенту · рекламация №${q.claim_no}`
      : `Вопрос агента · рекламация №${q.claim_no}`;
  const stageTitle = formatOrkStageAgentLine({
    stage: q.stage,
    category: q.category,
    agent_code: q.agent_code,
    catalog,
  }).stage_title;
  const lines = [
    q.test_mode ? "[ТЕСТ]" : null,
    reminder ? "⏰ Напоминание: ждём ваш ответ." : null,
    head,
    `Этап: ${stageTitle}`,
    clip(q.question, 1500),
  ].filter((l): l is string => Boolean(l));
  if (q.kind === "client_text") {
    let truncated = false;
    q.options.forEach((o, i) => {
      const t = o.text ?? "";
      if (t.length > MESSENGER_TEXT_CLIP) truncated = true;
      lines.push(`${i + 1}. ${clip(t, MESSENGER_TEXT_CLIP)}`);
    });
    if (truncated) lines.push("Полные тексты в ЛК");
  }
  return redactPersonalData(lines.join("\n"));
}

export function buildAgentQuestionMessengerButtons(q: OrkAgentQuestionView, appOrigin: string): MaxInlineButton[][] {
  const origin = appOrigin.replace(/\/$/, "");
  const opts = optionButtons(q);
  const rows: MaxInlineButton[][] = opts.map((b) => [b]);
  rows.push([{ type: "link", text: "Открыть в ЛК", url: `${origin}/ork/claims/${q.claim_id}` }]);
  return rows;
}

export function buildAgentQuestionTelegramKeyboard(q: OrkAgentQuestionView, appOrigin: string) {
  const maxButtons = buildAgentQuestionMessengerButtons(q, appOrigin);
  return {
    inline_keyboard: maxButtons.map((row) =>
      row.map((btn) =>
        btn.type === "callback"
          ? { text: btn.text, callback_data: btn.payload }
          : btn.type === "link"
            ? { text: btn.text, url: btn.url }
            : { text: btn.text, callback_data: "orkq:noop" },
      ),
    ),
  };
}