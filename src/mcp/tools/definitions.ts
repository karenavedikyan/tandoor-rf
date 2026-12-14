export const MCP_TOOL_NAMES = [
  "clients_search",
  "client_card",
  "sales_overview",
  "sales_top_clients",
  "sales_top_sku",
  "work_tasks",
  "ork_claims",
  "ork_approvals",
  "scope_summary",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export type McpToolDefinition = {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "clients_search",
    description: "Поиск клиентов (юр. лица) в зоне доступа пользователя токена.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Строка поиска по названию" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 20 },
      },
    },
  },
  {
    name: "client_card",
    description: "Карточка клиента (как /api/clients/v3/detail для legal).",
    inputSchema: {
      type: "object",
      required: ["guid"],
      properties: {
        guid: { type: "string", description: "GUID клиента (legal entity)" },
      },
    },
  },
  {
    name: "sales_overview",
    description: "Сводка продаж за месяц (как v3/sales/overview) в зоне доступа.",
    inputSchema: {
      type: "object",
      required: ["period"],
      properties: {
        period: { type: "string", description: "Месяц YYYY-MM" },
      },
    },
  },
  {
    name: "sales_top_clients",
    description: "Топ клиентов по продажам за месяц.",
    inputSchema: {
      type: "object",
      required: ["period"],
      properties: {
        period: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
    },
  },
  {
    name: "sales_top_sku",
    description: "Топ SKU по продажам за месяц.",
    inputSchema: {
      type: "object",
      required: ["period"],
      properties: {
        period: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
    },
  },
  {
    name: "work_tasks",
    description: "Задачи «Моя работа» в зоне доступа (только чтение).",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "object",
          properties: {
            status: { type: "string", enum: ["open", "completed", "all"] },
            q: { type: "string" },
          },
        },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 25 },
      },
    },
  },
  {
    name: "ork_claims",
    description: "Список рекламаций ОРК по правилам видимости ЛК.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Фильтр: all | waiting_me | overdue" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 25 },
      },
    },
  },
  {
    name: "ork_approvals",
    description: "Согласования ОРК, ожидающие пользователя токена.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "pending (по умолчанию)" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 25 },
      },
    },
  },
  {
    name: "scope_summary",
    description: "Краткая сводка зоны доступа клиентской базы для пользователя токена.",
    inputSchema: { type: "object", properties: {} },
  },
];