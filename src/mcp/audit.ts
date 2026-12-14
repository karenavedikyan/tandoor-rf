import type { Pool, PoolClient } from "pg";

export type McpAuditEntry = {
  tokenId: string | null;
  tokenLabel: string;
  toolName: string;
  statusCode: number;
  details?: Record<string, unknown>;
};

export async function writeMcpAudit(db: Pool | PoolClient, entry: McpAuditEntry): Promise<void> {
  try {
    await db.query(
      `INSERT INTO mcp_audit_log (token_id, token_label, tool_name, status_code, details)
       VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
      [
        entry.tokenId,
        entry.tokenLabel.slice(0, 120),
        entry.toolName.slice(0, 80),
        entry.statusCode,
        JSON.stringify(entry.details ?? {}),
      ],
    );
  } catch {
    console.error("MCP audit: write failed");
  }
}