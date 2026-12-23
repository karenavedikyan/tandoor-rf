import type { Pool } from "pg";
import { answerAgentQuestion, resolveQuestionActor } from "../agent-questions";
import { ORK_QUESTION_PENDING_REPLY_MINUTES } from "../agent-questions/constants";
import type { OrkActor } from "../access";
import { OrkError } from "../errors";
import { shortPersonName } from "../format";
import { fetchMaxNativeAttachmentBytes } from "../../tanbot/native-create/native-attachment-fetch";
import type { TanbotMaxMessageApi } from "./tanbot-message-api";
import { ORK_QUESTION_CALLBACK } from "./update-parse";

function actorFromLk(userId: string, fullName: string): OrkActor {
  return {
    userId,
    lkRole: "manager",
    fullName,
    orkRole: null,
    orkRoles: [],
    scope: "all",
    expertCategories: [],
    factoryCoordinator: false,
    isAdmin: false,
    isOrkParticipant: true,
    hasOrkAccess: true,
    hasPendingApprovals: false,
    canConfigure: false,
    canManageExpertProfiles: false,
    canEditApprovalSettings: false,
    canEditStageSettings: false,
    canEditTechnicalSettings: false,
    b24UserId: null,
    maxLinked: true,
  };
}

async function questionInactiveReply(pool: Pool, questionId: string): Promise<string | null> {
  const r = await pool.query<{ status: string; archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT q.status, c.archived_at, c.deleted_at FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id WHERE q.id = $1`,
    [questionId],
  );
  const row = r.rows[0];
  if (!row) return "Вопрос не найден.";
  if (row.deleted_at) return "Рекламация удалена.";
  if (row.archived_at) return "Рекламация в архиве.";
  if (row.status === "answered") return "На вопрос уже ответили.";
  if (row.status === "cancelled") return "Вопрос снят агентом.";
  return null;
}

export async function handleOrkMaxQuestionCallback(
  pool: Pool,
  api: TanbotMaxMessageApi,
  input: { maxUserId: bigint; callbackId: string; payload: string; lkUserId: string; lkUserName: string },
): Promise<void> {
  const m = ORK_QUESTION_CALLBACK.exec(input.payload);
  if (!m) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Кнопка устарела." });
    return;
  }
  const questionId = m[1]!;
  const action = m[2]!;
  const inactive = await questionInactiveReply(pool, questionId);
  if (inactive) {
    await api.answerCallback({ callbackId: input.callbackId, notification: inactive });
    return;
  }
  const q = await pool.query<{ addressee_user_id: string; kind: string }>(
    `SELECT addressee_user_id::text, kind FROM ork_agent_questions WHERE id = $1 AND status = 'open'`,
    [questionId],
  );
  const row = q.rows[0];
  if (!row) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "На вопрос уже ответили." });
    return;
  }
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  const actor = await resolveQuestionActor(pool, questionId, row.addressee_user_id, actorStub);
  if (!actor) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Этот вопрос адресован другому сотруднику." });
    return;
  }
  if (action === "own") {
    await pool.query(
      `INSERT INTO ork_agent_question_pending_replies (channel, messenger_user_id, question_id, lk_user_id, addressee_user_id, expires_at)
       VALUES ('max', $1, $2, $3::uuid, $4::uuid, NOW() + make_interval(mins => $5::int))
       ON CONFLICT (channel, messenger_user_id) DO UPDATE SET question_id=EXCLUDED.question_id, lk_user_id=EXCLUDED.lk_user_id,
         addressee_user_id=EXCLUDED.addressee_user_id, expires_at=EXCLUDED.expires_at, created_at=NOW()`,
      [input.maxUserId.toString(), questionId, input.lkUserId, row.addressee_user_id, ORK_QUESTION_PENDING_REPLY_MINUTES],
    );
    const prompt =
      row.kind === "client_text"
        ? "Напишите текст для клиента одним сообщением."
        : "Напишите ответ одним сообщением, можно с фото или файлом.";
    await api.answerCallback({ callbackId: input.callbackId, notification: "Ждём ваш ответ" });
    await api.sendMessage({ userId: input.maxUserId, text: prompt });
    return;
  }
  try {
    await answerAgentQuestion(pool, {
      questionId,
      actor: { ...actorStub, userId: actor.actorUserId, fullName: actor.actorLabel },
      optionKey: action,
      ownText: null,
      remember: false,
      channel: "max",
    });
    await api.answerCallback({ callbackId: input.callbackId, notification: `Ответ принят: ${shortPersonName(actor.actorLabel)}` });
  } catch (error) {
    if (error instanceof OrkError && error.code === "ALREADY_ANSWERED") {
      await api.answerCallback({ callbackId: input.callbackId, notification: error.message });
      return;
    }
    throw error;
  }
}

export async function handleOrkTelegramQuestionCallback(
  pool: Pool,
  input: { telegramUserId: string; payload: string; lkUserId: string; lkUserName: string },
): Promise<{ text: string } | null> {
  const m = ORK_QUESTION_CALLBACK.exec(input.payload);
  if (!m) return null;
  const questionId = m[1]!;
  const action = m[2]!;
  const inactive = await questionInactiveReply(pool, questionId);
  if (inactive) return { text: inactive };
  const q = await pool.query<{ addressee_user_id: string; kind: string }>(
    `SELECT addressee_user_id::text, kind FROM ork_agent_questions WHERE id = $1 AND status = 'open'`,
    [questionId],
  );
  const row = q.rows[0];
  if (!row) return { text: "На вопрос уже ответили." };
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  const actor = await resolveQuestionActor(pool, questionId, row.addressee_user_id, actorStub);
  if (!actor) return { text: "Этот вопрос адресован другому сотруднику." };
  if (action === "own") {
    await pool.query(
      `INSERT INTO ork_agent_question_pending_replies (channel, messenger_user_id, question_id, lk_user_id, addressee_user_id, expires_at)
       VALUES ('telegram', $1, $2, $3::uuid, $4::uuid, NOW() + make_interval(mins => $5::int))
       ON CONFLICT (channel, messenger_user_id) DO UPDATE SET question_id=EXCLUDED.question_id, lk_user_id=EXCLUDED.lk_user_id,
         addressee_user_id=EXCLUDED.addressee_user_id, expires_at=EXCLUDED.expires_at, created_at=NOW()`,
      [input.telegramUserId, questionId, input.lkUserId, row.addressee_user_id, ORK_QUESTION_PENDING_REPLY_MINUTES],
    );
    return {
      text:
        row.kind === "client_text"
          ? "Напишите текст для клиента одним сообщением."
          : "Напишите ответ одним сообщением, можно с фото или файлом.",
    };
  }
  try {
    await answerAgentQuestion(pool, {
      questionId,
      actor: { ...actorStub, userId: actor.actorUserId, fullName: actor.actorLabel },
      optionKey: action,
      ownText: null,
      remember: false,
      channel: "telegram",
    });
    return { text: `Ответ принят: ${shortPersonName(actor.actorLabel)}` };
  } catch (error) {
    if (error instanceof OrkError) return { text: error.message };
    throw error;
  }
}

export async function handleOrkTelegramQuestionPendingAttachment(
  pool: Pool,
  input: {
    telegramUserId: string;
    lkUserId: string;
    lkUserName: string;
    fileId: string;
    fileName: string;
    kind: "image" | "file" | "video";
    ownText?: string;
  },
): Promise<string | null> {
  const pending = await pool.query<{ question_id: string }>(
    `DELETE FROM ork_agent_question_pending_replies
      WHERE channel='telegram' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
      RETURNING question_id`,
    [input.telegramUserId, input.lkUserId],
  );
  const row = pending.rows[0];
  if (!row) return null;
  const q = await pool.query<{ kind: string }>(`SELECT kind FROM ork_agent_questions WHERE id = $1 AND status = 'open'`, [
    row.question_id,
  ]);
  if (q.rows[0]?.kind === "client_text") {
    return "К тексту клиента нельзя прикреплять файлы. Напишите ответ текстом.";
  }
  const { fetchTelegramNativeAttachmentBytes } = await import("../../tanbot/native-create/native-attachment-fetch");
  const fetched = await fetchTelegramNativeAttachmentBytes(
    input.fileId,
    input.kind === "image" ? "image" : input.kind === "video" ? "video" : "file",
  );
  if (!fetched.ok) return fetched.message;
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  const text = (input.ownText ?? "").trim();
  try {
    await answerAgentQuestion(pool, {
      questionId: row.question_id,
      actor: actorStub,
      optionKey: "own",
      ownText: text || "См. вложение",
      remember: false,
      channel: "telegram",
      files: [{ name: input.fileName || "file", mime: fetched.mimeType, content: fetched.buffer }],
    });
    return "Ответ принят.";
  } catch (error) {
    if (error instanceof OrkError) return error.message;
    throw error;
  }
}

export async function handleOrkTelegramQuestionPendingText(
  pool: Pool,
  input: { telegramUserId: string; lkUserId: string; lkUserName: string; text: string },
): Promise<string | null> {
  const pending = await pool.query<{ question_id: string }>(
    `DELETE FROM ork_agent_question_pending_replies
      WHERE channel='telegram' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
      RETURNING question_id`,
    [input.telegramUserId, input.lkUserId],
  );
  const row = pending.rows[0];
  if (!row) return null;
  const text = input.text.trim();
  if (!text) return "Текст не может быть пустым.";
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  try {
    await answerAgentQuestion(pool, {
      questionId: row.question_id,
      actor: actorStub,
      optionKey: "own",
      ownText: text,
      remember: false,
      channel: "telegram",
    });
    return "Ответ принят.";
  } catch (error) {
    if (error instanceof OrkError) return error.message;
    throw error;
  }
}

export async function handleOrkMaxQuestionPendingAttachment(
  pool: Pool,
  api: TanbotMaxMessageApi,
  input: {
    maxUserId: bigint;
    lkUserId: string;
    lkUserName: string;
    downloadUrl: string;
    fileName: string;
    kind: "image" | "file";
    ownText?: string;
  },
): Promise<string | null> {
  const pending = await pool.query<{ question_id: string; addressee_user_id: string }>(
    `DELETE FROM ork_agent_question_pending_replies
      WHERE channel='max' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
      RETURNING question_id, addressee_user_id::text`,
    [input.maxUserId.toString(), input.lkUserId],
  );
  const row = pending.rows[0];
  if (!row) return null;
  const q = await pool.query<{ kind: string }>(`SELECT kind FROM ork_agent_questions WHERE id = $1 AND status = 'open'`, [
    row.question_id,
  ]);
  if (q.rows[0]?.kind === "client_text") {
    await api.sendMessage({
      userId: input.maxUserId,
      text: "К тексту клиента нельзя прикреплять файлы. Напишите ответ текстом.",
    });
    return "handled";
  }
  const fetched = await fetchMaxNativeAttachmentBytes(
    input.downloadUrl,
    input.kind === "image" ? "image" : "file",
  );
  if (!fetched.ok) {
    await api.sendMessage({ userId: input.maxUserId, text: fetched.message });
    return "handled";
  }
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  const text = (input.ownText ?? "").trim();
  try {
    await answerAgentQuestion(pool, {
      questionId: row.question_id,
      actor: actorStub,
      optionKey: "own",
      ownText: text || "См. вложение",
      remember: false,
      channel: "max",
      files: [{ name: input.fileName || "file", mime: fetched.mimeType, content: fetched.buffer }],
    });
    return "Ответ принят.";
  } catch (error) {
    if (error instanceof OrkError) return error.message;
    throw error;
  }
}

export async function handleOrkMaxQuestionPendingText(
  pool: Pool,
  input: { maxUserId: bigint; lkUserId: string; lkUserName: string; text: string },
): Promise<string | null> {
  const pending = await pool.query<{
    question_id: string;
    addressee_user_id: string;
  }>(
    `DELETE FROM ork_agent_question_pending_replies
      WHERE channel='max' AND messenger_user_id=$1 AND lk_user_id=$2::uuid AND expires_at > NOW()
      RETURNING question_id, addressee_user_id::text`,
    [input.maxUserId.toString(), input.lkUserId],
  );
  const row = pending.rows[0];
  if (!row) return null;
  const text = input.text.trim();
  if (!text) return "Текст не может быть пустым.";
  const actorStub = actorFromLk(input.lkUserId, input.lkUserName);
  try {
    await answerAgentQuestion(pool, {
      questionId: row.question_id,
      actor: actorStub,
      optionKey: "own",
      ownText: text,
      remember: false,
      channel: "max",
    });
    return "Ответ принят.";
  } catch (error) {
    if (error instanceof OrkError) return error.message;
    throw error;
  }
}