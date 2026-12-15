import type { McpToolName } from "../mcp/tools/definitions";

const LABELS: Record<McpToolName, string> = {
  clients_search: "Поиск клиентов",
  client_card: "Карточка клиента",
  sales_overview: "Сводка продаж",
  sales_top_clients: "Топ клиентов",
  sales_top_sku: "Топ SKU",
  work_tasks: "Моя работа",
  ork_claims: "Рекламации ОРК",
  ork_approvals: "Согласования ОРК",
  scope_summary: "Зона доступа",
};

export function lkAnalystToolLabel(name: string): string {
  if ((LABELS as Record<string, string>)[name]) return (LABELS as Record<string, string>)[name]!;
  return name;
}