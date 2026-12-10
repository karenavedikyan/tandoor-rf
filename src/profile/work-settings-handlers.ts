import type { Response } from "express";
import { getPool, query } from "../db/pool";
import { setNoStore } from "../http/no-store";
import { apiError, ERROR_CODES } from "../shared/errors";
import type { AuthenticatedRequest } from "../middleware/auth";
import { withTransaction } from "../access/db";
import { loadUserWorkSettings, patchUserWorkSettings } from "../ork/work-settings";

export async function getWorkSettingsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const pool = getPool();
  if (!pool) {
    res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
    return;
  }
  const settings = await loadUserWorkSettings(pool, req.authUser!.id);
  const deputies = await query<{ id: string; full_name: string; role: string }>(
    `SELECT id::text, full_name, role FROM users
      WHERE status = 'active' AND id <> $1::uuid
      ORDER BY full_name`,
    [req.authUser!.id],
  );
  setNoStore(res);
  res.status(200).json({ settings, deputies: deputies.rows });
}

export async function patchWorkSettingsHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const pool = getPool();
  if (!pool) {
    res.status(503).json(apiError(ERROR_CODES.SERVICE_UNAVAILABLE, "База данных недоступна."));
    return;
  }
  try {
    const settings = await withTransaction(async (client) =>
      patchUserWorkSettings(client, req.authUser!.id, req.authUser!.id, {
        workStart: typeof body.workStart === "string" ? body.workStart : undefined,
        workEnd: typeof body.workEnd === "string" ? body.workEnd : undefined,
        deputyUserId: body.deputyUserId === null ? null : typeof body.deputyUserId === "string" ? body.deputyUserId : undefined,
        absent: typeof body.absent === "boolean" ? body.absent : undefined,
        urgentOutsideHours: typeof body.urgentOutsideHours === "boolean" ? body.urgentOutsideHours : undefined,
      }),
    );
    setNoStore(res);
    res.status(200).json({ settings });
  } catch (err) {
    const http = (err as { http?: number }).http ?? 400;
    setNoStore(res);
    res.status(http).json(apiError(ERROR_CODES.VALIDATION_ERROR, (err as Error).message));
  }
}