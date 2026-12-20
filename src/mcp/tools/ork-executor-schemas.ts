/** JSON Schema for MCP executor tools (mirrors src/ork/validate.ts, documentation only). */

const mediaItem = {
  type: "object",
  required: ["name", "url"],
  properties: {
    name: { type: "string", description: "Название вложения, до 255 символов." },
    url: { type: "string", description: "Ссылка http(s) на файл." },
  },
};

const agentBlock = {
  type: "object",
  required: ["agent"],
  properties: {
    agent: { type: "string", description: "Код агента: латиница и _, 2–32 символа." },
    title: { type: "string", description: "Заголовок блока, до 120 символов." },
    text: { type: "string", description: "Текст блока, до 20000 символов." },
    updated_at: { type: "string", description: "Дата обновления ISO 8601." },
    task: { type: "string", description: "Поручение агенту, до 300 символов." },
    status: { type: "string", enum: ["working", "done"], description: "Статус работы агента." },
    kind: { type: "string", enum: ["result", "proposal"], description: "Вывод (result) или предложение (proposal)." },
  },
};

const draftItem = {
  type: "object",
  required: ["kind", "text"],
  properties: {
    kind: { type: "string", description: "Код черновика: латиница и _, 2–32 символа." },
    text: { type: "string", description: "Текст черновика, до 20000 символов." },
  },
};

export const MCP_ORK_CLAIM_UPSERT_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["b24_task_id", "claim_no"],
  properties: {
    idempotency_key: {
      type: "string",
      description: "Необязательный ключ идемпотентности (латиница, цифры, ._:- до 128 символов).",
    },
    b24_task_id: { type: "integer", description: "ID задачи Битрикс24 (должен совпадать с телом, если указан)." },
    claim_no: { type: "string", description: "Номер рекламации, обязателен, до 64 символов." },
    b24_url: { type: "string", description: "Ссылка на задачу в Б24." },
    created_at: { type: "string", description: "Дата обращения ISO 8601." },
    client: {
      type: "object",
      properties: {
        name: { type: "string", description: "Название клиента, до 300 символов." },
        inn: { type: "string", description: "ИНН, до 20 символов." },
        phone: { type: "string", description: "Телефон, до 40 символов." },
        is_top: { type: "boolean", description: "Клиент ТОП." },
        is_key: { type: "boolean", description: "Ключевой клиент." },
        legal_name: { type: "string", description: "Юрлицо, если нет в 1С." },
        client_category: { type: "string" },
        city: { type: "string" },
        client_status: { type: "string" },
        payment_type: { type: "string" },
        territory: { type: "string" },
        regional_name: { type: "string" },
        rop_name: { type: "string" },
      },
    },
    manager: {
      type: "object",
      properties: {
        name: { type: "string", description: "Менеджер, до 200 символов." },
        b24_id: { type: "integer", description: "ID пользователя Б24 менеджера." },
      },
    },
    fields: {
      type: "object",
      properties: {
        realization_no: { type: "string" },
        realization_date: { type: "string" },
        appeal_date: { type: "string" },
        product: { type: "string", description: "Изделие, до 500 символов." },
        qty: { type: "number", description: "Количество, неотрицательное." },
        defect_reason: { type: "string" },
        organization: { type: "string" },
        client_requirement: { type: "string" },
        media: { type: "array", maxItems: 50, items: mediaItem, description: "До 50 вложений." },
        cause: { type: "string", enum: ["factory", "mech", "service", "supply"] },
        fault: { type: "string", enum: ["factory", "warehouse", "carrier", "manager", "client", "contractor"] },
        decision: { type: "string", enum: ["satisfy", "partial", "refuse"] },
        factory: { type: "string", description: "Фабрика, до 200 символов." },
        defect: { type: "string", description: "Дефект, до 500 символов." },
        service_type: { type: "string", enum: ["delivery", "install"] },
        business_line: { type: "string", enum: ["opt", "retail"] },
      },
    },
    cause: { type: "string", enum: ["factory", "mech", "service", "supply"], description: "Причина (как в fields)." },
    fault: { type: "string", enum: ["factory", "warehouse", "carrier", "manager", "client", "contractor"] },
    decision: { type: "string", enum: ["satisfy", "partial", "refuse"] },
    factory: { type: "string", description: "Фабрика, до 200." },
    defect: { type: "string", description: "Дефект, до 500." },
    service_type: { type: "string", enum: ["delivery", "install"] },
    business_line: { type: "string", enum: ["opt", "retail"] },
    category: { type: "string", enum: ["VH", "MK", "HW", "NP", "SRV"], description: "Категория рекламации." },
    type: { type: "string", enum: ["defect", "mechanical", "unclear"], description: "Тип." },
    stage: { type: "string", description: "Код этапа ОРК (P1, P4, M2, …)." },
    sla: {
      type: "object",
      properties: {
        client_reply_due: { type: "string" },
        materials_due: { type: "string" },
        decision_due: { type: "string" },
        factory_due: { type: "string" },
      },
    },
    amount_estimate: { type: "number", description: "Оценка суммы, неотрицательная." },
    repeat_of: { type: "array", items: { type: "integer" }, description: "ID прошлых рекламаций Б24, до 50." },
    agent_blocks: { type: "array", maxItems: 30, items: agentBlock },
    drafts: { type: "array", maxItems: 20, items: draftItem },
    test_mode: { type: "boolean", description: "Тестовая рекламация." },
    current_agent_code: { type: "string", description: "Текущий агент, латиница и _." },
    agent_status: { type: "string" },
    agent_status_label: { type: "string" },
    srv: {
      type: "object",
      description: "Поля подрядчика (для SRV).",
      properties: {
        contractor_id: { type: "string", description: "UUID подрядчика." },
        contractor_name: { type: "string" },
        act_reference: { type: "string" },
        act_status: { type: "string", enum: ["not_received", "received", "paid"] },
        contractor_responsibility: { type: "string", enum: ["yes", "no", "investigating"] },
        recommendation: {
          type: "string",
          enum: ["", "revisit_contractor", "withhold_payment", "close_without_withhold"],
        },
      },
    },
  },
};

