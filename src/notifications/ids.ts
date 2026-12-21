export function ttLkNotificationId(rowId: string): string {
  return `tan_tracker:lk:${rowId}`;
}

export function assignmentNotificationId(rowId: string): string {
  return `assignment:lk:${rowId}`;
}

export function orkClaimActId(claimId: string, slot: string): string {
  return `ork:act:${claimId}:${slot}`;
}

export function tanTrackerActId(transferId: string): string {
  return `tan_tracker:act:${transferId}`;
}

export function assignmentActId(delegationId: string, slot: string): string {
  return `assignment:act:${delegationId}:${slot}`;
}

export function adminTaskActId(taskId: string): string {
  return `admin_task:act:${taskId}`;
}

export function managerRoaFreshId(delegationId: string): string {
  return `assignment:fresh:roa:${delegationId}`;
}

export function earlierDoneId(source: string, key: string): string {
  return `earlier:${source}:${key}`;
}

export type ParsedReadTarget =
  | { table: "tt_lk"; id: string }
  | { table: "assignment"; id: string };

export function parseReadTarget(compositeId: string): ParsedReadTarget | null {
  if (compositeId.startsWith("tan_tracker:lk:")) {
    return { table: "tt_lk", id: compositeId.slice("tan_tracker:lk:".length) };
  }
  if (compositeId.startsWith("assignment:lk:")) {
    return { table: "assignment", id: compositeId.slice("assignment:lk:".length) };
  }
  return null;
}