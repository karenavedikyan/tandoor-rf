export const ADMIN_TASK_KINDS = [
  "kb_question",
  "kb_draft",
  "ork_review",
  "ork_delivery",
  "ork_overdue",
  "access_invite",
] as const;

export type AdminTaskKind = (typeof ADMIN_TASK_KINDS)[number];

export type AdminTaskSource = "kb" | "ork" | "access";

export const ADMIN_TASK_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const ADMIN_TASK_MAX_REMINDERS = 3;

export const ADMIN_TASK_OUTBOX_EVENT = "admin.task.notify";
export const ADMIN_TASK_LK_EVENT = "admin.task.action";