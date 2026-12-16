/** Agent-maintained claim attributes (stored in ork_claims.fields JSONB). */

export const CLAIM_CAUSE_VALUES = ["factory", "mech", "service", "supply"] as const;
export type ClaimCause = (typeof CLAIM_CAUSE_VALUES)[number];

export const CLAIM_FAULT_VALUES = ["factory", "warehouse", "carrier", "manager", "client", "contractor"] as const;
export type ClaimFault = (typeof CLAIM_FAULT_VALUES)[number];

export const CLAIM_DECISION_VALUES = ["satisfy", "partial", "refuse"] as const;
export type ClaimDecision = (typeof CLAIM_DECISION_VALUES)[number];

export const CLAIM_SERVICE_TYPE_VALUES = ["delivery", "install"] as const;
export type ClaimServiceType = (typeof CLAIM_SERVICE_TYPE_VALUES)[number];

export const CLAIM_BUSINESS_LINE_VALUES = ["opt", "retail"] as const;
export type ClaimBusinessLine = (typeof CLAIM_BUSINESS_LINE_VALUES)[number];

export const CLAIM_CAUSE_LABELS: Readonly<Record<ClaimCause, string>> = {
  factory: "Фабрика",
  mech: "Механика",
  service: "Услуги",
  supply: "Недопоставка",
};

export const CLAIM_FAULT_LABELS: Readonly<Record<ClaimFault, string>> = {
  factory: "Фабрика",
  warehouse: "Склад",
  carrier: "Перевозчик",
  manager: "Менеджер",
  client: "Клиент",
  contractor: "Подрядчик",
};

export const CLAIM_DECISION_LABELS: Readonly<Record<ClaimDecision, string>> = {
  satisfy: "Удовлетворить",
  partial: "Частично",
  refuse: "Отказ",
};

export const CLAIM_SERVICE_TYPE_LABELS: Readonly<Record<ClaimServiceType, string>> = {
  delivery: "Доставка",
  install: "Монтаж",
};

export const CLAIM_BUSINESS_LINE_LABELS: Readonly<Record<ClaimBusinessLine, string>> = {
  opt: "Опт",
  retail: "Розница",
};

/** Optional client.* fields agents may send when 1C has no value (also in fields.client_ext). */
export const CLAIM_CLIENT_EXT_KEYS = [
  "legal_name",
  "client_category",
  "city",
  "client_status",
  "payment_type",
  "territory",
  "manager_name",
  "regional_name",
  "rop_name",
] as const;

export type ClaimClientExtKey = (typeof CLAIM_CLIENT_EXT_KEYS)[number];

export type ClaimAgentMetaPatch = Partial<{
  cause: ClaimCause;
  fault: ClaimFault;
  decision: ClaimDecision;
  factory: string;
  defect: string;
  service_type: ClaimServiceType;
  business_line: ClaimBusinessLine;
}>;

export type ClaimClientExtPatch = Partial<Record<ClaimClientExtKey, string>>;

function parseEnum<T extends string>(v: unknown, field: string, allowed: readonly T[], label: string): T | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new Error(`${field}: ожидается строка.`);
  const t = v.trim();
  if (!(allowed as readonly string[]).includes(t)) {
    throw new Error(`${field}: ${label}. Допустимо: ${allowed.join(" | ")}.`);
  }
  return t as T;
}

function parseOptStr(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`${field}: ожидается строка.`);
  const t = v.trim();
  if (!t) return undefined;
  if (t.length > max) throw new Error(`${field}: не длиннее ${max} символов.`);
  return t;
}

/** Reads optional agent meta from PUT body root and nested fields (root wins). */
export function parseClaimAgentMetaPatch(body: Record<string, unknown>): ClaimAgentMetaPatch {
  const fields = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields)
    ? (body.fields as Record<string, unknown>)
    : {};
  const pick = (key: string) => (key in body ? body[key] : fields[key]);

  const cause = parseEnum(pick("cause"), "cause", CLAIM_CAUSE_VALUES, "причина рекламации");
  const fault = parseEnum(pick("fault"), "fault", CLAIM_FAULT_VALUES, "чья вина");
  const decision = parseEnum(pick("decision"), "decision", CLAIM_DECISION_VALUES, "решение");
  const service_type = parseEnum(pick("service_type"), "service_type", CLAIM_SERVICE_TYPE_VALUES, "вид услуги SRV");
  const business_line = parseEnum(pick("business_line"), "business_line", CLAIM_BUSINESS_LINE_VALUES, "направление");
  const factory = parseOptStr(pick("factory"), "factory", 200);
  const defect = parseOptStr(pick("defect"), "defect", 500);

  const out: ClaimAgentMetaPatch = {};
  if (cause !== undefined) out.cause = cause;
  if (fault !== undefined) out.fault = fault;
  if (decision !== undefined) out.decision = decision;
  if (service_type !== undefined) out.service_type = service_type;
  if (business_line !== undefined) out.business_line = business_line;
  if (factory !== undefined) out.factory = factory;
  if (defect !== undefined) out.defect = defect;
  return out;
}

export function parseClaimClientExtPatch(client: Record<string, unknown>): ClaimClientExtPatch {
  const out: ClaimClientExtPatch = {};
  for (const key of CLAIM_CLIENT_EXT_KEYS) {
    const v = parseOptStr(client[key], `client.${key}`, key === "legal_name" ? 300 : 200);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

export function applyAgentMetaToFields(
  base: Record<string, unknown>,
  meta: ClaimAgentMetaPatch,
  clientExt: ClaimClientExtPatch,
): Record<string, unknown> {
  const next = { ...base };
  for (const [k, v] of Object.entries(meta)) {
    if (v !== undefined) next[k] = v;
  }
  if (Object.keys(clientExt).length) {
    const prev = (next.client_ext && typeof next.client_ext === "object" && !Array.isArray(next.client_ext))
      ? (next.client_ext as Record<string, unknown>)
      : {};
    next.client_ext = { ...prev, ...clientExt };
  }
  return next;
}

export function readClaimAgentMeta(fields: Record<string, unknown> | null | undefined): ClaimAgentMetaPatch {
  const f = fields ?? {};
  const out: ClaimAgentMetaPatch = {};
  const cause = f.cause;
  if (typeof cause === "string" && (CLAIM_CAUSE_VALUES as readonly string[]).includes(cause)) {
    out.cause = cause as ClaimCause;
  }
  const fault = f.fault;
  if (typeof fault === "string" && (CLAIM_FAULT_VALUES as readonly string[]).includes(fault)) {
    out.fault = fault as ClaimFault;
  }
  const decision = f.decision;
  if (typeof decision === "string" && (CLAIM_DECISION_VALUES as readonly string[]).includes(decision)) {
    out.decision = decision as ClaimDecision;
  }
  const service_type = f.service_type;
  if (typeof service_type === "string" && (CLAIM_SERVICE_TYPE_VALUES as readonly string[]).includes(service_type)) {
    out.service_type = service_type as ClaimServiceType;
  }
  const business_line = f.business_line;
  if (typeof business_line === "string" && (CLAIM_BUSINESS_LINE_VALUES as readonly string[]).includes(business_line)) {
    out.business_line = business_line as ClaimBusinessLine;
  }
  if (typeof f.factory === "string" && f.factory.trim()) out.factory = f.factory.trim();
  const defect = typeof f.defect === "string" && f.defect.trim()
    ? f.defect.trim()
    : typeof f.defect_reason === "string" && f.defect_reason.trim()
      ? f.defect_reason.trim()
      : undefined;
  if (defect) out.defect = defect;
  return out;
}