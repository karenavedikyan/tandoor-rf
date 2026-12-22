import type { Pool, PoolClient } from "pg";

type Db = Pool | PoolClient;
import { toMskShort } from "../ork/format";
import { loadAgentLinkStatus } from "../ork/agent-link-status";
import { isUuidDedupeKey } from "./keys";
import type { AdminTaskContext } from "./context-types";
import type { AdminTaskRow } from "./service";
import { lkUserRoleLabel } from "../tanbot/messenger-links-admin";
import { b24ReviewReasonLabel } from "../ork/b24-events/review-reason-label";
import {
  assessB24AutoClaimEligibility,
  type B24AutoClaimEligibility,
} from "../ork/b24-events/review-eligibility";
import { buildReviewTaskPortalUrl, fetchAdminB24TaskDetail } from "./b24-task-detail";

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}

function fmtWhen(value: Date | string | null | undefined): string {
  if (!value) return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return toMskShort(d);
}

async function kbDepartmentTitles(pool: Db, codes: string[]): Promise<Map<string, string>> {
  if (!codes.length) return new Map();
  const r = await pool.query<{ code: string; title: string }>(
    `SELECT code, title FROM kb_departments WHERE code = ANY($1::text[])`,
    [codes],
  );
  return new Map(r.rows.map((row) => [row.code, row.title]));
}

function kbAcceptAfterText(kind: string, uploadId: string | null): string {
  if (kind === "private" && uploadId) {
    return "Вопрос закроется; загрузка с личными данными вернётся в очередь Библиотекаря.";
  }
  return "Вопрос закроется, Библиотекарь получит уведомление.";
}

async function kbQuestionContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const r = await pool.query<{
    title: string;
    kind: string;
    variant_a: { who: string; text: string };
    variant_b: { who: string; text: string } | null;
    entry_id: string | null;
    upload_id: string | null;
    hint_text: string | null;
  }>(
    `SELECT title, kind, variant_a, variant_b, entry_id::text, upload_id::text, hint_text FROM kb_questions WHERE id = $1::uuid`,
    [row.dedupe_key],
  );
  const q = r.rows[0];
  const title = q?.title?.trim() || row.title;
  let material = "—";
  if (q?.entry_id) {
    const e = await pool.query<{ title: string }>(`SELECT title FROM kb_entries WHERE id = $1::uuid`, [q.entry_id]);
    material = e.rows[0]?.title?.trim() || "Запись базы знаний";
  } else if (q?.upload_id) {
    const u = await pool.query<{ name: string }>(`SELECT name FROM kb_uploads WHERE id = $1::uuid`, [q.upload_id]);
    material = u.rows[0]?.name?.trim() || "Материал в очереди";
  }
  const va = q?.variant_a;
  const vb = q?.variant_b;
  const facts = [
    { label: "Вопрос", value: title },
    { label: "Материал", value: material },
  ];
  if (va) facts.push({ label: va.who ? `Вариант «${va.who}»` : "Вариант А", value: va.text || "—" });
  if (vb) facts.push({ label: vb.who ? `Вариант «${vb.who}»` : "Вариант Б", value: vb.text || "—" });

  const acceptAfter = kbAcceptAfterText(q?.kind ?? "", q?.upload_id ?? null);

  return {
    why: "Библиотекарь не может продолжить без вашего решения по вопросу.",
    facts,
    quote: q?.hint_text?.trim() ? { label: "Подсказка", text: q.hint_text.trim() } : null,
    ext_link: null,
    question: "Принять или отклонить?",
    actions: [
      {
        code: "accept",
        label: "Принять",
        after: acceptAfter,
        type: "do",
      },
      {
        code: "reject",
        label: "Отклонить",
        after: "Вопрос закроется как отклонённый.",
        type: "do",
      },
      {
        code: "freeform",
        label: "Свободный ответ",
        after: "Откроется экран «На согласование» для текстового ответа.",
        type: "go",
        href: "/kb/review",
      },
    ],
  };
}

