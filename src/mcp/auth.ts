import type { Pool } from "pg";
import { loadAccessContext } from "../access/context";
import type { McpSession } from "./session";
import { authenticateMcpBearer } from "./tokens";

export type McpAuthResult =
  | { ok: true; session: McpSession }
  | { ok: false; status: 401 | 403; code: string; message: string };

export async function resolveMcpSession(pool: Pool, authorizationHeader: string | undefined): Promise<McpAuthResult> {
  const header = authorizationHeader ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) {
    return { ok: false, status: 401, code: "UNAUTHORIZED", message: "Требуется Bearer-токен MCP." };
  }
  const tokenRow = await authenticateMcpBearer(pool, match[1]!);
  if (!tokenRow) {
    return { ok: false, status: 401, code: "UNAUTHORIZED", message: "Неверный или отозванный токен." };
  }
  const accessContext = await loadAccessContext(tokenRow.user_id);
  if (accessContext.status !== "active") {
    return { ok: false, status: 403, code: "FORBIDDEN", message: "Пользователь токена отключён." };
  }
  return { ok: true, session: { token: tokenRow, accessContext } };
}