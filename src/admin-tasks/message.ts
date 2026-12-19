import { redactPersonalData } from "../ork/format";

export function buildAdminTaskMessengerText(input: {
  title: string;
  subject: string;
  todo: string;
  testPrefix?: string | null;
  resolvedLine?: string | null;
}): string {
  const lines = [
    input.testPrefix,
    "Тандор ЛК: нужно ваше действие",
    input.title.trim(),
    input.subject.trim(),
    `Что сделать: ${input.todo.trim()}`,
    input.resolvedLine?.trim() || null,
  ].filter((l): l is string => Boolean(l));
  return redactPersonalData(lines.join("\n"));
}

/** @deprecated use buildAdminTaskMessengerText with subject */
export function buildAdminTaskMessageText(input: {
  title: string;
  todo: string;
  path: string;
  origin?: string;
  subject?: string;
}): string {
  return buildAdminTaskMessengerText({
    title: input.title,
    subject: input.subject ?? input.title,
    todo: input.todo,
  });
}