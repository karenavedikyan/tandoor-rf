/** Entry section codes (раздел). */
export const KB_ENTRY_TYPES_COMMON = [
  "rules",
  "instructions",
  "templates",
  "directories",
  "cases",
  "faq",
] as const;

export const KB_ENTRY_TYPES_ORK = ["factories", "defects", "solutions", "clients"] as const;

export type KbEntryType = (typeof KB_ENTRY_TYPES_COMMON)[number] | (typeof KB_ENTRY_TYPES_ORK)[number];

export const KB_ENTRY_TYPE_LABELS: Record<string, string> = {
  rules: "Правила",
  instructions: "Инструкции",
  templates: "Шаблоны",
  directories: "Справочники",
  cases: "Кейсы",
  faq: "Вопросы и ответы",
  factories: "Фабрики",
  defects: "Дефекты",
  solutions: "Решения",
  clients: "Клиенты",
};

export const KB_UPLOAD_STATE_LABELS: Record<string, string> = {
  queue: "В очереди",
  done: "Обработано",
  ask: "Нужен ответ",
  conf: "Ждёт админа",
};

export const KB_QUESTION_KIND_LABELS: Record<string, string> = {
  conflict: "Противоречие",
  dup: "Возможный дубль",
  private: "Конфиденциальное",
  web: "Из интернета",
};

export function entryTypesForDepartment(deptCode: string | null): string[] {
  const base = [...KB_ENTRY_TYPES_COMMON];
  if (deptCode === "ork" || deptCode === null) {
    return [...base, ...KB_ENTRY_TYPES_ORK];
  }
  return base;
}

export function allEntryTypes(): string[] {
  return [...KB_ENTRY_TYPES_COMMON, ...KB_ENTRY_TYPES_ORK];
}