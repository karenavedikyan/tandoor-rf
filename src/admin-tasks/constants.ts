export const ADMIN_TASK_KINDS = [
  "kb_question",
  "kb_draft",
  "ork_review",
  "ork_delivery",
  "ork_overdue",
  "ork_question",
  "access_invite",
] as const;

export type AdminTaskKind = (typeof ADMIN_TASK_KINDS)[number];

export type AdminTaskSource = "kb" | "ork" | "access";

export const ADMIN_TASK_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const ADMIN_TASK_MAX_REMINDERS = 3;

/** Done tasks visible on the «Выполнены» tab (days since done_at). */
export const ADMIN_TASK_DONE_VISIBLE_DAYS = 3;
/** Hard-delete done tasks after this many days (journal row remains). */
export const ADMIN_TASK_DONE_RETENTION_DAYS = 7;

export const ADMIN_TASK_OUTBOX_EVENT = "admin.task.notify";
export const ADMIN_TASK_LK_EVENT = "admin.task.action";