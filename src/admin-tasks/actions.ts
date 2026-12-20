import type { Pool } from "pg";
import { KbError, KbValidationError } from "../kb/errors";
import { approveEntry, archiveEntry, decideQuestion } from "../kb/service";
import { notifyKbAgent } from "../kb/webhook";
import { retryFailedAgentWebhookDeliveries } from "../ork/agent-link-retry";
import { dismissB24ReviewQueueTask, reprocessB24ReviewQueueTask } from "../ork/b24-events/review-admin";
import { OrkError } from "../ork/errors";
import type { AdminTaskRow } from "./service";
import { applyAdminTaskOutcome, getAdminTaskById } from "./service";

export type AdminTaskActionOutcome = {
  closed: boolean;
  result_text: string;
  notice?: string;
};

function mapKbError(error: unknown): never {
  if (error instanceof KbValidationError) {
    throw new OrkError(422, "VALIDATION_ERROR", error.message);
  }
  if (error instanceof KbError) {
    throw new OrkError(error.status, error.code, error.message);
  }
  throw error;
}

export async function runAdminTaskAction(
  pool: Pool,
  row: AdminTaskRow,
  code: string,
  adminUserId: string,
  doneChannel: string = "lk",
): Promise<AdminTaskActionOutcome> {
  if (row.status !== "open") {
    throw new OrkError(409, "CONFLICT", "Дело уже закрыто.");
  }

  switch (row.kind) {
    case "kb_question": {
      if (code === "accept") {
        try {
          const decided = await decideQuestion(pool, row.dedupe_key, adminUserId, "accepted", null);
          notifyKbAgent("question_decided", {
            question_id: row.dedupe_key,
            state: decided.state,
            result: decided.result,
            comment: decided.comment_text,
            decided_at: decided.decided_at,
          });
        } catch (e) {
          mapKbError(e);
        }
        await applyAdminTaskOutcome(pool, row.id, {
          resultText: "Принято",
          close: true,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: true, result_text: "Принято" };
      }
      if (code === "reject") {
        try {
          const decided = await decideQuestion(pool, row.dedupe_key, adminUserId, "rejected", null);
          notifyKbAgent("question_decided", {
            question_id: row.dedupe_key,
            state: decided.state,
            result: decided.result,
            comment: decided.comment_text,
            decided_at: decided.decided_at,
          });
        } catch (e) {
          mapKbError(e);
        }
        await applyAdminTaskOutcome(pool, row.id, {
          resultText: "Отклонено",
          close: true,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: true, result_text: "Отклонено" };
      }
      break;
    }
    case "kb_draft": {
      if (code === "approve") {
        try {
          await approveEntry(pool, row.dedupe_key, adminUserId);
        } catch (e) {
          mapKbError(e);
        }
        await applyAdminTaskOutcome(pool, row.id, {
          resultText: "Запись подтверждена",
          close: true,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: true, result_text: "Запись подтверждена" };
      }
      if (code === "archive") {
        try {
          await archiveEntry(pool, row.dedupe_key, adminUserId);
        } catch (e) {
          mapKbError(e);
        }
        await applyAdminTaskOutcome(pool, row.id, {
          resultText: "Отправлено в архив",
          close: true,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: true, result_text: "Отправлено в архив" };
      }
      break;
    }
    case "ork_review": {
      const b24TaskId = Number(row.dedupe_key);
      if (!Number.isFinite(b24TaskId)) break;
      if (code === "create_claim") {
        try {
          const created = await reprocessB24ReviewQueueTask(pool, b24TaskId, adminUserId, doneChannel);
          const noRow = await pool.query<{ claim_no: string }>(
            `SELECT claim_no FROM ork_claims WHERE id = $1::uuid`,
            [created.claim_id],
          );
          const claimNo = noRow.rows[0]?.claim_no ?? String(b24TaskId);
          const resultText = `Рекламация создана, №${claimNo}`;
          await applyAdminTaskOutcome(pool, row.id, {
            resultText,
            close: true,
            doneBy: adminUserId,
            doneChannel,
          });
          return { closed: true, result_text: resultText };
        } catch (error) {
          if (error instanceof OrkError && error.code === "CLAIM_EXISTS") {
            const queue = await pool.query<{ resolved_at: Date | null }>(
              `SELECT resolved_at FROM ork_b24_review_queue WHERE b24_task_id = $1`,
              [b24TaskId],
            );
            if (queue.rows[0]?.resolved_at) {
              const resultText = "Рекламация уже была создана";
              await applyAdminTaskOutcome(pool, row.id, {
                resultText,
                close: true,
                doneBy: adminUserId,
                doneChannel,
              });
              return { closed: true, result_text: resultText };
            }
          }
          throw error;
        }
      }
      if (code === "not_claim") {
        await dismissB24ReviewQueueTask(pool, b24TaskId, adminUserId, doneChannel);
        const resultText = "Не претензия";
        await applyAdminTaskOutcome(pool, row.id, {
          resultText,
          close: true,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: true, result_text: resultText };
      }
      break;
    }
    case "ork_delivery": {
      if (code === "retry_delivery") {
        const retry = await retryFailedAgentWebhookDeliveries(pool, adminUserId);
        if (retry.delivered === retry.total) {
          const resultText = `Доставлено ${retry.delivered} из ${retry.total}`;
          await applyAdminTaskOutcome(pool, row.id, {
            resultText,
            close: true,
            doneBy: adminUserId,
            doneChannel,
          });
          return { closed: true, result_text: resultText };
        }
        const resultText = `Доставлено ${retry.delivered} из ${retry.total}, ошибка: ${retry.lastErrorCode ?? "DELIVERY_FAILED"}`;
        await applyAdminTaskOutcome(pool, row.id, {
          resultText,
          close: false,
          doneBy: adminUserId,
          doneChannel,
        });
        return { closed: false, result_text: resultText, notice: resultText };
      }
      break;
    }
    default:
      break;
  }

  throw new OrkError(404, "NOT_FOUND", "Неизвестное действие для этого дела.");
}

export async function reloadAdminTask(pool: Pool, taskId: string): Promise<AdminTaskRow | null> {
  return getAdminTaskById(pool, taskId);
}