async function kbDraftContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const e = await pool.query<{
    title: string;
    body_text: string;
    departments: string[];
    created_by: string | null;
  }>(`SELECT title, body_text, departments, created_by::text FROM kb_entries WHERE id = $1::uuid`, [row.dedupe_key]);
  const entry = e.rows[0];
  const title = entry?.title?.trim() || row.title;
  const deptTitles = entry?.departments?.length ? await kbDepartmentTitles(pool, entry.departments) : new Map();
  const section = entry?.departments?.length
    ? entry.departments.map((code) => deptTitles.get(code) || code).join(", ")
    : "—";
  let author = "—";
  if (entry?.created_by) {
    const u = await pool.query<{ full_name: string }>(`SELECT full_name FROM users WHERE id = $1::uuid`, [entry.created_by]);
    author = u.rows[0]?.full_name?.trim() || "Сотрудник";
  }
  const src = await pool.query<{ kind: string; name: string | null; author_label: string | null }>(
    `SELECT kind, name, author_label FROM kb_entry_sources WHERE entry_id = $1::uuid ORDER BY created_at LIMIT 1`,
    [row.dedupe_key],
  );
  const sourceRow = src.rows[0];
  const source = sourceRow
    ? [sourceRow.kind, sourceRow.name || sourceRow.author_label].filter(Boolean).join(" · ")
    : "—";
  const preview = entry?.body_text ? clip(entry.body_text, 400) : "—";

  return {
    why: "Запись ждёт подтверждения администратора перед публикацией в базе знаний.",
    facts: [
      { label: "Название", value: title },
      { label: "Раздел", value: section },
      { label: "Кто создал", value: author },
      { label: "Источник", value: source },
    ],
    quote: preview !== "—" ? { label: "Начало записи", text: preview } : null,
    ext_link: null,
    question: "Подтвердить запись или убрать в архив?",
    actions: [
      {
        code: "approve",
        label: "Подтвердить запись",
        after: "Запись станет доступна в базе знаний.",
        type: "do",
      },
      {
        code: "archive",
        label: "Отправить в архив",
        after: "Запись уйдёт в архив и дело закроется.",
        type: "do",
      },
      {
        code: "read_entry",
        label: "Прочитать запись целиком",
        after: "Откроется карточка записи в базе знаний.",
        type: "go",
        href: `/kb#entry-${row.dedupe_key}`,
      },
    ],
  };
}

function orkReviewCauseFromEligibility(eligibility: B24AutoClaimEligibility): string {
  if (eligibility.eligible) {
    if (eligibility.mode === "coordinator") return "Ответственный — координатор (приём претензий)";
    return "Задача похожа на претензию, исполнитель из штата ОРК";
  }
  if (eligibility.reason === "executor_not_staff") {
    return "Исполнитель не из штата ОРК";
  }
  return eligibility.contextReason;
}

async function syncReviewQueueFromB24(
  pool: Db,
  taskId: number,
  b24: { title: string | null; responsibleId: number | null; responsibleName: string | null },
  review: { title: string; responsible_name: string; responsible_b24_id: string | null },
): Promise<void> {
  const queueTitle = review.title?.trim() || "";
  const queueRespName = review.responsible_name?.trim() || "";
  const queueRespId = review.responsible_b24_id ? Number(review.responsible_b24_id) : null;
  const safeQueueRespId = Number.isSafeInteger(queueRespId) && queueRespId! > 0 ? queueRespId : null;

  const newTitle = (b24.title?.trim() || queueTitle).slice(0, 500);
  const newRespId = b24.responsibleId;
  const newRespName = (b24.responsibleName?.trim() || queueRespName).slice(0, 200);

  if (newTitle === queueTitle && newRespId === safeQueueRespId && newRespName === queueRespName) {
    return;
  }
  await pool.query(
    `UPDATE ork_b24_review_queue
        SET title = $2, responsible_b24_id = $3, responsible_name = $4
      WHERE b24_task_id = $1 AND resolved_at IS NULL`,
    [taskId, newTitle, newRespId, newRespName],
  );
}

