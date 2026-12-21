import type { Pool } from "pg";
import type { AccessContext } from "../access/types";
import type { UserDto } from "../shared/user";
import { isInternalLkRole } from "../shared/user";
import type { NotificationSummaryResponse, UnifiedNotificationsResponse } from "./types";
import { effectiveNotificationUser, toAssignmentActor, toNotificationActor } from "./effective-actor";
import { buildNotificationCounts } from "./counts";
import { listOrkActItems } from "./sources/ork-act";
import { listTanTrackerActItems } from "./sources/tan-tracker-act";
import { listAssignmentActItems } from "./sources/assignment-act";
import { listAdminTaskActItems } from "./sources/admin-task-act";
import { listStoredFreshAndEarlier } from "./sources/stored";
import { listEarlierDoneItems } from "./sources/earlier-done";

async function listActItems(
  pool: Pool,
  user: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationsResponse["act"]> {
  const act: UnifiedNotificationsResponse["act"] = [];
  const assignmentActor = toAssignmentActor(user);

  act.push(...(await listOrkActItems(pool, user.id)));

  if (isInternalLkRole(user.role)) {
    try {
      act.push(...(await listTanTrackerActItems(pool, user, access)));
    } catch (err) {
      console.error("tan-tracker act notifications unavailable", err);
    }
  }

  if (assignmentActor) {
    act.push(...(await listAssignmentActItems(pool, assignmentActor)));
  }

  if (user.role === "admin") {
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
  const user = effectiveNotificationUser(authUser, access);
  const assignmentActor = toAssignmentActor(user);
  return {
    serverNow: new Date().toISOString(),
    counts: await buildNotificationCounts(pool, user, access, assignmentActor),
  };
}

export async function buildNotificationsFeed(
  pool: Pool,
  authUser: UserDto,
  access: AccessContext,
): Promise<UnifiedNotificationsResponse> {
  const user = effectiveNotificationUser(authUser, access);
  const act = await listActItems(pool, user, access);
  const nActor = toNotificationActor(user, access);
  const assignmentActor = toAssignmentActor(user);
  const stored = await listStoredFreshAndEarlier(pool, nActor, assignmentActor);
  const doneEarlier = await listEarlierDoneItems(pool, user.id);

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