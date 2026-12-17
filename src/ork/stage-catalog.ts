/** Единый справочник этапов ОРК и кодов агентов (сервер и фронт через API). */

export const ORK_AGENT_CODES = [
  "coordinator",
  "expert_mk",
  "expert_vh",
  "expert_hw",
  "expert_floor",
  "mechanics",
  "client_analyst",
  "deadline_control",
] as const;

export type OrkAgentCode = (typeof ORK_AGENT_CODES)[number];

const AGENT_CODE_SET = new Set<string>(ORK_AGENT_CODES);

export const ORK_AGENT_FALLBACK_TITLES: Readonly<Record<OrkAgentCode, string>> = {
  coordinator: "Координатор",
  expert_mk: "Эксперт по межкомнатным дверям",
  expert_vh: "Эксперт по входным дверям",
  expert_hw: "Эксперт по фурнитуре",
  expert_floor: "Эксперт по полам",
  mechanics: "Механик: повреждения и вина",
  client_analyst: "Аналитик клиента",
  deadline_control: "Контроль сроков",
};

type StageDefaultAgent = OrkAgentCode | "category_expert";

type StageCatalogRow = {
  title: string;
  defaultAgent: StageDefaultAgent | null;
  /** Короткая подпись на шкале этапов в карточке (прототип). */
  scaleShort?: string;
};

/** Коды этапов и действий согласования (код в БД не меняется). */
export const ORK_STAGE_CATALOG: Readonly<Record<string, StageCatalogRow>> = {
  P1: { title: "① Приём претензии", defaultAgent: "coordinator", scaleShort: "Приём" },
  P2: { title: "② Классификация", defaultAgent: "coordinator", scaleShort: "Классификация" },
  P3: { title: "③ Проверка: аналоги, склад", defaultAgent: "category_expert", scaleShort: "Проверка" },
  P4: { title: "④ Решение по претензии", defaultAgent: "coordinator", scaleShort: "Решение" },
  P5: { title: "⑤ Исполнение: ответ клиенту, задача менеджеру", defaultAgent: "coordinator", scaleShort: "Исполнение" },
  P6: { title: "⑥ Контроль сроков и исполнения", defaultAgent: "deadline_control", scaleShort: "Контроль сроков" },
  P7: { title: "⑦ Закрытие претензии", defaultAgent: "coordinator", scaleShort: "Закрытие" },
  M1: { title: "М1 · Где повредили", defaultAgent: "mechanics", scaleShort: "Где повредили" },
  M2: { title: "М2 · Запрос складу / логистике / ОТК", defaultAgent: "mechanics", scaleShort: "Склад / логистика" },
  M3: { title: "М3 · Чья вина", defaultAgent: "mechanics", scaleShort: "Чья вина" },
  M4: { title: "М4 · Списание (вина компании)", defaultAgent: "mechanics", scaleShort: "Списание" },
  M5: { title: "М5 · Решение при вине клиента (лояльность / отказ)", defaultAgent: "mechanics", scaleShort: "Оценка клиента" },
  F1: { title: "Ф1 · Запрос на фабрику", defaultAgent: "category_expert", scaleShort: "Запрос на фабрику" },
  F2: { title: "Ф2 · Ответ фабрики", defaultAgent: "category_expert", scaleShort: "Ответ фабрики" },
  F3: { title: "Ф3 · Поставка от фабрики", defaultAgent: "category_expert", scaleShort: "Поставка" },
  F4: { title: "Ф4 · Рекламация фабрике на возмещение", defaultAgent: "category_expert", scaleShort: "Рекламация фабрике" },
  F5: { title: "Ф5 · Возмещение от фабрики", defaultAgent: "category_expert", scaleShort: "Возмещение получено" },
  DECISION: { title: "Решение (общее)", defaultAgent: "coordinator" },
  M5_KEY: { title: "М5 · Лояльное решение (ключевой клиент)", defaultAgent: "mechanics" },
  M5_REGULAR: { title: "М5 · Аргументированный отказ (обычный клиент)", defaultAgent: "mechanics" },
};

/** Коды этапов рекламации (без action-only). */
export const ORK_CLAIM_STAGE_CODES = [
  "P1", "P2", "P3", "P4", "P5", "P6", "P7",
  "M1", "M2", "M3", "M4", "M5",
  "F1", "F2", "F3", "F4", "F5",
] as const;

const CLAIM_STAGE_SET = new Set<string>(ORK_CLAIM_STAGE_CODES);

/** Для validate и обратной совместимости: код → полное название этапа. */
export const ORK_STAGES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(ORK_STAGE_CATALOG).map(([code, row]) => [code, row.title]),
);

type RuntimeCatalogRow = {
  title: string;
  defaultAgent?: string | null;
  scaleShort?: string;
  group?: string;
};

let runtimeCatalog: Readonly<Record<string, RuntimeCatalogRow>> | null = null;

