import {
  type ClaimAgentMetaPatch,
  type ClaimClientExtPatch,
  parseClaimAgentMetaPatch,
  parseClaimClientExtPatch,
} from "./claim-agent-fields";
import { textContainsOrkPublicationTag } from "../bitrix24/claims/ork-parser";
import { ORK_EXPERT_CATEGORY_CODES, ORK_ROLES, type OrkRole } from "./format";
import { isKnownOrkAgentCode, isKnownOrkClaimStage } from "./stage-catalog";
import { isIntakeFieldKey, type WaitingClient } from "./claim-intake";
import { OrkError } from "./errors";

export class OrkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrkValidationError";
  }
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, field: string, max: number, opts: { required?: boolean } = {}): string {
  if (v === undefined || v === null) {
    if (opts.required) throw new OrkValidationError(`Поле ${field} обязательно.`);
    return "";
  }
  if (typeof v !== "string") throw new OrkValidationError(`Поле ${field} должно быть строкой.`);
  const t = v.trim();
  if (opts.required && !t) throw new OrkValidationError(`Поле ${field} обязательно.`);
  if (t.length > max) throw new OrkValidationError(`Поле ${field} длиннее ${max} символов.`);
  return t;
}

function optStr(v: unknown, field: string, max: number): string | null {
  const s = str(v, field, max);
  return s ? s : null;
}

function bool(v: unknown, field: string, fallback: boolean): boolean {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") throw new OrkValidationError(`Поле ${field} должно быть true/false.`);
  return v;
}

function num(v: unknown, field: string): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1e12) {
    throw new OrkValidationError(`Поле ${field} должно быть неотрицательным числом.`);
  }
  return Math.round(v * 100) / 100;
}

export function parseB24Id(v: unknown, field: string, opts: { allowZero?: boolean } = {}): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new OrkValidationError(`Поле ${field} должно быть целым ID Битрикс24.`);
  }
  if (n === 0) {
    if (opts.allowZero) return null;
    throw new OrkValidationError(`Поле ${field} должно быть положительным.`);
  }
  return n;
}

function dateTime(v: unknown, field: string): string | null {
  const s = optStr(v, field, 40);
  if (!s) return null;
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) {
    throw new OrkValidationError(`Поле ${field}: ожидается дата ISO 8601.`);
  }
  const t = Date.parse(/T| /.test(s) && !/(Z|[+-]\d{2}:?\d{2})$/.test(s) ? `${s}+03:00` : s);
  if (!Number.isFinite(t)) throw new OrkValidationError(`Поле ${field}: некорректная дата.`);
  return new Date(t).toISOString();
}

function stage(v: unknown, field: string, required: boolean): string | null {
  const s = str(v, field, 12, { required });
  if (!s) return null;
  if (!isKnownOrkClaimStage(s)) throw new OrkValidationError(`Неизвестный этап ${field}: ${s}.`);
  return s;
}

function parseOptionalAgentCode(v: unknown, field: string): string | null {
  const code = optStr(v, field, 32);
  if (!code) return null;
  if (!isKnownOrkAgentCode(code)) {
    throw new OrkValidationError(`${field}: неизвестный код агента (один из 8 кодов ОРК).`);
  }
  return code;
}

function safeUrl(v: unknown, field: string): string | null {
  const s = optStr(v, field, 2000);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
    return u.toString();
  } catch {
    throw new OrkValidationError(`Поле ${field}: ожидается ссылка http(s).`);
  }
}

export type ClaimInput = {
  b24TaskId: number;
  claimNo: string;
  b24Url: string | null;
  appealCreatedAt: string | null;
  client: { name: string; inn: string; phone: string; isTop: boolean; isKey: boolean };
  manager: { name: string; b24Id: number | null };
  fields: {
    realization_no: string;
    realization_date: string;
    appeal_date: string;
    product: string;
    qty: number | null;
    defect_reason: string;
    organization: string;
    client_requirement: string;
    client_contact: string;
    defect: string;
    media: Array<{ name: string; url: string }>;
  };
  category: string | null;
  type: string | null;
  stage: string | null;
  sla: Record<string, string | null>;
  amountEstimate: number | null;
  repeatOf: number[];
  agentBlocks: Array<{
    agent: string;
    title: string;
    text: string;
    updated_at: string | null;
    task: string;
    status?: "working" | "done";
    kind?: "result" | "proposal";
  }>;
  drafts: Array<{ kind: string; text: string }>;
  testMode: boolean | null;
  currentAgentCode: string | null;
  agentStatus: string | null;
  agentStatusLabel: string | null;
  agentStatusLabelSet: boolean;
  srv: {
    contractorId: string | null;
    contractorName: string;
    actReference: string;
    actStatus: "not_received" | "received" | "paid";
    contractorResponsibility: "yes" | "no" | "investigating";
    recommendation: "" | "revisit_contractor" | "withhold_payment" | "close_without_withhold";
  } | null;
  agentMetaPatch: ClaimAgentMetaPatch;
  clientExtPatch: ClaimClientExtPatch;
  /** Keys present in body.fields (partial merge on update). */
  fieldsTouched: Set<string>;
  intakeFlagsReplace: boolean;
  intakeFlags: Record<string, { note: string }>;
  waitingClientSet: boolean;
  waitingClient: WaitingClient | null;
  clientBodyPresent: boolean;
  managerBodyPresent: boolean;
  categoryBodyPresent: boolean;
};

