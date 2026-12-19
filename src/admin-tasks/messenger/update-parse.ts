export const ADMIN_TASK_CALLBACK_PAYLOAD =
  /^adm:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([a-z][a-z0-9_]{0,31})$/i;

export function isAdminTaskCallbackPayload(payload: string | null | undefined): boolean {
  return Boolean(payload && ADMIN_TASK_CALLBACK_PAYLOAD.test(payload.trim()));
}

export function parseAdminTaskCallbackPayload(
  payload: string,
): { taskId: string; actionCode: string } | null {
  const m = ADMIN_TASK_CALLBACK_PAYLOAD.exec(payload.trim());
  if (!m) return null;
  return { taskId: m[1]!.toLowerCase(), actionCode: m[2]! };
}