async function orkReviewContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const taskId = Number(row.dedupe_key);
  const q = await pool.query<{
    title: string;
    responsible_name: string;
    reason: string;
    received_at: Date;
    responsible_b24_id: string | null;
  }>(`SELECT title, responsible_name, reason, received_at, responsible_b24_id::text FROM ork_b24_review_queue WHERE b24_task_id = $1`, [
    taskId,
  ]);
  const review = q.rows[0];
  const b24 = Number.isFinite(taskId) ? await fetchAdminB24TaskDetail(taskId) : null;

  let displayTitle: string;
  let displayResponsibleName: string;
  let responsibleB24Id: number | null;

  if (b24?.b24Loaded) {
    displayTitle = b24.title?.trim() || review?.title?.trim() || `№${row.dedupe_key}`;
    displayResponsibleName = b24.responsibleName?.trim() || review?.responsible_name?.trim() || "—";
    const respId = b24.responsibleId;
    responsibleB24Id = Number.isSafeInteger(respId) && respId! > 0 ? respId : null;
    if (review) {
      await syncReviewQueueFromB24(pool, taskId, b24, review);
    }
  } else {
    displayTitle = review?.title?.trim() || `№${row.dedupe_key}`;
    displayResponsibleName = review?.responsible_name?.trim() || "—";
    const queueRespId = review?.responsible_b24_id ? Number(review.responsible_b24_id) : null;
    responsibleB24Id = Number.isSafeInteger(queueRespId) && queueRespId! > 0 ? queueRespId : null;
  }

  const portalHref = Number.isFinite(taskId) ? buildReviewTaskPortalUrl(taskId, responsibleB24Id) : null;

  const eligibility = await assessB24AutoClaimEligibility(pool, {
    title: displayTitle,
    responsibleB24Id,
  });

  const causeLabel = b24?.b24Loaded
    ? orkReviewCauseFromEligibility(eligibility)
    : b24ReviewReasonLabel(review?.reason || "");

  const facts: Array<{ label: string; value: string }> = [
    { label: "Задача", value: displayTitle },
    { label: "Исполнитель", value: displayResponsibleName },
    { label: "Причина", value: causeLabel },
    { label: "Получено", value: fmtWhen(review?.received_at ?? null) },
  ];
  if (b24?.b24Loaded) {
    if (b24.creatorName) facts.push({ label: "Постановщик", value: b24.creatorName });
    if (b24.deadlineLabel) facts.push({ label: "Крайний срок", value: b24.deadlineLabel });
    if (b24.attachmentsCount != null) facts.push({ label: "Вложения", value: String(b24.attachmentsCount) });
  } else {
    facts.push({ label: "Битрикс24", value: "данные из очереди, Б24 недоступен" });
  }

  const actions: AdminTaskContext["actions"] = [
    {
      code: "not_claim",
      label: "Не претензия, убрать",
      after: "Задача уйдёт из очереди без рекламации. Дело закроется.",
      type: "do",
    },
  ];
  const decision_notes: AdminTaskContext["decision_notes"] = [];

  if (eligibility.eligible) {
    actions.unshift({
      code: "create_claim",
      label: "Создать рекламацию",
      after: "Из задачи Б24 создастся рекламация в разделе ОРК, исполнитель ОРК получит её.",
      type: "do",
    });
  } else {
    if (causeLabel !== eligibility.contextReason) {
      facts.push({ label: "Создать рекламацию нельзя", value: eligibility.contextReason });
    }
    if (eligibility.showStaffSettingsHint) {
      decision_notes.push({
        text: "Добавьте исполнителя в список сотрудников ОРК в настройке или создайте рекламацию вручную",
        link: { href: "/ork/settings", label: "Настройки ОРК" },
      });
    }
  }

  return {
    why: "По задаче Битрикс24 не удалось автоматически создать рекламацию — нужно решение администратора.",
    facts,
    quote: b24?.descriptionPlain ? { label: "Описание задачи", text: b24.descriptionPlain } : null,
    ext_link: portalHref
      ? { label: "Открыть задачу в Битрикс24", href: portalHref }
      : null,
    question: "Это претензия клиента?",
    actions,
    decision_notes: decision_notes.length ? decision_notes : undefined,
  };
}

