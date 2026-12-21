export type NotificationSource = "ork" | "tan_tracker" | "assignment" | "admin_task" | "system";

export type NotificationState = "act" | "new" | "old";

export type NotificationKind =
  | "decision"
  | "client_text"
  | "approval"
  | "draft"
  | "expert"
  | "transfer"
  | "assignment"
  | "review"
  | "admin_task"
  | "event"
  | "system";

export type UnifiedNotificationRow = {
  id: string;
  source: NotificationSource;
  kind: NotificationKind;
  title: string;
  subtitle: string;
  at: string;
  href: string;
  state: NotificationState;
  done: boolean;
};

export type UnifiedNotificationsResponse = {
  serverNow: string;
  counts: { act: number; fresh: number };
  act: UnifiedNotificationRow[];
  fresh: UnifiedNotificationRow[];
  earlier: UnifiedNotificationRow[];
  freshTotal: number;
  earlierTotal: number;
};

export type NotificationSummaryResponse = {
  serverNow: string;
  counts: { act: number; fresh: number };
};

export type NotificationActor = {
  userId: string;
  role: string;
  previewReadOnly: boolean;
};