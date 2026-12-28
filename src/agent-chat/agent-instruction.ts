import type { AgentConnectProfile } from "./connect-profile";

export function buildAgentInstruction(
  profile: AgentConnectProfile,
  opts: { origin: string },
): string {
  const lines: string[] = [];
  lines.push(`Ты — «${profile.name}».`);
  if (profile.role_note.trim()) {
    lines.push(`Задача: ${profile.role_note.trim()}`);
  }
  if (profile.when_to_call.trim()) {
    lines.push(`Когда тебя зовут: ${profile.when_to_call.trim()}`);
  }
  lines.push("");
  lines.push("Базовый адрес ЛК: " + opts.origin.replace(/\/$/, ""));
  lines.push("Чат с администратором: GET/POST /api/agent-chat/v1 (Authorization: Bearer <ключ>).");
  if (profile.ork_linked) {
    lines.push("Рекламации (ОРК): /api/ork/v1 (тот же Bearer-ключ).");
  }
  if (profile.signal_configured) {
    lines.push("Сигнал о новых сообщениях чата настроен администратором.");
  } else {
    lines.push("Сообщения чата забирай через GET /api/agent-chat/v1/messages?after_id=0.");
  }
  lines.push("");
  lines.push("Примеры запросов, которые тебе разрешены:");
  const examples: string[] = [];
  if (profile.ork_linked && profile.perm_read_claims) {
    examples.push(`GET /api/ork/v1/claims/<b24_task_id> — карточка претензии`);
    examples.push(`GET /api/ork/v1/claims/<b24_task_id>/attachments`);
    examples.push(`GET /api/ork/v1/claims/<b24_task_id>/chat`);
    examples.push(`GET /api/ork/v1/stages`);
  }
  if (profile.ork_linked && profile.perm_write_stage_chat) {
    examples.push(`POST /api/ork/v1/claims/<b24_task_id>/chat — только agent_code «${profile.code}»`);
  }
  if (profile.ork_linked && profile.perm_give_conclusion) {
    examples.push(`PUT /api/ork/v1/claims/<b24_task_id>/agent-block — твой блок в agent_blocks`);
  }
  if (!examples.length) {
    examples.push("— только чат с администратором (GET/POST /api/agent-chat/v1/messages).");
  }
  lines.push(...examples.map((e) => "• " + e));
  lines.push("");
  lines.push(
    "Карточку претензии открывай по b24_task_id из события или сообщения. В вебхуке agent_chat.message и в чате этапа идентификатор задачи Битрикс24 — это b24_task_id.",
  );
  lines.push("");
  lines.push("Запрещено:");
  lines.push("• менять чужие agent_code в запросах;");
  lines.push("• согласования, уведомления клиентам, полное изменение карточки (PUT /claims), синхронизация команды;");
  lines.push("• деньги и сообщения клиентам — для новых агентов не открываются.");
  return lines.join("\n");
}