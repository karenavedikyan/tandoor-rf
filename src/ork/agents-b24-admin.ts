import type { Pool } from "pg";
import { orkB24CallWithRetries } from "./b24-events/b24-read";
import { writeOrkAudit } from "./audit";
import { OrkError } from "./errors";
import { listOrkAgentsB24ForSettings } from "./agents-b24-catalog";

function parseB24UserIdInput(v: unknown): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 999999999) {
    throw new OrkError(422, "VALIDATION_ERROR", "Номер сотрудника: целое число от 1 до 999999999.");
  }
  return v;
}

async function findLkUserConflictingB24Id(
  pool: Pool,
  b24UserId: number,
): Promise<string | null> {
  const r = await pool.query<{ full_name: string }>(
    `SELECT u.full_name FROM users u
      LEFT JOIN ork_profiles p ON p.user_id = u.id
     WHERE u.b24_user_id = $1 OR p.b24_user_id = $1
     LIMIT 1`,
    [b24UserId],
  );
  return r.rows[0]?.full_name ?? null;
}

export async function getOrkB24Agents(pool: Pool) {
  return listOrkAgentsB24ForSettings(pool);
}

export async function putOrkB24Agent(
  pool: Pool,
  agentCode: string,
  body: unknown,
  actorUserId: string,
): Promise<{ agent_code: string; b24_user_id: number | null; b24_user_name: string }> {
  if (!body || typeof body !== "object") {
    throw new OrkError(422, "VALIDATION_ERROR", "Ожидается JSON-объект.");
  }
  const b24UserId = parseB24UserIdInput((body as { b24_user_id?: unknown }).b24_user_id);
  const agent = await pool.query<{ code: string; title: string; b24_user_id: string | null }>(
    `SELECT code, title, b24_user_id::text FROM ork_agents WHERE section = 'ork' AND code = $1 AND active`,
    [agentCode],
  );
  if (!agent.rows[0]) throw new OrkError(404, "NOT_FOUND", "Агент не найден.");

  const priorId = agent.rows[0].b24_user_id ? Number(agent.rows[0].b24_user_id) : null;

  if (b24UserId !== null) {
    const taken = await pool.query<{ code: string; title: string }>(
      `SELECT code, title FROM ork_agents WHERE b24_user_id = $1 AND code <> $2 LIMIT 1`,
      [b24UserId, agentCode],
    );
    if (taken.rows[0]) {
      const label = taken.rows[0].title?.trim() || taken.rows[0].code;
      throw new OrkError(409, "B24_USER_TAKEN", `Этот номер уже привязан к агенту «${label}».`);
    }
    const lkName = await findLkUserConflictingB24Id(pool, b24UserId);
    if (lkName) {
      throw new OrkError(
        409,
        "B24_USER_LK_STAFF",
        `Этот номер принадлежит сотруднику ${lkName}, агенту нужен отдельный сотрудник в Битрикс24`,
      );
    }
    const userGet = await orkB24CallWithRetries("user.get", { ID: b24UserId });
    if (!userGet.ok) {
      throw new OrkError(502, "B24_UNAVAILABLE", "Не удалось проверить сотрудника в Битрикс24. Попробуйте позже.");
    }
    const users = Array.isArray(userGet.result) ? userGet.result : userGet.result ? [userGet.result] : [];
    const rec = users[0] as Record<string, unknown> | undefined;
    if (!rec) {
      throw new OrkError(404, "B24_USER_NOT_FOUND", "Сотрудник не найден в Битрикс24.");
    }
    const nameParts = [rec.NAME, rec.LAST_NAME].filter(Boolean).map(String);
    const b24Name = nameParts.join(" ").trim().slice(0, 200);
    if (!b24Name) {
      throw new OrkError(404, "B24_USER_NOT_FOUND", "Сотрудник не найден в Битрикс24.");
    }
    await pool.query(
      `UPDATE ork_agents SET b24_user_id = $2, b24_user_name = $3, updated_at = NOW() WHERE code = $1 AND section = 'ork'`,
      [agentCode, b24UserId, b24Name],
    );
    await writeOrkAudit(pool, {
      channel: "lk",
      action: priorId ? "b24.agent_linked" : "b24.agent_linked",
      actorUserId,
      target: agentCode,
      details: { b24_user_id: b24UserId, b24_user_name: b24Name },
    });
    return { agent_code: agentCode, b24_user_id: b24UserId, b24_user_name: b24Name };
  }

  if (priorId === null && agent.rows[0].b24_user_id === null) {
    return { agent_code: agentCode, b24_user_id: null, b24_user_name: "" };
  }
  await pool.query(
    `UPDATE ork_agents SET b24_user_id = NULL, b24_user_name = '', updated_at = NOW() WHERE code = $1 AND section = 'ork'`,
    [agentCode],
  );
  if (priorId !== null) {
    await writeOrkAudit(pool, {
      channel: "lk",
      action: "b24.agent_unlinked",
      actorUserId,
      target: agentCode,
      details: { prior_b24_user_id: priorId },
    });
  }
  return { agent_code: agentCode, b24_user_id: null, b24_user_name: "" };
}