import { getAppOrigin } from "../config";
import { redactPersonalData } from "../ork/format";

export function buildAdminTaskMessageText(input: {
  title: string;
  todo: string;
  path: string;
  origin?: string;
}): string {
  const origin = (input.origin ?? getAppOrigin() ?? "https://lk.tandoor.ru").replace(/\/$/, "");
  const path = input.path.startsWith("/") ? input.path : `/${input.path}`;
  const raw = [
    "Тандор ЛК: нужно ваше действие",
    input.title.trim(),
    `Что сделать: ${input.todo.trim()}`,
    `${origin}${path}`,
  ].join("\n");
  return redactPersonalData(raw);
}