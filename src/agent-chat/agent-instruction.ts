import type { AgentConnectProfile } from "./connect-profile";

export function buildAgentInstruction(
  profile: AgentConnectProfile,
  opts: { origin: string },
): string {
  const base = opts.origin.replace(/\/$/, "");
  const lines: string[] = [];
  lines.push(`Ты — «${profile.name}».`);
  if (profile.role_note.trim()) {
    lines.push(`Задача: ${profile.role_note.trim()}`);
  }
  if (profile.when_to_call.trim()) {
    lines.push(`Когда тебя зовут: ${profile.when_to_call.trim()}`);
  }
  lines.push("");
  lines.push("Ключ API передавай только через защищённую форму или хранилище секретов, не сообщением в чат.");
  lines.push("");
  lines.push(`Чат с администратором (тот же Bearer-ключ):`);
  lines.push(`• GET ${base}/api/agent-chat/v1/messages?after_id=0`);
  lines.push(`• POST ${base}/api/agent-chat/v1/messages`);
  lines.push(`  Тело: {"channel":"dm"|"room","room":"<код_группы>","text":"...","needs_reply":false}`);
  if (profile.signal_configured) {
    lines.push("Сигнал о новых сообщениях чата настроен (вебхук agent_chat.message без b24_task_id в JSON).");
  }
  lines.push("");
  if (profile.ork_linked) {
    lines.push(`Рекламации ОРК (тот же Bearer-ключ), базовый путь ${base}/api/ork/v1:`);
    lines.push("");
    lines.push("Номер задачи Битрикс24 (b24_task_id) приходит в тексте сообщения администратора или Координатора, не в вебхуке agent_chat.message.");
    lines.push("");
    lines.push("Примеры разрешённых запросов:");
    const examples: string[] = [];
    if (profile.perm_read_claims) {
      examples.push(`GET /api/ork/v1/claims/<b24_task_id>`);
      examples.push(`GET /api/ork/v1/claims/<b24_task_id>/attachments`);
      examples.push(`GET /api/ork/v1/claims/<b24_task_id>/chat?after_id=0`);
      examples.push(`GET /api/ork/v1/stages`);
    }
    if (profile.perm_write_stage_chat) {
      examples.push(
        `POST /api/ork/v1/claims/<b24_task_id>/chat с телом {"text":"...","agent_code":"${profile.code}"}`,
      );
    }
    if (profile.perm_give_conclusion) {
      examples.push(
        `PUT /api/ork/v1/claims/<b24_task_id>/agent-block с телом {"agent_block":{"agent":"${profile.code}","title":"...","text":"..."}}`,
      );
    }
    if (!examples.length) {
      examples.push("— только чат с администратором (см. выше).");
    }
    lines.push(...examples.map((e) => "• " + e));
  } else {
    lines.push("Доступ к API рекламаций для этого ключа не настроен.");
  }
  lines.push("");
  lines.push("Запрещено:");
  lines.push("• пересылать ключ в чат или в переписку;");
  lines.push("• подставлять чужой agent_code;");
  lines.push("• писать в задачи и комментарии Битрикс24 в обход ЛК (только через API кабинета);");
  lines.push("• PUT /api/ork/v1/claims (полная карточка), согласования, уведомления клиентам, синхронизация команды.");
  if (profile.code === "coordinator") {
    lines.push("");
    lines.push("Координатор — сообщения и подзадачи в Битрикс24:");
    lines.push(`• POST ${base}/api/ork/v1/claims/<b24_task_id>/messages с заголовком Idempotency-Key и телом {"text":"..."} или {"text":"...","subtask_b24_task_id":<номер>}`);
    lines.push(`• POST ${base}/api/ork/v1/claims/<b24_task_id>/subtasks — исполнитель только {"assignee":{"agent_code":"..."}} или {"assignee":{"user_id":"<uuid>"}} из GET ${base}/api/ork/v1/assignees`);
    lines.push("• При отказе API (4xx/5xx) сообщите ошибку пользователю; повторяйте только с тем же Idempotency-Key, не обходите кабинет.");
  }
  return lines.join("\n");
}

/** Тела из инструкции для проверки в тестах. */
export function instructionExampleBodies(profile: AgentConnectProfile): {
  chatPost?: { text: string; agent_code: string };
  agentBlock?: { agent_block: { agent: string; title: string; text: string } };
} {
  const out: ReturnType<typeof instructionExampleBodies> = {};
  if (profile.ork_linked && profile.perm_write_stage_chat) {
    out.chatPost = { text: "пример из инструкции", agent_code: profile.code };
  }
  if (profile.ork_linked && profile.perm_give_conclusion) {
    out.agentBlock = {
      agent_block: { agent: profile.code, title: "Пример", text: "Текст заключения из инструкции." },
    };
  }
  return out;
}