async function orkDeliveryContext(pool: Db): Promise<AdminTaskContext> {
  const pendingFailed = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE status IN ('pending', 'failed') AND attempts > 0`,
  );
  const failed = await pool.query<{ created_at: Date; last_http_status: number | null }>(
    `SELECT created_at, last_http_status FROM ork_agent_webhook_outbox WHERE status = 'failed' ORDER BY created_at DESC LIMIT 1`,
  );
  const delivered = await pool.query<{ delivered_at: Date | null }>(
    `SELECT delivered_at FROM ork_agent_webhook_outbox WHERE status = 'delivered' ORDER BY delivered_at DESC NULLS LAST LIMIT 1`,
  );
  const link = await loadAgentLinkStatus(pool as Pool);
  const err = failed.rows[0];
  const errLine = err
    ? `${fmtWhen(err.created_at)} · HTTP ${err.last_http_status ?? "—"}`
    : "—";

  return {
    why: "Агенты ОРК не получают события о решениях — нужна проверка доставки.",
    facts: [
      { label: "Не доставлено", value: String(Number(pendingFailed.rows[0]?.n ?? 0)) },
      { label: "Последняя ошибка", value: errLine },
      { label: "Последняя успешная доставка", value: fmtWhen(delivered.rows[0]?.delivered_at ?? link.lastDeliveredAt) },
    ],
    quote: link.subtitle ? { label: "Статус", text: link.subtitle } : null,
    ext_link: null,
    question: "Повторить отправку недоставленных событий?",
    actions: [
      {
        code: "retry_delivery",
        label: "Повторить доставку",
        after: "Недоставленные события снова уйдут агентам. Дело закроется, если ошибок не останется.",
        type: "do",
      },
      {
        code: "open_agents",
        label: "Раздел «Агенты»",
        after: "Подробный журнал доставки и настройки.",
        type: "go",
        href: "/ork/agents",
      },
    ],
  };
}

async function orkOverdueContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const r = await pool.query<{
    question: string;
    draft_text: string | null;
    created_at: Date;
    claim_no: string;
    claim_id: string;
  }>(
    `SELECT a.question, a.draft_text, a.created_at, c.claim_no, c.id::text AS claim_id
       FROM ork_approvals a
       JOIN ork_claims c ON c.id = a.claim_id
      WHERE a.id = $1`,
    [row.dedupe_key],
  );
  const apr = r.rows[0];
  const approvers = await pool.query<{ full_name: string }>(
    `SELECT u.full_name FROM ork_approval_approvers aa
       JOIN users u ON u.id = aa.user_id
      WHERE aa.approval_id = $1 AND aa.decision IS NULL AND aa.closed_without_decision = FALSE`,
    [row.dedupe_key],
  );
  const approverNames = approvers.rows.map((x) => x.full_name?.trim()).filter(Boolean).join(", ") || "—";
  const reminders = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_approval_approver_reminders WHERE approval_id = $1 AND reminder_type = 'overdue'`,
    [row.dedupe_key],
  );
  const lastRem = await pool.query<{ last_at: Date | null }>(
    `SELECT MAX(last_reminded_at) AS last_at FROM ork_approval_approver_reminders
      WHERE approval_id = $1 AND reminder_type = 'overdue'`,
    [row.dedupe_key],
  );
  const decisionText = apr?.draft_text?.trim() || apr?.question?.trim() || "—";

  return {
    why: "Срок согласования рекламации истёк, согласующий ещё не ответил.",
    facts: [
      { label: "Рекламация", value: apr ? `№${apr.claim_no}` : row.title },
      { label: "Согласующий", value: approverNames },
      { label: "Отправлено", value: fmtWhen(apr?.created_at ?? null) },
      { label: "Напоминания", value: "уходят автоматически каждые 2 часа с 9 до 19" },
      { label: "Последнее", value: fmtWhen(lastRem.rows[0]?.last_at ?? null) },
      { label: "Отправлено напоминаний", value: String(Number(reminders.rows[0]?.n ?? 0)) },
    ],
    quote: { label: "Текст на согласовании", text: decisionText },
    ext_link: null,
    question: "Заменить согласующего?",
    actions: [
      {
        code: "replace_approver",
        label: "Заменить согласующего",
        after: "Откроется карточка рекламации для смены маршрута.",
        type: "go",
        href: apr ? `/ork/claims/${apr.claim_id}` : row.path,
      },
    ],
  };
}