/** Сервер: подставляет актуальный справочник из БД (сброс при изменении настроек). */
export function setOrkStageRuntimeCatalog(catalog: Readonly<Record<string, RuntimeCatalogRow>> | null): void {
  runtimeCatalog = catalog;
}

function catalogRow(code: string): RuntimeCatalogRow | undefined {
  return runtimeCatalog?.[code] ?? ORK_STAGE_CATALOG[code];
}

export function isKnownOrkClaimStage(code: string): boolean {
  const c = code.trim();
  if (!c) return false;
  if (runtimeCatalog) {
    const row = runtimeCatalog[c];
    if (row && row.group && row.group !== "action") return true;
    return false;
  }
  return CLAIM_STAGE_SET.has(c);
}

export function isKnownOrkAgentCode(code: string): code is OrkAgentCode {
  return AGENT_CODE_SET.has(code);
}

const FLOOR_CATEGORY_CODES = new Set(["FL", "FLOOR", "POL", "POLY"]);

export function expertAgentCodeForCategory(category: string | null | undefined): OrkAgentCode | null {
  const c = (category ?? "").trim().toUpperCase();
  if (!c) return null;
  if (c === "MK") return "expert_mk";
  if (c === "VH") return "expert_vh";
  if (c === "HW" || c === "NP") return "expert_hw";
  if (FLOOR_CATEGORY_CODES.has(c)) return "expert_floor";
  return null;
}

export function orkStageTitle(stageCode: string | null | undefined): string {
  const code = (stageCode ?? "").trim();
  if (!code) return "";
  return catalogRow(code)?.title ?? ORK_STAGES[code] ?? code;
}

export function orkStageScaleShortTitle(stageCode: string): string {
  const row = catalogRow(stageCode);
  if (row?.scaleShort) return row.scaleShort;
  return orkStageTitle(stageCode);
}

export type AgentTitleRow = { code: string; title: string };

function normalizeOrkTitleKey(title: string): string {
  return title.replace(/\s+/g, "").toLowerCase();
}

const ORK_STAGE_CATALOG_TITLE_KEYS = (() => {
  const keys = new Set<string>();
  for (const row of Object.values(ORK_STAGE_CATALOG)) {
    keys.add(normalizeOrkTitleKey(row.title));
    if (row.scaleShort) keys.add(normalizeOrkTitleKey(row.scaleShort));
  }
  return keys;
})();

/** Название агента совпало с подписью этапа (ошибочная запись в ork_agents.title). */
export function orkAgentTitleLooksLikeStage(title: string | null | undefined): boolean {
  const t = (title ?? "").trim();
  if (!t) return false;
  if (/^[①②③④⑤⑥⑦]/.test(t)) return true;
  if (/^[МФ][1-5]/.test(t)) return true;
  if (/^P[1-7]/i.test(t)) return true;
  return ORK_STAGE_CATALOG_TITLE_KEYS.has(normalizeOrkTitleKey(t));
}

export function resolveOrkAgentTitle(
  agentCode: string | null | undefined,
  catalog: readonly AgentTitleRow[] = [],
): string | null {
  const code = (agentCode ?? "").trim();
  if (!code) return null;
  const fromDb = catalog.find((a) => a.code === code)?.title?.trim() ?? "";
  if (fromDb && fromDb !== code && !orkAgentTitleLooksLikeStage(fromDb)) return fromDb;
  if (isKnownOrkAgentCode(code)) return ORK_AGENT_FALLBACK_TITLES[code];
  return fromDb && !orkAgentTitleLooksLikeStage(fromDb) ? fromDb : null;
}

export function defaultAgentCodeForStage(
  stage: string | null | undefined,
  category: string | null | undefined,
): OrkAgentCode | null {
  const code = (stage ?? "").trim();
  if (!code) return null;
  const row = catalogRow(code);
  const agent = row?.defaultAgent ?? ORK_STAGE_CATALOG[code]?.defaultAgent;
  if (!agent) return null;
  if (agent === "category_expert") {
    return expertAgentCodeForCategory(category);
  }
  if (isKnownOrkAgentCode(agent)) return agent;
  return null;
}

export function resolveStageAgentCode(input: {
  stage: string | null | undefined;
  category?: string | null;
  agent_code?: string | null;
}): OrkAgentCode | null {
  const explicit = (input.agent_code ?? "").trim();
  if (explicit) return isKnownOrkAgentCode(explicit) ? explicit : null;
  return defaultAgentCodeForStage(input.stage, input.category ?? null);
}

export function formatOrkStageAgentLine(input: {
  stage: string | null | undefined;
  category?: string | null;
  agent_code?: string | null;
  catalog?: readonly AgentTitleRow[];
}): { stage_title: string; agent_title: string | null; stage_name: string } {
  const stage_title = orkStageTitle(input.stage);
  const agentCode = resolveStageAgentCode(input);
  const agent_title = agentCode ? resolveOrkAgentTitle(agentCode, input.catalog ?? []) : null;
  const stage_name = agent_title ? `${stage_title} — ${agent_title}` : stage_title;
  return { stage_title, agent_title, stage_name };
}