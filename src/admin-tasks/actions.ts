import type { Pool } from "pg";
import { KbError, KbValidationError } from "../kb/errors";
import { approveEntry, archiveEntry, decideQuestion } from "../kb/service";
import { notifyKbAgent } from "../kb/webhook";
import { retryFailedAgentWebhookDeliveries } from "../ork/agent-link-retry";
import { loadAgentLinkStatus } from "../ork/agent-link-status";
import { OrkError } from "../ork/errors";
import { sendManualOverdueApprovalReminders } from "../ork/manual-approval-reminder";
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
          doneChannel: "lk",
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
          doneChannel: "lk",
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
          doneChannel: "lk",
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
          doneChannel: "lk",
        });
        return { closed: true, result_text: "Отправлено в архив" };
      }
      break;
    }
    case "ork_delivery": {
      if (code === "retry_delivery") {
        await retryFailedAgentWebhookDeliveries(pool, adminUserId);
        const link = await loadAgentLinkStatus(pool);
        if (link.healthy) {
          const resultText = "Повторная доставка выполнена, ошибок нет";
          await applyAdminTaskOutcome(pool, row.id, {
            resultText,
            close: true,
            doneBy: adminUserId,
            doneChannel: "lk",
          });
          return { closed: true, result_text: resultText };
        }
        const resultText = link.title || "Ошибки доставки остаются";
        await applyAdminTaskOutcome(pool, row.id, {
          resultText,
          close: false,
          doneBy: adminUserId,
          doneChannel: "lk",
        });
        return { closed: false, result_text: resultText, notice: link.subtitle ?? undefined };
      }
      break;
    }
    case "ork_overdue": {
      if (code === "remind_approver") {
        const { sent } = await sendManualOverdueApprovalReminders(pool, row.dedupe_key);
        const resultText = `Напоминание отправлено (${sent})`;
        await applyAdminTaskOutcome(pool, row.id, {
          resultText,
          close: false,
          doneBy: adminUserId,
          doneChannel: "lk",
        });
        return { closed: false, result_text: resultText };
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