export const ORK_STAGES: Readonly<Record<string, string>> = {
  P1: "Приём",
  P2: "Классификация",
  P3: "Проверка",
  M1: "Механика: где повредили",
  M2: "Запрос складу / логистике / ОТК",
  M3: "Чья вина",
  M4: "Списание за счёт компании",
  M5: "Оценка клиента",
  F1: "Запрос на фабрику",
  F2: "Ответ фабрики",
  F3: "Поставка от фабрики",
  F4: "Рекламация фабрике",
  F5: "Возмещение получено",
  P4: "Решение",
  P5: "Исполнение",
  P6: "Контроль сроков",
  P7: "Закрытие",
};

export const ORK_CATEGORIES: Readonly<Record<string, string>> = {
  VH: "ВХ",
  MK: "МК",
  HW: "ФУРНИТУРА",
  NP: "НП",
  SRV: "Доставка и установка",
};

export const ORK_TYPES: Readonly<Record<string, string>> = {
  defect: "брак",
  mechanical: "механика",
  unclear: "неясно",
};

export const ORK_EXPERT_CATEGORY_CODES = ["VH", "MK", "HW", "NP", "SRV"] as const;
export type OrkExpertCategory = (typeof ORK_EXPERT_CATEGORY_CODES)[number];

export const ORK_EXPERT_CATEGORY_LABELS: Readonly<Record<OrkExpertCategory, string>> = {
  VH: "ВХ",
  MK: "МК",
  HW: "ФУРНИТУРА",
  NP: "НП",
  SRV: "Доставка и установка",
};

export const ORK_ROLES = [
  "ork_head",
  "sales_head",
  "ork_executor",
  "factory_coordinator",
  "client_manager",
  "ork_admin",
  "project_expert",
] as const;
export type OrkRole = (typeof ORK_ROLES)[number];

export const ORK_APPROVER_ROLES = ["ork_head", "sales_head"] as const;

export const ORK_ROLE_LABELS: Readonly<Record<OrkRole, string>> = {
  ork_head: "Руководитель ОРК",
  sales_head: "Руководитель продаж (РОП)",
  ork_executor: "Исполнитель ОРК",
  factory_coordinator: "Координатор фабрики",
  client_manager: "Менеджер клиента",
  ork_admin: "Администратор раздела",
  project_expert: "Эксперт проекта",
};

const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** ISO 8601 with fixed Moscow offset, e.g. 2026-12-10T17:45:12+03:00. */
export function toMskIso(date: Date): string {
  const d = new Date(date.getTime() + MSK_OFFSET_MS);
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+03:00`
  );
}

/** Short Moscow time, e.g. 10.12 17:45. */
export function toMskShort(date: Date): string {
  const d = new Date(date.getTime() + MSK_OFFSET_MS);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "Облучкова Ксения Михайловна" → "Облучкова К. М."; already short names are kept. */
export function shortPersonName(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return fullName.trim();
  const initials = parts
    .slice(1, 3)
    .map((p) => (p.endsWith(".") ? p : `${p.charAt(0).toUpperCase()}.`))
    .join(" ");
  return `${parts[0]} ${initials}`;
}

/**
 * Personal data never leaves the LK through MAX: phone-like sequences and
 * INN-like digit runs (10/12 digits) are masked in any free text.
 */
export function redactPersonalData(text: string): string {
  return text
    .replace(/(?:\+7|\b8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}\b/g, "[скрыто]")
    .replace(/\b\d{10}(?:\d{2})?\b/g, "[скрыто]");
}

export const ORK_DRAFT_KIND_LABELS: Readonly<Record<string, string>> = {
  client_reply: "Ответ клиенту",
  factory_request: "Письмо на фабрику",
  warehouse_request: "Запрос складу / логистике",
  manager_task: "Задача менеджеру",
};

export function draftKindLabel(kind: string): string {
  return ORK_DRAFT_KIND_LABELS[kind] ?? kind;
}

export function draftKindPhrase(kind: string): string {
  const label = draftKindLabel(kind);
  if (!label) return kind;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

export const ORK_CLAIM_UI_STAGES = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"] as const;

export const ORK_AGENT_STATE_LABELS: Readonly<Record<string, string>> = {
  works: "Работает",
  idle: "Свободен",
  waiting_you: "Ждёт вас",
  waiting_reply: "Ждёт ответа",
  failure: "Сбой",
  no_link: "Сбой",
  disabled: "Нет связи",
};

/** Moscow clock HH:MM for delivery banners. */
export function toMskClock(date: Date): string {
  const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
  const d = new Date(date.getTime() + MSK_OFFSET_MS);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

type StageAgentCatalogRow = { code: string; title: string; responsibility: string };

/** Fallback agent title for list UI when current_agent_code is not set on the claim. */
export function stageAgentTitleFromCatalog(
  stage: string | null | undefined,
  agents: readonly StageAgentCatalogRow[],
): string | null {
  if (!stage || !agents.length) return null;
  const stageName = ORK_STAGES[stage]?.trim();
  if (stageName) {
    const needle = stageName.toLowerCase();
    for (const ag of agents) {
      const title = ag.title?.trim();
      if (!title) continue;
      if (ag.responsibility.toLowerCase().includes(needle)) return title;
    }
  }
  const codeHint =
    stage === "P3"
      ? "expert"
      : stage === "P6"
        ? "deadline_control"
        : stage.startsWith("F")
          ? "factory_agent"
          : stage.startsWith("M")
            ? "mechanics_agent"
            : stage.startsWith("P5")
              ? "services"
              : "coordinator";
  const byCode = agents.find((a) => a.code === codeHint);
  return byCode?.title?.trim() || null;
}

export function formatRub(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount) || amount <= 0) return "—";
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(amount)} ₽`.replace(/\u00a0/g, " ");
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