export const MCP_ORK_APPROVAL_REQUEST_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["claim_b24_task_id", "stage", "question"],
  properties: {
    idempotency_key: {
      type: "string",
      description: "Необязательный ключ идемпотентности (латиница, цифры, ._:- до 128 символов).",
    },
    claim_b24_task_id: { type: "integer", description: "ID задачи рекламации в Битрикс24, обязателен." },
    stage: { type: "string", description: "Этап ОРК (код из справочника стадий), обязателен." },
    agent_code: {
      type: "string",
      description: "Необязательный код агента (coordinator, expert_mk, expert_vh, expert_hw, expert_floor, mechanics, client_analyst, deadline_control).",
    },
    approver_roles: {
      type: "array",
      maxItems: 5,
      items: { type: "string" },
      description: "Роли согласующих из ork_profiles (rop нормализуется в sales_head).",
    },
    approver_b24_ids: {
      type: "array",
      maxItems: 5,
      items: { type: "integer" },
      description: "ID согласующих в Битрикс24.",
    },
    section: { type: "string", enum: ["ork"], description: "В релизе 1 только ork." },
    object_type: { type: "string", enum: ["claim"], description: "В релизе 1 только claim." },
    question: { type: "string", description: "Текст запроса, до 2000 символов, обязателен." },
    options: {
      type: "array",
      items: { type: "string", enum: ["ok", "no", "edit"] },
      description: "Варианты ответа; ok обязателен (по умолчанию ok, no, edit).",
    },
    amount: { type: "number", description: "Сумма для порога второго согласующего." },
    draft_kind: { type: "string", description: "Код черновика (латиница и _)." },
    draft_text: { type: "string", description: "Черновик текста, до 20000 символов." },
    due_at: { type: "string", description: "Срок ответа ISO 8601." },
    priority: { type: "string", enum: ["low", "normal", "high", "urgent"], description: "Приоритет." },
  },
};

export const MCP_IDEMPOTENCY_KEY_PROPERTY = {
  idempotency_key: {
    type: "string",
    description: "Необязательный ключ идемпотентности (латиница, цифры, ._:- до 128 символов).",
  },
} as const;