const AGENT_KEYS = /^[a-z0-9_]{2,32}$/;
const DRAFT_KINDS = /^[a-z_]{2,32}$/;

export function parseClaimInput(pathTaskId: string, body: unknown): ClaimInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const b24TaskId = parseB24Id(pathTaskId, "b24_task_id");
  if (!b24TaskId) throw new OrkValidationError("Некорректный b24_task_id.");
  if (body.b24_task_id !== undefined && parseB24Id(body.b24_task_id, "b24_task_id") !== b24TaskId) {
    throw new OrkValidationError("b24_task_id в теле не совпадает с адресом.");
  }
  const clientBodyPresent = isObj(body.client);
  const managerBodyPresent = isObj(body.manager);
  const client: Record<string, unknown> = clientBodyPresent ? (body.client as Record<string, unknown>) : {};
  const manager: Record<string, unknown> = managerBodyPresent ? (body.manager as Record<string, unknown>) : {};
  const fields = isObj(body.fields) ? body.fields : {};
  const fieldsTouched = new Set(Object.keys(fields));
  let agentMetaPatch: ClaimAgentMetaPatch = {};
  let clientExtPatch: ClaimClientExtPatch = {};
  try {
    agentMetaPatch = parseClaimAgentMetaPatch(body);
    clientExtPatch = parseClaimClientExtPatch(client);
  } catch (e) {
    throw new OrkValidationError(e instanceof Error ? e.message : "Некорректные поля рекламации.");
  }
  const mediaRaw = fields.media === undefined ? [] : fields.media;
  if (!Array.isArray(mediaRaw) || mediaRaw.length > 50) throw new OrkValidationError("fields.media: до 50 ссылок.");
  const media = mediaRaw.map((m, i) => {
    if (!isObj(m)) throw new OrkValidationError(`fields.media[${i}] должен быть объектом.`);
    return { name: str(m.name, `fields.media[${i}].name`, 255), url: safeUrl(m.url, `fields.media[${i}].url`) ?? "" };
  }).filter((m) => m.url);
  let qty: number | null = null;
  if (fields.qty !== undefined && fields.qty !== null && fields.qty !== "") {
    qty = num(fields.qty, "fields.qty");
  }
  const slaRaw = isObj(body.sla) ? body.sla : {};
  const sla: Record<string, string | null> = {};
  for (const key of ["client_reply_due", "materials_due", "decision_due", "factory_due"]) {
    const value = slaRaw[key];
    sla[key] = typeof value === "string" && value.trim() && value.trim() !== "..." ? dateTime(value, `sla.${key}`) : null;
  }
  const repeatRaw = body.repeat_of === undefined || body.repeat_of === null ? [] : body.repeat_of;
  if (!Array.isArray(repeatRaw) || repeatRaw.length > 50) throw new OrkValidationError("repeat_of: массив ID.");
  const repeatOf = repeatRaw.map((v, i) => parseB24Id(v, `repeat_of[${i}]`)!).filter((v) => v !== b24TaskId);
  const blocksRaw = body.agent_blocks === undefined ? [] : body.agent_blocks;
  if (!Array.isArray(blocksRaw) || blocksRaw.length > 30) throw new OrkValidationError("agent_blocks: до 30 блоков.");
  const agentBlocks = blocksRaw.map((b, i) => {
    if (!isObj(b)) throw new OrkValidationError(`agent_blocks[${i}] должен быть объектом.`);
    const agent = str(b.agent, `agent_blocks[${i}].agent`, 32, { required: true });
    if (!AGENT_KEYS.test(agent)) throw new OrkValidationError(`agent_blocks[${i}].agent: латиница, цифры и _.`);
    const updated = b.updated_at;
    const taskRaw = b.task;
    const task =
      taskRaw === undefined || taskRaw === null || taskRaw === ""
        ? ""
        : str(taskRaw, `agent_blocks[${i}].task`, 300);
    const statusRaw = b.status;
    let status: "working" | "done" | undefined;
    if (statusRaw !== undefined && statusRaw !== null && statusRaw !== "") {
      const s = String(statusRaw).trim();
      if (s !== "working" && s !== "done") {
        throw new OrkValidationError(`agent_blocks[${i}].status: working или done.`);
      }
      status = s;
    }
    const kindRaw = b.kind;
    let kind: "result" | "proposal" | undefined;
    if (kindRaw !== undefined && kindRaw !== null && kindRaw !== "") {
      const k = String(kindRaw).trim();
      if (k !== "result" && k !== "proposal") {
        throw new OrkValidationError(`agent_blocks[${i}].kind: result или proposal.`);
      }
      kind = k;
    }
    const row = {
      agent,
      title: str(b.title, `agent_blocks[${i}].title`, 120),
      text: str(b.text, `agent_blocks[${i}].text`, 20000),
      task,
      updated_at: typeof updated === "string" && updated.trim() && updated.trim() !== "..."
        ? dateTime(updated, `agent_blocks[${i}].updated_at`) : null,
    };
    return { ...row, ...(status !== undefined ? { status } : {}), ...(kind !== undefined ? { kind } : {}) };
  });
  const draftsRaw = body.drafts === undefined ? [] : body.drafts;
  if (!Array.isArray(draftsRaw) || draftsRaw.length > 20) throw new OrkValidationError("drafts: до 20 черновиков.");
  const drafts = draftsRaw.map((d, i) => {
    if (!isObj(d)) throw new OrkValidationError(`drafts[${i}] должен быть объектом.`);
    const kind = str(d.kind, `drafts[${i}].kind`, 32, { required: true });
    if (!DRAFT_KINDS.test(kind)) throw new OrkValidationError(`drafts[${i}].kind: латиница и _.`);
    return { kind, text: str(d.text, `drafts[${i}].text`, 20000) };
  });
  const category = optStr(body.category, "category", 8);
  if (category && !["VH", "MK", "HW", "NP", "SRV"].includes(category)) {
    throw new OrkValidationError("category: VH | MK | HW | NP | SRV.");
  }
  const srvRaw = isObj(body.srv) ? body.srv : null;
  let srv: ClaimInput["srv"] = null;
  if (srvRaw || category === "SRV") {
    const actStatus = optStr(srvRaw?.act_status, "srv.act_status", 32) ?? "not_received";
    if (!["not_received", "received", "paid"].includes(actStatus)) {
      throw new OrkValidationError("srv.act_status: not_received | received | paid.");
    }
    const resp = optStr(srvRaw?.contractor_responsibility, "srv.contractor_responsibility", 32) ?? "investigating";
    if (!["yes", "no", "investigating"].includes(resp)) {
      throw new OrkValidationError("srv.contractor_responsibility: yes | no | investigating.");
    }
    const rec = optStr(srvRaw?.recommendation, "srv.recommendation", 40) ?? "";
    if (rec && !["revisit_contractor", "withhold_payment", "close_without_withhold"].includes(rec)) {
      throw new OrkValidationError("srv.recommendation: revisit_contractor | withhold_payment | close_without_withhold.");
    }
    const contractorId = srvRaw?.contractor_id;
    srv = {
      contractorId: typeof contractorId === "string" && /^[0-9a-f-]{36}$/i.test(contractorId) ? contractorId : null,
      contractorName: str(srvRaw?.contractor_name, "srv.contractor_name", 300),
      actReference: str(srvRaw?.act_reference, "srv.act_reference", 500),
      actStatus: actStatus as "not_received" | "received" | "paid",
      contractorResponsibility: resp as "yes" | "no" | "investigating",
      recommendation: (rec || "") as ClaimInput["srv"] extends { recommendation: infer R } | null ? R : never,
    };
  }
  const type = optStr(body.type, "type", 16);
  if (type && !["defect", "mechanical", "unclear", "shortage"].includes(type)) {
    throw new OrkValidationError("type: defect | mechanical | unclear | shortage.");
  }
  let intakeFlagsReplace = false;
  let intakeFlags: Record<string, { note: string }> = {};
  if (body.intake_flags !== undefined) {
    intakeFlagsReplace = true;
    if (!isObj(body.intake_flags)) throw new OrkValidationError("intake_flags: объект.");
    for (const [key, val] of Object.entries(body.intake_flags)) {
      if (!isIntakeFieldKey(key)) throw new OrkError(400, "VALIDATION_ERROR", `intake_flags: неизвестный ключ ${key}.`);
      if (!isObj(val)) throw new OrkValidationError(`intake_flags.${key}: объект.`);
      intakeFlags[key] = { note: str(val.note, `intake_flags.${key}.note`, 200) };
    }
  }
  let waitingClientSet = false;
  let waitingClient: WaitingClient | null = null;
  if (body.waiting_client !== undefined) {
    waitingClientSet = true;
    if (body.waiting_client === null) {
      waitingClient = null;
    } else if (isObj(body.waiting_client)) {
      waitingClient = {
        since_at: dateTime(body.waiting_client.since_at, "waiting_client.since_at") ?? new Date().toISOString(),
        note: str(body.waiting_client.note, "waiting_client.note", 300, { required: false }),
      };
    } else {
      throw new OrkValidationError("waiting_client: объект или null.");
    }
  }

  return {
    b24TaskId,
    claimNo: str(body.claim_no, "claim_no", 64, { required: true }),
    b24Url: safeUrl(body.b24_url, "b24_url"),
    appealCreatedAt: dateTime(body.created_at, "created_at"),
    client: {
      name: str(client.name, "client.name", 300),
      inn: str(client.inn, "client.inn", 20),
      phone: str(client.phone, "client.phone", 40),
      isTop: bool(client.is_top, "client.is_top", false),
      isKey: bool(client.is_key, "client.is_key", false),
    },
    manager: {
      name: str(manager.name, "manager.name", 200),
      b24Id: parseB24Id(manager.b24_id, "manager.b24_id", { allowZero: true }),
    },
    fields: {
      realization_no: str(fields.realization_no, "fields.realization_no", 100),
      realization_date: str(fields.realization_date, "fields.realization_date", 40),
      appeal_date: str(fields.appeal_date, "fields.appeal_date", 40),
      product: str(fields.product, "fields.product", 500),
      qty,
      defect_reason: str(fields.defect_reason, "fields.defect_reason", 5000),
      defect: str(fields.defect, "fields.defect", 5000),
      organization: str(fields.organization, "fields.organization", 300),
      client_requirement: str(fields.client_requirement, "fields.client_requirement", 2000),
      client_contact: str(fields.client_contact, "fields.client_contact", 300),
      media,
    },
    category,
    type,
    stage: stage(body.stage, "stage", false),
    sla,
    amountEstimate: num(body.amount_estimate, "amount_estimate"),
    repeatOf,
    agentBlocks,
    drafts,
    testMode: body.test_mode === undefined || body.test_mode === null ? null : bool(body.test_mode, "test_mode", true),
    currentAgentCode: (() => {
      const code = optStr(body.current_agent_code, "current_agent_code", 32);
      if (code && !AGENT_KEYS.test(code)) throw new OrkValidationError("current_agent_code: латиница, цифры и _.");
      return code;
    })(),
    agentStatus: optStr(body.agent_status, "agent_status", 64),
    agentStatusLabel: (() => {
      if (body.agent_status_label === undefined) return null;
      return optStr(body.agent_status_label, "agent_status_label", 120);
    })(),
    agentStatusLabelSet: body.agent_status_label !== undefined,
    srv,
    agentMetaPatch,
    clientExtPatch,
    fieldsTouched,
    intakeFlagsReplace,
    intakeFlags,
    waitingClientSet,
    waitingClient,
    clientBodyPresent,
    managerBodyPresent,
    categoryBodyPresent: body.category !== undefined,
  };
}

