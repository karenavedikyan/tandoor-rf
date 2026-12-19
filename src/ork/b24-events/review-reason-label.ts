const B24_REVIEW_REASON_LABELS: Record<string, string> = {
  executor_ok_no_pretension: "Исполнитель из штата ОРК, в названии нет метки претензии",
  pretension_executor_not_staff: "В названии есть претензия, исполнитель не из штата ОРК",
  review: "Задача требует ручной проверки",
};

export function b24ReviewReasonLabel(code: string): string {
  const key = code.trim();
  return B24_REVIEW_REASON_LABELS[key] ?? key;
}