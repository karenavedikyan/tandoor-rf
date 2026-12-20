import type { Pool } from "pg";
import { OrkError } from "../../ork/errors";
import { firstOrkMessengerDedup } from "../../ork/messenger/handlers";
import type { TanbotMaxMessageApi } from "../../ork/messenger/tanbot-message-api";
import { runAdminTaskAction } from "../actions";
import type { AdminTaskRow } from "../service";
import { getAdminTaskById } from "../service";
import { buildOrkReviewCreateClaimMessengerDenial } from "./ork-review-denial";
import { parseAdminTaskCallbackPayload } from "./update-parse";

async function isActiveAdmin(pool: Pool, userId: string): Promise<boolean> {
  const r = await pool.query(
    `SELECT 1 FROM users WHERE id = $1::uuid AND role = 'admin' AND status = 'active'`,
    [userId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function messengerReplyForActionError(
  pool: Pool,
  error: unknown,
  ctx: { row: AdminTaskRow; code: string },
): Promise<string> {
  if (error instanceof OrkError) {
    if (error.status === 404) return "Кнопка устарела.";
    if (error.status === 409) {
      if (error.code === "CONFLICT" || error.code === "REVIEW_CLOSED") return "Дело уже закрыто";
      if (ctx.row.kind === "ork_review" && ctx.code === "create_claim") {
        if (error.code === "CLAIM_EXISTS") {
          return "Не создано: по этой задаче рекламация уже есть";
        }
        const b24TaskId = Number(ctx.row.dedupe_key);
        if (error.code === "B24_TASK_UNAVAILABLE") {
          return "Не создано: не удалось прочитать задачу в Битрикс24. Повторите позже";
        }
        if (error.code === "EXECUTOR_NOT_ELIGIBLE" && Number.isFinite(b24TaskId)) {
          return buildOrkReviewCreateClaimMessengerDenial(pool, b24TaskId);
        }
      }
      if (error.code === "ALREADY_DECIDED") return "Решение уже принято.";
      const reason = (error.message || "").trim();
      return reason ? "Не выполнено: " + reason : "Не выполнено: действие сейчас недоступно";
    }
  }
  throw error;
}

async function runAdminTaskFromMessenger(
  pool: Pool,
  taskId: string,
  code: string,
  adminUserId: string,
  channel: "max" | "telegram",
): Promise<string> {
  const row = await getAdminTaskById(pool, taskId);
  if (!row) return "Кнопка устарела.";
  if (row.status !== "open") return "Дело уже закрыто";
  try {
    const outcome = await runAdminTaskAction(pool, row, code, adminUserId, channel);
    return outcome.result_text;
  } catch (error) {
    return messengerReplyForActionError(pool, error, { row, code });
  }
}

export async function handleAdminTaskMaxCallback(
  pool: Pool,
  api: TanbotMaxMessageApi,
  input: { callbackId: string; payload: string; lkUserId: string },
): Promise<void> {
  const parsed = parseAdminTaskCallbackPayload(input.payload);
  if (!parsed) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Кнопка устарела." });
    return;
  }
  if (!(await isActiveAdmin(pool, input.lkUserId))) {
    await api.answerCallback({ callbackId: input.callbackId, notification: "Кнопка недоступна." });
    return;
  }
  const text = await runAdminTaskFromMessenger(pool, parsed.taskId, parsed.actionCode, input.lkUserId, "max");
  await api.answerCallback({ callbackId: input.callbackId, notification: text });
}

export async function handleAdminTaskTelegramCallback(
  pool: Pool,
  input: { payload: string; lkUserId: string },
): Promise<{ text: string } | null> {
  const parsed = parseAdminTaskCallbackPayload(input.payload);
  if (!parsed) return null;
  if (!(await isActiveAdmin(pool, input.lkUserId))) {
    return { text: "Кнопка недоступна." };
  }
  const text = await runAdminTaskFromMessenger(pool, parsed.taskId, parsed.actionCode, input.lkUserId, "telegram");
  return { text };
}

export { firstOrkMessengerDedup as firstAdminMessengerDedup };