import type { Pool } from "pg";
import { OrkError } from "./errors";
import { withTx } from "./service";
import type { AgentBlockInput } from "./validate";
import { parseAgentBlockConclusionInput } from "./validate";

export async function upsertConnectedAgentClaimBlock(
  pool: Pool,
  taskId: number,
  agentCode: string,
  body: unknown,
): Promise<{ claim_id: string; agent_blocks: unknown }> {
  const block = parseAgentBlockConclusionInput(body, agentCode);
  return withTx(pool, async (db) => {
    const row = await db.query<{ id: string; agent_blocks: unknown; archived_at: Date | null; deleted_at: Date | null }>(
      `SELECT id::text, agent_blocks, archived_at, deleted_at FROM ork_claims WHERE b24_task_id = $1 FOR UPDATE`,
      [taskId],
    );
    const claim = row.rows[0];
    if (!claim || claim.archived_at || claim.deleted_at) {
      throw new OrkError(404, "NOT_FOUND", "Претензия не найдена.");
    }
    const prior = Array.isArray(claim.agent_blocks) ? (claim.agent_blocks as AgentBlockInput[]) : [];
    const next = prior.filter((b) => b.agent !== agentCode);
    next.push(block);
    await db.query(`UPDATE ork_claims SET agent_blocks = $2::jsonb, updated_at = NOW() WHERE id = $1::uuid`, [
      claim.id,
      JSON.stringify(next),
    ]);
    return { claim_id: claim.id, agent_blocks: next };
  });
}