export function parseOrkRoles(body: Record<string, unknown>, primaryRole: OrkRole): OrkRole[] {
  if (body.ork_roles === undefined || body.ork_roles === null) {
    return [primaryRole];
  }
  if (!Array.isArray(body.ork_roles)) throw new OrkValidationError("ork_roles: массив ролей ОРК.");
  const roles = [...new Set(body.ork_roles.map((r, i) => {
    if (typeof r !== "string") throw new OrkValidationError(`ork_roles[${i}]: строка.`);
    const t = r.trim();
    if (!(ORK_ROLES as readonly string[]).includes(t)) throw new OrkValidationError(`ork_roles[${i}]: неизвестная роль.`);
    return t as OrkRole;
  }))];
  if (!roles.length) throw new OrkValidationError("ork_roles: укажите хотя бы одну роль.");
  if (!roles.includes(primaryRole)) throw new OrkValidationError("ork_role должна входить в ork_roles.");
  return roles;
}

export type ApprovalInput = {
  claimB24TaskId: number;
  stage: string;
  agentCode: string | null;
  section: string;
  objectType: string;
  approverRoles: string[];
  approverB24Ids: number[];
  question: string;
  options: string[];
  amount: number | null;
  draftKind: string | null;
  draftText: string | null;
  dueAt: string | null;
  priority: "low" | "normal" | "high" | "urgent";
};

