import type { AccessContext } from "../access/types";
import type { UserDto } from "../shared/user";
import { isInternalLkRole } from "../shared/user";
import type { AssignmentActor } from "../access/assignments";
import type { NotificationActor } from "./types";

export function effectiveNotificationUser(authUser: UserDto, access: AccessContext): UserDto {
  if (access.preview?.targetUser) {
    return access.preview.targetUser;
  }
  return authUser;
}

export function toAssignmentActor(user: UserDto): AssignmentActor | null {
  if (!isInternalLkRole(user.role)) return null;
  return { id: user.id, role: user.role };
}

export function toNotificationActor(user: UserDto, access: AccessContext): NotificationActor {
  return {
    userId: user.id,
    role: user.role,
    previewReadOnly: Boolean(access.preview?.readOnly),
  };
}