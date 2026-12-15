/** Короткие сообщения об ошибках Evo для интерфейса (без технических деталей). */

export function lkAnalystEvoHttpErrorMessage(statusCode: number, errorCode: string | null): string {
  if (statusCode === 401 || errorCode === "invalid_api_key") {
    return "Нет доступа к агенту Evo. Проверьте настройку сервера.";
  }
  if (statusCode === 402 || errorCode === "credits_exhausted") {
    return "Исчерпан лимит кредитов агента Evo.";
  }
  if (statusCode === 429) {
    if (errorCode === "credits_exhausted") return "Исчерпан лимит кредитов агента Evo.";
    return "Слишком много запросов к агенту Evo. Подождите немного.";
  }
  if (statusCode === 504 || errorCode === "generation_timeout") {
    return "Превышено время ожидания ответа агента.";
  }
  if (statusCode === 403 && errorCode === "api_disabled") {
    return "Доступ к агенту Evo по API отключён.";
  }
  return "Не удалось получить ответ. Повторите позже.";
}

export function lkAnalystEvoStreamFailureMessage(errorCode: string | null): string {
  if (errorCode === "credits_exhausted") return "Исчерпан лимит кредитов агента Evo.";
  if (errorCode === "generation_timeout") return "Превышено время ожидания ответа агента.";
  if (errorCode === "rate_limited") return "Слишком много запросов к агенту Evo. Подождите немного.";
  return "Не удалось получить ответ. Повторите позже.";
}

export function parseEvoJsonErrorCode(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: string } };
    const code = parsed?.error?.code;
    return typeof code === "string" ? code : null;
  } catch {
    return null;
  }
}