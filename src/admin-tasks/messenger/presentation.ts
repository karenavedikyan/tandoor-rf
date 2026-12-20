import type { MaxInlineButton } from "../../tanbot-max/delivery-transport";
import { isProduction } from "../../config";
import type { AdminTaskKind } from "../constants";
import type { AdminTaskContextAction } from "../context-types";
import { buildAdminTaskMessengerText } from "../message";

const MESSENGER_DECISION_KINDS = new Set<AdminTaskKind>([
  "kb_question",
  "ork_review",
  "ork_delivery",
  "ork_overdue",
]);

/** ork_review: bot always offers create + dismiss; eligibility is checked on press. */
const ORK_REVIEW_MESSENGER_DECISIONS: ReadonlyArray<{ code: string; label: string }> = [
  { code: "create_claim", label: "Создать рекламацию" },
  { code: "not_claim", label: "Не претензия, убрать" },
];

export function adminTaskLkUrl(appOrigin: string, taskId: string): string {
  const origin = appOrigin.replace(/\/$/, "");
  return `${origin}/admin/tasks?task=${encodeURIComponent(taskId)}`;
}

export function adminTaskTestPrefix(): string | null {
  return isProduction() ? null : "[ТЕСТ]";
}

export function messengerActionsForKind(
  kind: AdminTaskKind,
  actions: readonly AdminTaskContextAction[],
): AdminTaskContextAction[] {
  if (!MESSENGER_DECISION_KINDS.has(kind)) return [];
  if (kind === "ork_review") {
    return ORK_REVIEW_MESSENGER_DECISIONS.map(({ code, label }) => {
      const fromContext = actions.find((a) => a.code === code);
      return {
        code,
        label: fromContext?.label ?? label,
        after: fromContext?.after ?? "",
        type: "do" as const,
      };
    });
  }
  return actions.filter((a) => a.type === "do" || a.type === "keep");
}

export function buildAdminTaskMessengerButtons(
  kind: AdminTaskKind,
  taskId: string,
  actions: readonly AdminTaskContextAction[],
  appOrigin: string,
): MaxInlineButton[][] {
  const decisionRow: MaxInlineButton[] = messengerActionsForKind(kind, actions).map((a) => ({
    type: "callback",
    text: a.label,
    payload: `adm:${taskId}:${a.code}`,
  }));
  const linkRow: MaxInlineButton[] = [{ type: "link", text: "Открыть в ЛК", url: adminTaskLkUrl(appOrigin, taskId) }];
  return decisionRow.length ? [decisionRow, linkRow] : [linkRow];
}

export function buildAdminTaskTelegramKeyboard(
  kind: AdminTaskKind,
  taskId: string,
  actions: readonly AdminTaskContextAction[],
  appOrigin: string,
) {
  const maxButtons = buildAdminTaskMessengerButtons(kind, taskId, actions, appOrigin);
  return {
    inline_keyboard: maxButtons.map((row) =>
      row.map((btn) =>
        btn.type === "callback"
          ? { text: btn.text, callback_data: btn.payload }
          : btn.type === "link"
            ? { text: btn.text, url: btn.url }
            : { text: btn.text, callback_data: "adm:noop" },
      ),
    ),
  };
}

export function buildAdminTaskMessengerBody(input: {
  title: string;
  subject: string;
  todo: string;
  resolvedLine?: string | null;
}): string {
  return buildAdminTaskMessengerText({
    title: input.title,
    subject: input.subject,
    todo: input.todo,
    testPrefix: adminTaskTestPrefix(),
    resolvedLine: input.resolvedLine ?? null,
  });
}