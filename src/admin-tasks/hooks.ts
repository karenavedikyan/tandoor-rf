import type { Pool, PoolClient } from "pg";
import { openAdminTask, resolveAdminTask } from "./service";

type Db = Pool | PoolClient;

export async function onKbQuestionCreated(db: Db, questionId: string): Promise<void> {
  await openAdminTask(
    db,
    "kb_question",
    questionId,
    "Библиотекарь ждёт ответа",
    "Откройте «На согласование» и выберите вариант",
    "/kb/review",
    "kb",
  );
}

export async function onKbQuestionDecided(db: Db, questionId: string): Promise<void> {
  await resolveAdminTask(db, "kb_question", questionId);
}

export async function onKbDraftEntry(db: Db, entryId: string, entryTitle: string): Promise<void> {
  const label = entryTitle.trim()
    ? `Черновик ждёт подтверждения: ${entryTitle.trim()}`
    : "Черновик ждёт подтверждения";
  await openAdminTask(
    db,
    "kb_draft",
    entryId,
    label,
    "Откройте базу знаний и подтвердите или архивируйте запись",
    "/kb",
    "kb",
  );
}

export async function onKbDraftResolved(db: Db, entryId: string): Promise<void> {
  await resolveAdminTask(db, "kb_draft", entryId);
}

export async function onOrkB24ReviewQueued(db: Db, b24TaskId: number | string): Promise<void> {
  const n = String(b24TaskId);
  await openAdminTask(
    db,
    "ork_review",
    n,
    `Задача Б24 не привязана к рекламации, №${n}`,
    "Разберите задачу и создайте рекламацию или отклоните",
    "/ork/claims",
    "ork",
  );
}

export async function onOrkB24ReviewResolved(db: Db, b24TaskId: number | string): Promise<void> {
  await resolveAdminTask(db, "ork_review", String(b24TaskId));
}

export async function onOrkAgentWebhookFailed(db: Db): Promise<void> {
  await openAdminTask(
    db,
    "ork_delivery",
    "agents",
    "Агент ОРК не получает события",
    "Откройте раздел «Агенты» и проверьте доставку событий",
    "/ork/agents",
    "ork",
  );
}

export async function onOrkApprovalOverdue(db: Db, approvalId: string, claimNo: string, claimId: string): Promise<void> {
  await openAdminTask(
    db,
    "ork_overdue",
    approvalId,
    `Согласование просрочено, №${claimNo}`,
    "Откройте рекламацию и завершите согласование или замените согласующего",
    `/ork/claims/${claimId}`,
    "ork",
  );
}

export async function onOrkApprovalOverdueResolved(db: Db, approvalId: string): Promise<void> {
  await resolveAdminTask(db, "ork_overdue", approvalId);
}

export async function onOrkQuestionWaitingEscalation(
  db: Db,
  questionId: string,
  claimNo: string,
  claimId: string,
): Promise<void> {
  await openAdminTask(
    db,
    "ork_question",
    questionId,
    `Агент ждёт ответа, №${claimNo}`,
    "Откройте рекламацию и ответьте на вопрос агента или передайте его другому сотруднику",
    `/ork/claims/${claimId}`,
    "ork",
  );
}

export async function onOrkQuestionEscalationResolved(db: Db, questionId: string): Promise<void> {
  await resolveAdminTask(db, "ork_question", questionId);
}

export async function onAccessEmployeeInvited(db: Db, userId: string): Promise<void> {
  await openAdminTask(
    db,
    "access_invite",
    userId,
    "Приглашение сотрудника не использовано",
    "Откройте настройку доступа и выдайте новое приглашение или отключите учётную запись",
    "/admin/access",
    "access",
  );
}

export async function onAccessInviteResolved(db: Db, userId: string): Promise<void> {
  await resolveAdminTask(db, "access_invite", userId);
}