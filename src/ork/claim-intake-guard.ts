import type { Pool, PoolClient } from "pg";
import { OrkError } from "./errors";
import { computeClaimIntake, intakeMissingFieldLabels, type IntakeNoDataEntry, type IntakeFlagEntry } from "./claim-intake";
import { loadClaimIntakeSource } from "./claim-intake-load";

type Db = Pool | PoolClient;

export async function assertIntakeCompleteForStageLeave(
  db: Db,
  claimId: string,
  fromStage: string | null,
  toStage: string | null,
): Promise<void> {
  if (fromStage !== "P1" || toStage === "P1" || !toStage) return;
  const src = await loadClaimIntakeSource(db, claimId);
  const intake = computeClaimIntake(src);
  if (!intake.missing.length) return;
  const names = intake.missing.map((m) => m.label).join(", ");
  throw new OrkError(409, "INTAKE_INCOMPLETE", `Этап «Приём» нельзя закрыть. Не хватает: ${names}. Заполните поля или отметьте «Данных нет» в разделе «Данные рекламации».`, {
    missing: intake.missing,
  });
}

export function parseIntakeJsonFields(
  noDataRaw: unknown,
  flagsRaw: unknown,
): { intake_no_data: Record<string, IntakeNoDataEntry>; intake_flags: Record<string, IntakeFlagEntry> } {
  const intake_no_data =
    noDataRaw && typeof noDataRaw === "object" && !Array.isArray(noDataRaw)
      ? (noDataRaw as Record<string, IntakeNoDataEntry>)
      : {};
  const intake_flags =
    flagsRaw && typeof flagsRaw === "object" && !Array.isArray(flagsRaw)
      ? (flagsRaw as Record<string, IntakeFlagEntry>)
      : {};
  return { intake_no_data, intake_flags };
}

export function intakeMissingSummaryForNow(intakeMissingCount: number, labels: string): string | null {
  if (!intakeMissingCount) return null;
  return `Не хватает: ${labels}`;
}