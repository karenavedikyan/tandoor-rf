import {
  MCP_IDEMPOTENCY_KEY_PROPERTY,
  MCP_ORK_APPROVAL_REQUEST_SCHEMA,
  MCP_ORK_CLAIM_UPSERT_SCHEMA,
} from "./ork-executor-schemas";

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

export const MCP_ORK_EXECUTOR_TOOL_NAMES = [
  "ork_claim_get",
  "ork_executor_status",
  "ork_events",
  "ork_event_ack",
  "ork_claim_upsert",
  "ork_claim_log",
  "ork_approval_request",
  "ork_approval_cancel",
  "ork_approval_rules",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
export type McpOrkExecutorToolName = (typeof MCP_ORK_EXECUTOR_TOOL_NAMES)[number];
export type McpAnyToolName = McpToolName | McpOrkExecutorToolName;

export type McpToolDefinition = {
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type McpOrkExecutorToolDefinition = {
  name: McpOrkExecutorToolName;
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

export const MCP_ORK_EXECUTOR_TOOL_DEFINITIONS: McpOrkExecutorToolDefinition[] = [
  {
    name: "ork_executor_status",
    description: "Кто сейчас исполнитель ОРК: agents или cowork.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ork_events",
    description: "Недоставленные события очереди вебхука ОРК (pending и failed; не помечает прочитанными).",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
    },
  },
  {
    name: "ork_event_ack",
    description: "Подтвердить получение события очереди (delivered, consumed_by=cowork).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "integer", description: "id строки ork_agent_webhook_outbox" } },
    },
  },
  {
    name: "ork_claim_get",
    description: "Снимок рекламации для исполнителя (как GET /api/ork/v1/claims/:taskId).",
    inputSchema: {
      type: "object",
      required: ["b24_task_id"],
      properties: {
        b24_task_id: { type: "integer", description: "ID задачи Битрикс24." },
      },
    },
  },
  {
    name: "ork_claim_upsert",
    description: "Создать или обновить рекламацию ОРК (как PUT /api/ork/v1/claims/:taskId).",
    inputSchema: MCP_ORK_CLAIM_UPSERT_SCHEMA,
  },
  {
    name: "ork_claim_log",
    description: "Добавить запись в лог рекламации (как POST /api/ork/v1/claims/:taskId/log).",
    inputSchema: {
      type: "object",
      required: ["b24_task_id", "text"],
      properties: {
        ...MCP_IDEMPOTENCY_KEY_PROPERTY,
        b24_task_id: { type: "integer", description: "ID задачи Битрикс24." },
        text: { type: "string", description: "Текст записи, до 20000 символов." },
        agent_code: {
          type: "string",
          description: "Необязательный код агента (один из 8 кодов ОРК).",
        },
      },
    },
  },
  {
    name: "ork_approval_request",
    description: "Создать запрос согласования (как POST /api/ork/v1/approvals).",
    inputSchema: MCP_ORK_APPROVAL_REQUEST_SCHEMA,
  },
  {
    name: "ork_approval_cancel",
    description: "Отменить согласование (как POST /api/ork/v1/approvals/:id/cancel).",
    inputSchema: {
      type: "object",
      required: ["approval_id"],
      properties: {
        ...MCP_IDEMPOTENCY_KEY_PROPERTY,
        approval_id: { type: "string", description: "ID согласования apr_…" },
      },
    },
  },
  {
    name: "ork_approval_rules",
    description: "Правила согласований для исполнителя ОРК.",
    inputSchema: { type: "object", properties: {} },
  },
];