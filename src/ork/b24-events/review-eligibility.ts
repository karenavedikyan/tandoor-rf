import type { Pool, PoolClient } from "pg";
import { OrkError } from "../errors";
import { loadIntakeCoordinatorB24UserId } from "../agents-b24-catalog";
import { titleHasPretensionMarker } from "./parse";
import { isOrkStaffB24Responsible, type OrkStaffB24Member } from "./staff";

type Db = Pool | PoolClient;

export type B24AutoClaimIneligibleReason = "no_pretension_marker" | "no_responsible" | "executor_not_staff";

export type B24AutoClaimEligibility =
  | { eligible: true; mode: "coordinator" }
  | { eligible: true; mode: "staff"; staff: OrkStaffB24Member }
  | {
      eligible: false;
      reason: B24AutoClaimIneligibleReason;
      contextReason: string;
      showStaffSettingsHint: boolean;
    };

const CONTEXT_REASON: Record<B24AutoClaimIneligibleReason, string> = {
  no_pretension_marker: "В названии нет метки претензии",
  no_responsible: "Исполнитель задачи не указан",
  executor_not_staff: "Исполнитель не входит в список сотрудников ОРК",
};

export async function assessB24AutoClaimEligibility(
  db: Db,
  input: { title: string; responsibleB24Id: number | null },
): Promise<B24AutoClaimEligibility> {
  const coordId = await loadIntakeCoordinatorB24UserId(db);
  if (coordId && input.responsibleB24Id === coordId) {
    return { eligible: true, mode: "coordinator" };
  }
  const hasPret = titleHasPretensionMarker(input.title);
  if (!hasPret) {
    return {
      eligible: false,
      reason: "no_pretension_marker",
      contextReason: CONTEXT_REASON.no_pretension_marker,
      showStaffSettingsHint: false,
    };
  }
  if (input.responsibleB24Id == null) {
    return {
      eligible: false,
      reason: "no_responsible",
      contextReason: CONTEXT_REASON.no_responsible,
      showStaffSettingsHint: true,
    };
  }
  const staff = await isOrkStaffB24Responsible(db, input.responsibleB24Id);
  if (!staff) {
    return {
      eligible: false,
      reason: "executor_not_staff",
      contextReason: CONTEXT_REASON.executor_not_staff,
      showStaffSettingsHint: true,
    };
  }
  return { eligible: true, mode: "staff", staff };
}

/** Same rejection rules as automatic reprocess (API wording unchanged). */
export function orkErrorForIneligibleAutoClaim(eligibility: Extract<B24AutoClaimEligibility, { eligible: false }>): OrkError {
  if (eligibility.reason === "no_pretension_marker") {
    return new OrkError(
      409,
      "EXECUTOR_NOT_ELIGIBLE",
      "Автосоздание возможно только для задач с маркером претензии и подходящим исполнителем ОРК.",
    );
  }
  return new OrkError(
    409,
    "EXECUTOR_NOT_ELIGIBLE",
    "Исполнитель задачи не входит в список сотрудников ОРК для автосоздания.",
  );
}