export function parseApprovalInput(body: unknown): ApprovalInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const claimB24TaskId = parseB24Id(body.claim_b24_task_id, "claim_b24_task_id");
  if (!claimB24TaskId) throw new OrkValidationError("Поле claim_b24_task_id обязательно.");
  const rolesRaw = body.approver_roles ?? [];
  if (!Array.isArray(rolesRaw) || rolesRaw.length > 5) throw new OrkValidationError("approver_roles: массив ролей.");
  const approverRoles = rolesRaw.map((r, i) => {
    const role = str(r, `approver_roles[${i}]`, 32, { required: true });
    const normalized = role === "rop" ? "sales_head" : role;
    if (!(ORK_ROLES as readonly string[]).includes(normalized)) {
      throw new OrkValidationError(`Неизвестная роль approver_roles[${i}]: ${role}.`);
    }
    return normalized;
  });
  const idsRaw = body.approver_b24_ids ?? [];
  if (!Array.isArray(idsRaw) || idsRaw.length > 5) throw new OrkValidationError("approver_b24_ids: массив ID.");
  const approverB24Ids = idsRaw.map((v, i) => parseB24Id(v, `approver_b24_ids[${i}]`)!);
  const section = optStr(body.section, "section", 32) ?? "ork";
  const objectType = optStr(body.object_type, "object_type", 32) ?? "claim";
  if (section !== "ork") throw new OrkValidationError("section: в релизе 1 поддерживается только ork.");
  if (objectType !== "claim") throw new OrkValidationError("object_type: в релизе 1 поддерживается только claim.");
  const optionsRaw = body.options ?? ["ok", "no", "edit"];
  if (!Array.isArray(optionsRaw) || !optionsRaw.length) throw new OrkValidationError("options: массив.");
  const options = [...new Set(optionsRaw.map((o) => String(o)))];
  if (options.some((o) => !["ok", "no", "edit"].includes(o)) || !options.includes("ok")) {
    throw new OrkValidationError("options: ok | no | edit (ok обязательно).");
  }
  const priority = (optStr(body.priority, "priority", 10) ?? "normal") as ApprovalInput["priority"];
  if (!["low", "normal", "high", "urgent"].includes(priority)) {
    throw new OrkValidationError("priority: low | normal | high | urgent.");
  }
  const draftKind = optStr(body.draft_kind, "draft_kind", 32);
  if (draftKind && !DRAFT_KINDS.test(draftKind)) throw new OrkValidationError("draft_kind: латиница и _.");
  return {
    claimB24TaskId,
    stage: stage(body.stage, "stage", true)!,
    agentCode: parseOptionalAgentCode(body.agent_code, "agent_code"),
    section,
    objectType,
    approverRoles: [...new Set(approverRoles)],
    approverB24Ids: [...new Set(approverB24Ids)],
    question: str(body.question, "question", 2000, { required: true }),
    options,
    amount: num(body.amount, "amount"),
    draftKind,
    draftText: optStr(body.draft_text, "draft_text", 20000),
    dueAt: dateTime(body.due_at, "due_at"),
    priority,
  };
}

