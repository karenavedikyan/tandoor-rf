import type { Pool } from "pg";
import type { AccessContext } from "../access/types";
import type { UserDto } from "../shared/user";
import { isInternalLkRole } from "../shared/user";
import type { AssignmentActor } from "../access/assignments";
import type { NotificationActor, NotificationSummaryResponse, UnifiedNotificationsResponse } from "./types";
import { listOrkActItems } from "./sources/ork-act";
import { listTanTrackerActItems } from "./sources/tan-tracker-act";
import { listAssignmentActItems } from "./sources/assignment-act";
import { listAdminTaskActItems } from "./sources/admin-task-act";
import { listStoredFreshAndEarlier } from "./sources/stored";
import { listEarlierDoneItems } from "./sources/earlier-done";

function toAssignmentActor(user: UserDto): AssignmentActor | null {
  if (!isInternalLkRole(user.role)) return null;
  return { id: user.id, role: user.role };
}

function toNotificationActor(user: UserDto, access: AccessContext): NotificationActor {
  return {
    userId: user.id,
    role: user.role,
    previewReadOnly: Boolean(access.preview?.readOnly),
  };
}

async function countAct(pool: Pool, authUser: UserDto, access: AccessContext): Promise<UnifiedNotificationsResponse["act"]> {
  const act: UnifiedNotificationsResponse["act"] = [];
  const assignmentActor = toAssignmentActor(authUser);

  act.push(...(await listOrkActItems(pool, authUser.id)));

  if (isInternalLkRole(authUser.role)) {
    try {
      act.push(...(await listTanTrackerActItems(pool, authUser, access)));
    } catch {
      /* Tan-tracker optional */
    }
  }

  if (assignmentActor) {
    act.push(...(await listAssignmentActItems(pool, assignmentActor)));
  }

  if (authUser.role === "admin") {
    act.push(...(await listAdminTaskActItems(pool)));
  }

  act.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return act.slice(0, 100);
}

export async function buildNotificationSummary(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<NotificationSummaryResponse> {
  const act = await countAct(pool, authUser, access);
  const nActor = toNotificationActor(authUser, access);
  const assignmentActor = toAssignmentActor(authUser);
  const stored = await listStoredFreshAndEarlier(pool, nActor, assignmentActor);
  return {
    serverNow: new Date().toISOString(),
    counts: { act: act.length, fresh: stored.fresh.filter((x) => x.state === "new").length },
  };
}

export async function buildNotificationsFeed(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationsResponse> {
  const act = await countAct(pool, authUser, access);
  const nActor = toNotificationActor(authUser, access);
  const assignmentActor = toAssignmentActor(authUser);
  const stored = await listStoredFreshAndEarlier(pool, nActor, assignmentActor);
  const doneEarlier = await listEarlierDoneItems(pool, authUser.id);

  const earlierMap = new Map<string, UnifiedNotificationsResponse["earlier"][number]>();
  for (const row of [...stored.earlier, ...doneEarlier]) {
    earlierMap.set(row.id, row);
  }
  const earlier = [...earlierMap.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const fresh = stored.fresh.filter((x) => x.state === "new");

  return {
    serverNow: new Date().toISOString(),
    counts: { act: act.length, fresh: fresh.length },
    act,
    fresh: fresh.slice(0, 50),
    earlier: earlier.slice(0, 20),
    freshTotal: fresh.length,
    earlierTotal: earlier.length,
  };
}