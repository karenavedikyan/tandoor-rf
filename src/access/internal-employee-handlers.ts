import type { Response } from "express";
import type { AuthenticatedRequest } from "../middleware/auth";
import { setNoStore } from "../http/no-store";
import { apiError, ERROR_CODES } from "../shared/errors";
import { AccessServiceError } from "./db";
import {
  acceptEmployeeInvite,
  adminDisableEmployee,
  adminEnableEmployee,
  adminIssueEmployeeTemporaryPassword,
  adminPatchEmployee,
  adminSetEmployeeB24,
  createInternalEmployee,
  listInternalEmployees,
  parseCreateEmployeeBody,
} from "./internal-employee";
import { isValidUuidParam } from "../clients/uuid-param";

function handleError(res: Response, error: unknown): void {
  setNoStore(res);
  if (error instanceof AccessServiceError) {
    const status =
      error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : error.code === "FORBIDDEN" ? 403 : 400;
    res.status(status).json(apiError(ERROR_CODES.VALIDATION_ERROR, error.message));
    return;
  }
  throw error;
}

export async function listInternalEmployeesHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const missingOnly = req.query.missingB24 === "1" || req.query.missingB24 === "true";
    const items = await listInternalEmployees(missingOnly);
    setNoStore(res);
    res.status(200).json({ items });
  } catch (error) {
    handleError(res, error);
  }
}

export async function createInternalEmployeeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    const body = parseCreateEmployeeBody(req.body);
    const result = await createInternalEmployee({ ...body, actorUserId: req.authUser!.id });
    setNoStore(res);
    res.status(201).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

function parseTargetUserId(req: AuthenticatedRequest, res: Response): string | null {
  const userId = String(req.params.userId ?? "").trim().toLowerCase();
  if (!isValidUuidParam(userId)) {
    setNoStore(res);
    res.status(400).json(apiError(ERROR_CODES.VALIDATION_ERROR, "Некорректный пользователь."));
    return null;
  }
  return userId;
}

export async function issueEmployeeTemporaryPasswordHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = parseTargetUserId(req, res);
  if (!userId) return;
  try {
    const result = await adminIssueEmployeeTemporaryPassword(req.authUser!.id, userId);
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

export async function patchInternalEmployeeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = parseTargetUserId(req, res);
  if (!userId) return;
  try {
    const result = await adminPatchEmployee(req.authUser!.id, userId, req.body);
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

export async function disableInternalEmployeeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = parseTargetUserId(req, res);
  if (!userId) return;
  try {
    const result = await adminDisableEmployee(req.authUser!.id, userId);
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

export async function enableInternalEmployeeHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = parseTargetUserId(req, res);
  if (!userId) return;
  try {
    const result = await adminEnableEmployee(req.authUser!.id, userId);
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

export async function patchInternalEmployeeB24Handler(req: AuthenticatedRequest, res: Response): Promise<void> {
  const userId = parseTargetUserId(req, res);
  if (!userId) return;
  try {
    const result = await adminSetEmployeeB24(req.authUser!.id, userId, (req.body as Record<string, unknown>)?.b24UserId
      ?? (req.body as Record<string, unknown>)?.b24_user_id);
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}

export async function acceptEmployeeInviteHandler(req: import("express").Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  try {
    const result = await acceptEmployeeInvite({
      token: String(body.token ?? ""),
      password: String(body.password ?? ""),
      b24UserId: body.b24UserId ?? body.b24_user_id,
    });
    setNoStore(res);
    res.status(200).json(result);
  } catch (error) {
    handleError(res, error);
  }
}