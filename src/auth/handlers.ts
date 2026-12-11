import type { Request, Response } from "express";
import { buildSessionCookie, clearSessionCookie, parseSessionToken } from "./cookie";
import { clearLoginFailuresForEmail, reserveLoginAttempt } from "./rate-limit";
import {
  createSessionIfPasswordUnchanged,
  revokeSessionByToken,
} from "./session";
import {
  DUMMY_PASSWORD_HASH,
  passwordByteLength,
  verifyPassword,
} from "./password";
import { query } from "../db/pool";
import { normalizeEmail } from "../validation/email";
import { getClientIp } from "../http/request-ip";
import { setNoStore } from "../http/no-store";
import { apiError, ERROR_CODES } from "../shared/errors";
import { toUserDto, type UserDto } from "../shared/user";
import type { AuthenticatedRequest } from "../middleware/auth";
import { resolvePreviewState } from "../access/preview";

const INVALID_CREDENTIALS_MESSAGE = "Неверный email или пароль.";

async function sendUserWithPreview(req: AuthenticatedRequest, res: Response): Promise<void> {
  const preview = await resolvePreviewState(req.sessionId);
  setNoStore(res);
  res.status(200).json({ user: req.authUser!, preview });
}

export async function loginHandler(req: Request, res: Response): Promise<void> {
  const body = req.body as { email?: unknown; password?: unknown } | undefined;
  const email = typeof body?.email === "string" ? normalizeEmail(body.email) : null;
  const password = typeof body?.password === "string" ? body.password : "";

  if (!email) {
    setNoStore(res);
    res.status(400).json(
      apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите корректный email."),
    );
    return;
  }

  if (!password) {
    setNoStore(res);
    res.status(400).json(
      apiError(ERROR_CODES.VALIDATION_ERROR, "Укажите пароль."),
    );
    return;
  }

  const ip = getClientIp(req);
  const rateLimit = await reserveLoginAttempt(email, ip);
  if (!rateLimit.allowed) {
    setNoStore(res);
    res.set("Retry-After", String(rateLimit.retryAfterSec));
    res.status(429).json(
      apiError(
        ERROR_CODES.RATE_LIMITED,
        "Слишком много попыток входа. Повторите позже.",
      ),
    );
    return;
  }

  const userResult = await query<{
    id: string;
    email: string;
    full_name: string;
    phone: string | null;
    role: string;
    status: string;
    last_login_at: Date | null;
    password_hash: string;
    password_must_change: boolean;
    b24_user_id: string | null;
    ork_b24_user_id: string | null;
    ork_profile_active: boolean | null;
  }>(
    `
      SELECT
        u.id, u.email, u.full_name, u.phone, u.role, u.status, u.last_login_at, u.password_hash,
        u.password_must_change, u.b24_user_id::text, p.b24_user_id::text AS ork_b24_user_id, p.active AS ork_profile_active
      FROM users u
      LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE LOWER(BTRIM(u.email)) = $1
      LIMIT 1
    `,
    [email],
  );

  const user = userResult.rows[0];
  if (passwordByteLength(password) > 72) {
    setNoStore(res);
    res.status(401).json(
      apiError(ERROR_CODES.INVALID_CREDENTIALS, INVALID_CREDENTIALS_MESSAGE),
    );
    return;
  }

  const hashToVerify =
    user && user.status === "active" ? user.password_hash : DUMMY_PASSWORD_HASH;
  const passwordOk = await verifyPassword(password, hashToVerify);

  if (!user || user.status !== "active" || !passwordOk) {
    setNoStore(res);
    res.status(401).json(
      apiError(ERROR_CODES.INVALID_CREDENTIALS, INVALID_CREDENTIALS_MESSAGE),
    );
    return;
  }

  const session = await createSessionIfPasswordUnchanged(user.id, user.password_hash);
  if (!session) {
    setNoStore(res);
    res.status(401).json(apiError(ERROR_CODES.INVALID_CREDENTIALS, INVALID_CREDENTIALS_MESSAGE));
    return;
  }
  await clearLoginFailuresForEmail(email);
  await query(
    `
      UPDATE users
      SET last_login_at = NOW(), updated_at = NOW()
      WHERE id = $1
    `,
    [user.id],
  );

  const refreshed = await query<{
    id: string;
    email: string;
    full_name: string;
    phone: string | null;
    role: string;
    status: string;
    last_login_at: Date | null;
    password_must_change: boolean;
    b24_user_id: string | null;
    ork_b24_user_id: string | null;
    ork_profile_active: boolean | null;
  }>(
    `
      SELECT
        u.id, u.email, u.full_name, u.phone, u.role, u.status, u.last_login_at, u.password_must_change,
        u.b24_user_id::text, p.b24_user_id::text AS ork_b24_user_id, p.active AS ork_profile_active
      FROM users u
      LEFT JOIN ork_profiles p ON p.user_id = u.id
      WHERE u.id = $1
    `,
    [user.id],
  );

  setNoStore(res);
  res.set("Set-Cookie", buildSessionCookie(session.token));
  res.status(200).json({ user: toUserDto(refreshed.rows[0]!) });
}

export async function logoutHandler(req: Request, res: Response): Promise<void> {
  const token = parseSessionToken(req.headers.cookie);
  if (token) {
    try {
      await revokeSessionByToken(token);
    } catch {
      setNoStore(res);
      res.status(503).json(
        apiError(
          ERROR_CODES.SERVICE_UNAVAILABLE,
          "Не удалось завершить выход. Повторите попытку.",
        ),
      );
      return;
    }
  }

  setNoStore(res);
  res.set("Set-Cookie", clearSessionCookie());
  res.status(200).json({ ok: true });
}

export async function meHandler(req: AuthenticatedRequest, res: Response): Promise<void> {
  await sendUserWithPreview(req, res);
}
