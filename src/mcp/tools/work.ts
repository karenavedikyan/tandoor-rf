import { listWorkQueueForUser } from "../../work/service";
import type { McpSession } from "../session";
import { truncateForMcp } from "../truncate";

function parseLimit(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

export async function mcpWorkTasks(session: McpSession, args: Record<string, unknown>) {
  const limit = parseLimit(args.limit, 50, 25);
  const filter = args.filter && typeof args.filter === "object" && !Array.isArray(args.filter)
    ? (args.filter as Record<string, unknown>)
    : {};
  const statusRaw = filter.status;
  const status =
    statusRaw === "completed" || statusRaw === "all" || statusRaw === "open" ? statusRaw : "open";
  const q = typeof filter.q === "string" ? filter.q.trim() : "";
  const result = await listWorkQueueForUser({
    context: session.accessContext,
    query: {
      q,
      status,
      page: 1,
      pageSize: limit,
    },
    actorDisplayName: "MCP",
  });
  return truncateForMcp({
    state: result.state,
    message: result.message,
    total: result.total,
    items: result.items,
    loadedAt: result.loadedAt,
  });
}