export function parseText(v: unknown, field: string, max: number, required = true): string {
  return str(v, field, max, { required });
}

export type ClaimLogInput = { text: string; agentCode: string | null };

export function parseClaimLogInput(body: unknown): ClaimLogInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  return {
    text: str(body.text, "text", 20000, { required: true }),
    agentCode: parseOptionalAgentCode(body.agent_code, "agent_code"),
  };
}

function profileHasExpertRole(roles: readonly OrkRole[]): boolean {
  return roles.includes("project_expert");
}

export function parseExpertCategories(v: unknown, orkRoles: readonly OrkRole[]): string[] {
  if (v === undefined || v === null) {
    if (profileHasExpertRole(orkRoles)) {
      throw new OrkValidationError("expert_categories: укажите хотя бы одну категорию (VH, MK, HW, NP, SRV).");
    }
    return [];
  }
  if (!Array.isArray(v)) throw new OrkValidationError("expert_categories: массив VH | MK | HW | NP | SRV.");
  const cats = [...new Set(v.map((x) => {
    if (typeof x !== "string") throw new OrkValidationError("expert_categories: VH | MK | HW | NP | SRV.");
    const t = x.trim().toUpperCase();
    if (!(ORK_EXPERT_CATEGORY_CODES as readonly string[]).includes(t)) {
      throw new OrkValidationError("expert_categories: VH | MK | HW | NP | SRV.");
    }
    return t;
  }))];
  if (profileHasExpertRole(orkRoles) && !cats.length) {
    throw new OrkValidationError("expert_categories: укажите хотя бы одну категорию.");
  }
  if (!profileHasExpertRole(orkRoles) && cats.length) {
    throw new OrkValidationError("expert_categories допустимы только с ролью project_expert.");
  }
  return cats;
}