async function orkQuestionContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const r = await pool.query<{
    question: string;
    claim_no: string;
    claim_id: string;
    addressee_name: string;
    created_at: Date;
    escalated_at: Date | null;
  }>(
    `SELECT q.question, c.claim_no, c.id::text AS claim_id, u.full_name AS addressee_name, q.created_at, q.escalated_at
       FROM ork_agent_questions q
       JOIN ork_claims c ON c.id = q.claim_id
       JOIN users u ON u.id = q.addressee_user_id
      WHERE q.id = $1`,
    [row.dedupe_key],
  );
  const q = r.rows[0];
  return {
    why: "Агент ОРК задал вопрос сотруднику и ждёт ответа дольше двух часов рабочего времени.",
    facts: [
      { label: "Рекламация", value: q ? `№${q.claim_no}` : row.title },
      { label: "Адресат", value: q?.addressee_name?.trim() || "—" },
      { label: "Вопрос задан", value: fmtWhen(q?.created_at ?? null) },
      { label: "Эскалация", value: fmtWhen(q?.escalated_at ?? null) },
    ],
    quote: q?.question ? { label: "Вопрос агента", text: q.question } : null,
    ext_link: null,
    question: "Ответить или передать вопрос другому сотруднику?",
    actions: [
      {
        code: "open_claim",
        label: "Открыть рекламацию",
        after: "Карточка рекламации с блоком вопроса агента.",
        type: "go",
        href: q ? `/ork/claims/${q.claim_id}` : row.path,
      },
    ],
  };
}

async function accessInviteContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext> {
  const u = await pool.query<{ full_name: string; email: string; role: string; created_at: Date }>(
    `SELECT full_name, email, role, created_at FROM users WHERE id = $1::uuid`,
    [row.dedupe_key],
  );
  const user = u.rows[0];

  return {
    why: "Сотрудник не принял приглашение в личный кабинет.",
    facts: [
      { label: "Сотрудник", value: user?.full_name?.trim() || "—" },
      { label: "Почта", value: user?.email || "—" },
      { label: "Роль", value: user?.role ? lkUserRoleLabel(user.role) : "—" },
      { label: "Приглашён", value: fmtWhen(user?.created_at ?? null) },
    ],
    quote: null,
    ext_link: null,
    question: "Проверьте доступ и при необходимости выдайте новое приглашение.",
    actions: [
      {
        code: "open_access",
        label: "Настройка доступа",
        after: "Откроется раздел управления сотрудниками.",
        type: "go",
        href: "/admin/access",
      },
    ],
  };
}

export async function buildAdminTaskContext(pool: Db, row: AdminTaskRow): Promise<AdminTaskContext | null> {
  if (row.status !== "open") return null;
  if (
    !isUuidDedupeKey(row.dedupe_key) &&
    row.kind !== "ork_review" &&
    row.kind !== "ork_delivery" &&
    row.kind !== "ork_overdue" &&
    row.kind !== "ork_question"
  ) {
    return null;
  }
  switch (row.kind) {
    case "kb_question":
      return isUuidDedupeKey(row.dedupe_key) ? kbQuestionContext(pool, row) : null;
    case "kb_draft":
      return isUuidDedupeKey(row.dedupe_key) ? kbDraftContext(pool, row) : null;
    case "ork_review":
      return orkReviewContext(pool, row);
    case "ork_delivery":
      return orkDeliveryContext(pool);
    case "ork_overdue":
      return orkOverdueContext(pool, row);
    case "ork_question":
      return orkQuestionContext(pool, row);
    case "access_invite":
      return isUuidDedupeKey(row.dedupe_key) ? accessInviteContext(pool, row) : null;
    default:
      return null;
  }
}