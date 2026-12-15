/** In-memory Evo dialog_id per LK user (сбрасывается при новом разговоре без history). */

const dialogByUser = new Map<string, string>();

export function resetLkAnalystEvoDialogForTests(): void {
  dialogByUser.clear();
}

export function resolveEvoDialogId(userId: string, historyLength: number): string | null {
  if (historyLength === 0) {
    dialogByUser.delete(userId);
    return null;
  }
  return dialogByUser.get(userId) ?? null;
}

export function rememberEvoDialogId(userId: string, dialogId: string): void {
  const trimmed = dialogId.trim();
  if (!trimmed) return;
  dialogByUser.set(userId, trimmed);
}