export function parseFactoryCoordinatorFlag(v: unknown, orkRoles: readonly OrkRole[]): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new OrkValidationError("factory_coordinator: true/false.");
  if (v && !profileHasExpertRole(orkRoles)) {
    throw new OrkValidationError("factory_coordinator допустим только с ролью project_expert.");
  }
  return v;
}

export type AgentQuestionOption = {
  key: string;
  label: string | null;
  text: string | null;
  kb_entry_id: string | null;
};

export type AgentQuestionInput = {
  claimB24TaskId: number;
  stage: string;
  agentCode: string | null;
  kind: "decision" | "client_text";
  question: string;
  options: AgentQuestionOption[];
  amount: number | null;
  addresseeB24Id: number | null;
};

const QUESTION_OPTION_KEYS = new Set(["o1", "o2", "o3", "o4"]);

function parseQuestionOptions(kind: "decision" | "client_text", raw: unknown): AgentQuestionOption[] {
  if (!Array.isArray(raw)) throw new OrkValidationError("options: массив.");
  const minN = kind === "client_text" ? 2 : 2;
  const maxN = kind === "client_text" ? 3 : 4;
  if (raw.length < minN || raw.length > maxN) {
    throw new OrkValidationError(
      kind === "client_text" ? "options: 2–3 варианта." : "options: 2–4 варианта.",
    );
  }
  const keys: string[] = [];
  return raw.map((row, i) => {
    if (!isObj(row)) throw new OrkValidationError(`options[${i}]: объект.`);
    const key = str(row.key, `options[${i}].key`, 4, { required: true });
    if (!QUESTION_OPTION_KEYS.has(key)) throw new OrkValidationError(`options[${i}].key: o1…o4.`);
    if (keys.includes(key)) throw new OrkValidationError("options: ключи вариантов должны быть уникальны.");
    keys.push(key);
    const label = row.label === undefined || row.label === null ? null : str(row.label, `options[${i}].label`, 40, { required: true });
    const textRaw = row.text === undefined || row.text === null ? null : str(row.text, `options[${i}].text`, 8000, { required: true });
    const kbRaw = row.kb_entry_id;
    let kb_entry_id: string | null = null;
    if (kbRaw !== undefined && kbRaw !== null && kbRaw !== "") {
      const kb = String(kbRaw).trim();
      if (!/^[0-9a-f-]{36}$/i.test(kb)) throw new OrkValidationError(`options[${i}].kb_entry_id: UUID.`);
      kb_entry_id = kb;
    }
    if (kind === "decision") {
      if (!label) throw new OrkValidationError(`options[${i}].label обязателен для decision.`);
      if (textRaw) throw new OrkValidationError(`options[${i}].text не используется для decision.`);
      return { key, label, text: null, kb_entry_id };
    }
    if (label) throw new OrkValidationError(`options[${i}].label не используется для client_text.`);
    if (!textRaw) throw new OrkValidationError(`options[${i}].text обязателен для client_text.`);
    if (textContainsOrkPublicationTag(textRaw)) {
      throw new OrkValidationError(`options[${i}].text: нельзя использовать тег #орк.`);
    }
    return { key, label: null, text: textRaw, kb_entry_id };
  });
}

