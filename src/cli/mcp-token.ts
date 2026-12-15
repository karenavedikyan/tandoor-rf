import { Pool } from "pg";
import { createPgPoolOptions } from "../config/pg-ssl";
import { getDatabaseUrl } from "../config";
import { createMcpToken, revokeMcpToken } from "../mcp/tokens";

type Cmd = "create" | "revoke" | "list";

function readFlag(argv: string[], name: string): string | undefined {
  const withEq = argv.find((arg) => arg.startsWith(`${name}=`));
  if (withEq) return withEq.slice(name.length + 1);
  const index = argv.indexOf(name);
  if (index >= 0) return argv[index + 1];
  return undefined;
}

function parseCmd(argv: string[]): {
  cmd: Cmd;
  userId?: string;
  label?: string;
  createdBy?: string;
  tokenId?: string;
  expiresDays?: number;
  orkExecutor?: boolean;
} {
  const cmd = argv[2];
  if (cmd !== "create" && cmd !== "revoke" && cmd !== "list") {
    throw new Error(
      "Usage: mcp-token create --user-id <uuid> --label <text> --created-by <admin-uuid> [--expires-days N] [--ork-executor]\n" +
        "       mcp-token revoke --token-id <uuid> --created-by <admin-uuid>\n" +
        "       mcp-token list --created-by <admin-uuid>",
    );
  }
  const expiresRaw = readFlag(argv, "--expires-days");
  const expiresDays = expiresRaw ? Number(expiresRaw) : undefined;
  return {
    cmd,
    userId: readFlag(argv, "--user-id"),
    label: readFlag(argv, "--label"),
    createdBy: readFlag(argv, "--created-by"),
    tokenId: readFlag(argv, "--token-id"),
    expiresDays: Number.isFinite(expiresDays) ? expiresDays : undefined,
    orkExecutor: argv.includes("--ork-executor"),
  };
}

async function assertAdmin(pool: Pool, userId: string): Promise<void> {
  const r = await pool.query<{ role: string; status: string }>(
    `SELECT role, status FROM users WHERE id = $1::uuid`,
    [userId],
  );
  const row = r.rows[0];
  if (!row || row.status !== "active" || row.role !== "admin") {
    throw new Error("created-by must be an active admin user.");
  }
}

async function assertStage1Target(pool: Pool, userId: string): Promise<void> {
  const r = await pool.query<{ role: string; status: string }>(
    `SELECT role, status FROM users WHERE id = $1::uuid`,
    [userId],
  );
  const row = r.rows[0];
  if (!row || row.status !== "active") {
    throw new Error("Token user must be active.");
  }
  if (row.role !== "admin" && row.role !== "director") {
    throw new Error("Stage 1: token user role must be admin or director.");
  }
}

async function main(): Promise<void> {
  const args = parseCmd(process.argv);
  const databaseUrl = getDatabaseUrl();
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  if (!args.createdBy) throw new Error("--created-by is required.");

  const pgOptions = createPgPoolOptions(databaseUrl);
  const pool = new Pool({
    connectionString: pgOptions.connectionString,
    max: 1,
    ssl: pgOptions.ssl === false ? false : pgOptions.ssl,
  });

  try {
    await assertAdmin(pool, args.createdBy);
    if (args.cmd === "create") {
      if (!args.userId || !args.label) throw new Error("--user-id and --label are required.");
      await assertStage1Target(pool, args.userId);
      const expiresAt =
        args.expiresDays && args.expiresDays > 0
          ? new Date(Date.now() + args.expiresDays * 86_400_000)
          : null;
      const { tokenId, token } = await createMcpToken(pool, {
        userId: args.userId,
        label: args.label,
        createdBy: args.createdBy,
        expiresAt,
        orkExecutor: args.orkExecutor === true,
      });
      console.log(JSON.stringify({ status: "ok", tokenId, userId: args.userId, label: args.label }, null, 2));
      console.error("TOKEN (shown once — store securely, not in logs or chat):");
      console.error(token);
      return;
    }
    if (args.cmd === "revoke") {
      if (!args.tokenId) throw new Error("--token-id is required.");
      const ok = await revokeMcpToken(pool, args.tokenId);
      console.log(JSON.stringify({ status: ok ? "ok" : "not_found", tokenId: args.tokenId }));
      if (!ok) process.exitCode = 1;
      return;
    }
    const rows = await pool.query(
      `SELECT id::text, user_id::text, label, created_at, last_used_at, revoked_at, expires_at
         FROM mcp_tokens
        ORDER BY created_at DESC
        LIMIT 200`,
    );
    console.log(JSON.stringify({ items: rows.rows }, null, 2));
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});