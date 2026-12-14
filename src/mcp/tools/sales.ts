import {
  listSalesSectionClientRows,
  listSalesSectionSkuRows,
  loadSalesSectionOverview,
  type SalesSectionTerritory,
} from "../../clients/v3/sales-section";
import type { McpSession } from "../session";
import { truncateForMcp } from "../truncate";

const EMPTY_TERRITORY: SalesSectionTerritory = {};

function parseLimit(raw: unknown, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

function parsePeriod(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const period = raw.trim();
  return /^\d{4}-\d{2}$/.test(period) ? period : null;
}

export async function mcpSalesOverview(session: McpSession, args: Record<string, unknown>) {
  const period = parsePeriod(args.period);
  if (!period) {
    return { error: { code: "VALIDATION_ERROR", message: "Укажите period в формате YYYY-MM." } };
  }
  const overview = await loadSalesSectionOverview(session.accessContext, period, EMPTY_TERRITORY);
  if (overview === "invalid_month") {
    return { error: { code: "VALIDATION_ERROR", message: "Некорректный period." } };
  }
  return truncateForMcp({ overview });
}

export async function mcpSalesTopClients(session: McpSession, args: Record<string, unknown>) {
  const period = parsePeriod(args.period);
  if (!period) {
    return { error: { code: "VALIDATION_ERROR", message: "Укажите period в формате YYYY-MM." } };
  }
  const limit = parseLimit(args.limit, 20, 10);
  const overview = await loadSalesSectionOverview(session.accessContext, period, EMPTY_TERRITORY);
  if (overview === "invalid_month") {
    return { error: { code: "VALIDATION_ERROR", message: "Некорректный period." } };
  }
  const topCategory = overview.categories[0]?.productType;
  if (!topCategory) {
    return truncateForMcp({ items: [], period });
  }
  const rows = await listSalesSectionClientRows(
    session.accessContext,
    EMPTY_TERRITORY,
    period,
    topCategory,
    "00000000-0000-4000-8000-000000000000",
    "sales",
  );
  if (rows === "invalid_month") {
    return truncateForMcp({ items: [], period, note: "Детализация по клиентам недоступна для периода." });
  }
  return truncateForMcp({ period, items: rows.slice(0, limit) });
}

export async function mcpSalesTopSku(session: McpSession, args: Record<string, unknown>) {
  const period = parsePeriod(args.period);
  if (!period) {
    return { error: { code: "VALIDATION_ERROR", message: "Укажите period в формате YYYY-MM." } };
  }
  const limit = parseLimit(args.limit, 20, 10);
  const overview = await loadSalesSectionOverview(session.accessContext, period, EMPTY_TERRITORY);
  if (overview === "invalid_month") {
    return { error: { code: "VALIDATION_ERROR", message: "Некорректный period." } };
  }
  const topCategory = overview.categories[0]?.productType;
  if (!topCategory) {
    return truncateForMcp({ items: [], period });
  }
  const rows = await listSalesSectionSkuRows(
    session.accessContext,
    EMPTY_TERRITORY,
    period,
    topCategory,
    "sales",
  );
  if (rows === "invalid_month" || rows === "no_items_source") {
    return truncateForMcp({ items: [], period, note: "Детализация по SKU недоступна для периода." });
  }
  return truncateForMcp({ period, items: rows.slice(0, limit) });
}