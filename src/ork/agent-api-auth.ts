import type { Request } from "express";
import type { Pool } from "pg";
import { hashAgentApiKey } from "../agent-chat/keys";
import { constantTimeEqual, loadOrkConfig } from "./config";
import { kbAgentKeyMatches } from "../kb/config";

export type OrkApiAuth =
  | { kind: "coordinator"; agentCode: "coordinator" }
  | {
      kind: "connected";
      agentCode: string;
      agentChatId: string;
      ork_linked: boolean;
      perm_read_claims: boolean;
      perm_write_stage_chat: boolean;
      perm_give_conclusion: boolean;
    };

type AgentChatOrkRow = {
  id: string;
  code: string;
  ork_linked: boolean;
  perm_read_claims: boolean;
  perm_write_stage_chat: boolean;
  perm_give_conclusion: boolean;
};

async function loadChatAgentOrkRow(db: Pool, keyHash: string): Promise<AgentChatOrkRow | null> {
  const r = await db.query<AgentChatOrkRow>(
    `SELECT id::text, code, ork_linked, perm_read_claims, perm_write_stage_chat, perm_give_conclusion
       FROM agent_chat_agents
      WHERE api_key_hash = $1 AND deleted_at IS NULL`,
    [keyHash],
  );
  const row = r.rows[0];
  if (!row || !row.ork_linked) return null;
  return row;
}

export async function resolveOrkApiAuth(req: Request, pool: Pool): Promise<OrkApiAuth | "unauthorized" | "misconfigured"> {
  const header = req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return "unauthorized";
  const token = match[1]!;
  const ork = loadOrkConfig();
  if (ork.agentApiKey && constantTimeEqual(token, ork.agentApiKey)) {
    return { kind: "coordinator", agentCode: "coordinator" };
  }
  if (kbAgentKeyMatches(token)) {
    return "unauthorized";
  }
  const row = await loadChatAgentOrkRow(pool, hashAgentApiKey(token));
  if (!row) return "unauthorized";
  return {
    kind: "connected",
    agentCode: row.code,
    agentChatId: row.id,
    ork_linked: row.ork_linked,
    perm_read_claims: row.perm_read_claims,
    perm_write_stage_chat: row.perm_write_stage_chat,
    perm_give_conclusion: row.perm_give_conclusion,
  };
}

export function orkAuthIsCoordinator(auth: OrkApiAuth): boolean {
  return auth.kind === "coordinator";
}

export function requireOrkReadClaims(auth: OrkApiAuth): boolean {
  if (auth.kind === "coordinator") return true;
  return auth.perm_read_claims;
}

export function requireOrkWriteStageChat(auth: OrkApiAuth): boolean {
  if (auth.kind === "coordinator") return true;
  return auth.perm_write_stage_chat;
}

export function requireOrkGiveConclusion(auth: OrkApiAuth): boolean {
  if (auth.kind === "coordinator") return true;
  return auth.perm_give_conclusion;
}

export type RequestWithOrkAuth = Request & { orkApiAuth?: OrkApiAuth };

export async function touchOrkApiAgentLastSeen(pool: Pool, auth: OrkApiAuth): Promise<void> {
  if (auth.kind === "coordinator") {
    const { touchBuiltinAgentLastSeen } = await import("../agent-chat/last-seen");
    await touchBuiltinAgentLastSeen(pool, "ork");
    return;
  }
  const { touchAgentLastSeenById } = await import("../agent-chat/last-seen");
  await touchAgentLastSeenById(pool, auth.agentChatId);
  await pool.query(`UPDATE ork_agents SET last_seen_at = NOW(), updated_at = NOW() WHERE code = $1`, [auth.agentCode]);
}