export function parseAgentQuestionInput(body: unknown): AgentQuestionInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const claimB24TaskId = parseB24Id(body.claim_b24_task_id, "claim_b24_task_id");
  if (!claimB24TaskId) throw new OrkValidationError("Поле claim_b24_task_id обязательно.");
  const kindRaw = str(body.kind, "kind", 16, { required: true });
  if (kindRaw !== "decision" && kindRaw !== "client_text") {
    throw new OrkValidationError("kind: decision | client_text.");
  }
  const kind = kindRaw as AgentQuestionInput["kind"];
  return {
    claimB24TaskId,
    stage: stage(body.stage, "stage", true)!,
    agentCode: parseOptionalAgentCode(body.agent_code, "agent_code"),
    kind,
    question: str(body.question, "question", 2000, { required: true }),
    options: parseQuestionOptions(kind, body.options),
    amount: num(body.amount, "amount"),
    addresseeB24Id: parseB24Id(body.addressee_b24_id, "addressee_b24_id"),
  };
}

export function parseLkAgentQuestionAnswerBody(body: unknown): {
  optionKey: string | null;
  ownText: string | null;
  remember: boolean;
  files: Array<{ name: string; mime: string; content: Buffer }>;
} {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const optionKeyRaw = body.option_key;
  const optionKey =
    optionKeyRaw === undefined || optionKeyRaw === null || optionKeyRaw === ""
      ? null
      : str(optionKeyRaw, "option_key", 32, { required: true });
  const ownRaw = body.own_text;
  const ownText =
    ownRaw === undefined || ownRaw === null || ownRaw === ""
      ? null
      : typeof ownRaw === "string"
        ? ownRaw
        : (() => {
            throw new OrkValidationError("own_text: строка.");
          })();
  const remember = body.remember === true;
  const files: Array<{ name: string; mime: string; content: Buffer }> = [];
  if (body.files !== undefined && body.files !== null) {
    if (!Array.isArray(body.files)) throw new OrkValidationError("files: массив.");
    for (const item of body.files) {
      if (!isObj(item)) throw new OrkValidationError("files[]: объект с name, mime, content_base64.");
      const name = str(item.name, "files[].name", 255, { required: true });
      const mime = str(item.mime ?? item.mime_type, "files[].mime", 127, { required: true });
      const b64 = str(item.content_base64 ?? item.content, "files[].content_base64", 30_000_000, { required: true });
      let content: Buffer;
      try {
        content = Buffer.from(b64, "base64");
      } catch {
        throw new OrkValidationError("files[].content_base64: некорректный base64.");
      }
      if (!content.length) throw new OrkValidationError("files[].content_base64: пустой файл.");
      files.push({ name, mime, content });
    }
  }
  if (!optionKey && !ownText) throw new OrkValidationError("Укажите option_key или own_text.");
  return { optionKey, ownText, remember, files };
}

export type AgentBlockInput = ClaimInput["agentBlocks"][number];

/** Заключение подключённого агента: только свой agent_code. */
export function parseAgentBlockConclusionInput(body: unknown, agentCode: string): AgentBlockInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается объект.");
  const blockRaw = body.agent_block ?? body.block ?? body;
  if (!isObj(blockRaw)) throw new OrkValidationError("agent_block должен быть объектом.");
  const agent = str(blockRaw.agent, "agent_block.agent", 32, { required: true });
  if (agent !== agentCode) throw new OrkValidationError("agent_block.agent должен совпадать с вашим кодом.");
  if (!AGENT_KEYS.test(agent)) throw new OrkValidationError("agent_block.agent: латиница, цифры и _.");
  const updated = blockRaw.updated_at;
  const taskRaw = blockRaw.task;
  const task =
    taskRaw === undefined || taskRaw === null || taskRaw === ""
      ? ""
      : str(taskRaw, "agent_block.task", 300);
  const statusRaw = blockRaw.status;
  let status: "working" | "done" | undefined;
  if (statusRaw !== undefined && statusRaw !== null && statusRaw !== "") {
    const s = String(statusRaw).trim();
    if (s !== "working" && s !== "done") {
      throw new OrkValidationError("agent_block.status: working или done.");
    }
    status = s;
  }
  const kindRaw = blockRaw.kind;
  let kind: "result" | "proposal" | undefined;
  if (kindRaw !== undefined && kindRaw !== null && kindRaw !== "") {
    const k = String(kindRaw).trim();
    if (k !== "result" && k !== "proposal") {
      throw new OrkValidationError("agent_block.kind: result или proposal.");
    }
    kind = k;
  }
  const row: AgentBlockInput = {
    agent,
    title: str(blockRaw.title, "agent_block.title", 120),
    text: str(blockRaw.text, "agent_block.text", 20000),
    task,
    updated_at:
      typeof updated === "string" && updated.trim() && updated.trim() !== "..."
        ? dateTime(updated, "agent_block.updated_at")
        : null,
  };
  return { ...row, ...(status !== undefined ? { status } : {}), ...(kind !== undefined ? { kind } : {}) };
}

