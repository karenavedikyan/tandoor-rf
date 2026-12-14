import { getV3LegalDetail } from "../../clients/v3/detail";
import { listV3Entities } from "../../clients/v3/list";
import { loadV3ScopeSummary } from "../../clients/v3/scope-summary";
import type { McpSession } from "../session";
import { truncateForMcp } from "../truncate";

function parseLimit(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

export async function mcpClientsSearch(session: McpSession, args: Record<string, unknown>) {
  const limit = parseLimit(args.limit, 20, 20);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const result = await listV3Entities(session.accessContext, {
    entity: "legal",
    page: 1,
    pageSize: limit,
    q: query,
  });
  return truncateForMcp({ total: result.total, items: result.items });
}

export async function mcpClientCard(session: McpSession, args: Record<string, unknown>) {
  const guid = typeof args.guid === "string" ? args.guid.trim() : "";
  if (!/^[0-9a-f-]{36}$/i.test(guid)) {
    return { error: { code: "VALIDATION_ERROR", message: "Некорректный guid." } };
  }
  const detail = await getV3LegalDetail(session.accessContext, guid);
  if (detail.access !== "visible") {
    return { error: { code: "FORBIDDEN", message: "Клиент недоступен в зоне доступа." } };
  }
  return truncateForMcp(detail);
}

export async function mcpScopeSummary(session: McpSession) {
  const summary = await loadV3ScopeSummary(session.accessContext, {});
  return truncateForMcp({
    role: session.accessContext.role,
    fullClientBase: session.accessContext.fullClientBase,
    hasScopedClientAccess: session.accessContext.hasScopedClientAccess,
    summary,
  });
}