export type ParsedClaimSubtaskAssignee =
  | { kind: "agent"; agent_code: string }
  | { kind: "user"; user_id: string };

export type ParsedClaimSubtaskInput = {
  assignee: ParsedClaimSubtaskAssignee;
  title: string;
  description: string;
  deadline: string | null;
  attachment_ids: string[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseSubtaskAssignee(v: unknown): ParsedClaimSubtaskAssignee {
  if (!isObj(v)) throw new OrkValidationError("assignee: ожидается объект с agent_code или user_id.");
  if ("b24_user_id" in v && v.b24_user_id !== undefined && v.b24_user_id !== null) {
    throw new OrkValidationError("Произвольный ID Битрикс24 в assignee не принимается.");
  }
  const agentCode = typeof v.agent_code === "string" ? v.agent_code.trim() : "";
  const userId = typeof v.user_id === "string" ? v.user_id.trim() : "";
  if (agentCode && userId) {
    throw new OrkValidationError("assignee: укажите только agent_code или user_id.");
  }
  if (agentCode) {
    if (!/^[a-z][a-z0-9_]{1,31}$/.test(agentCode)) {
      throw new OrkValidationError("assignee.agent_code: латиница, a-z0-9_.");
    }
    return { kind: "agent", agent_code: agentCode };
  }
  if (userId) {
    if (!UUID_RE.test(userId)) throw new OrkValidationError("assignee.user_id: ожидается UUID.");
    return { kind: "user", user_id: userId };
  }
  throw new OrkValidationError("assignee: укажите agent_code или user_id сотрудника ЛК.");
}

export type ParsedClaimB24MessageInput = {
  text: string;
  subtask_b24_task_id: number | null;
};

export function parseClaimB24MessageInput(body: unknown): ParsedClaimB24MessageInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const text = str(body.text, "text", 4000, { required: true });
  let subtask_b24_task_id: number | null = null;
  if (body.subtask_b24_task_id !== undefined && body.subtask_b24_task_id !== null && body.subtask_b24_task_id !== "") {
    subtask_b24_task_id = parseB24Id(body.subtask_b24_task_id, "subtask_b24_task_id");
    if (!subtask_b24_task_id) {
      throw new OrkValidationError("Поле subtask_b24_task_id должно быть положительным.");
    }
  }
  return { text, subtask_b24_task_id };
}

export function parseClaimSubtaskInput(body: unknown): ParsedClaimSubtaskInput {
  if (!isObj(body)) throw new OrkValidationError("Ожидается JSON-объект.");
  const assignee = parseSubtaskAssignee(body.assignee);
  const title = str(body.title, "title", 500, { required: true });
  const description = str(body.description, "description", 20000);
  const deadline = dateTime(body.deadline, "deadline");
  const rawAtt = body.attachment_ids;
  const attachment_ids: string[] = [];
  if (rawAtt !== undefined && rawAtt !== null) {
    if (!Array.isArray(rawAtt)) throw new OrkValidationError("attachment_ids: ожидается массив UUID.");
    for (let i = 0; i < rawAtt.length; i += 1) {
      const id = String(rawAtt[i] ?? "").trim();
      if (!UUID_RE.test(id)) throw new OrkValidationError(`attachment_ids[${i}]: ожидается UUID.`);
      attachment_ids.push(id);
    }
  }
  if (attachment_ids.length > 50) {
    throw new OrkValidationError("attachment_ids: не больше 50 вложений.");
  }
  return { assignee, title, description, deadline, attachment_ids };
}

export function parseAgentQuestionAnswerText(
  kind: "decision" | "client_text",
  ownText: string,
): string {
  const max = kind === "client_text" ? 8000 : 4000;
  const t = ownText.trim();
  if (!t) throw new OrkValidationError("Напишите ответ.");
  if (t.length > max) throw new OrkValidationError(`Ответ длиннее ${max} символов.`);
  if (kind === "client_text" && textContainsOrkPublicationTag(t)) {
    throw new OrkValidationError("Текст для клиента не должен содержать тег #орк.");
  }
  return t;
}
