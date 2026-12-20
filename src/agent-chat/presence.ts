const ONLINE_WINDOW_MS = 5 * 60 * 1000;

export function formatAgentConnectionStatus(lastSeenAt: Date | string | null | undefined, now = Date.now()): string {
  if (!lastSeenAt) return "ещё не подключался";
  const t = lastSeenAt instanceof Date ? lastSeenAt.getTime() : new Date(lastSeenAt).getTime();
  if (Number.isNaN(t)) return "ещё не подключался";
  const diffMs = now - t;
  if (diffMs <= ONLINE_WINDOW_MS) return "в сети";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `был ${mins} ${pluralRu(mins, "минуту", "минуты", "минут")} назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `был ${hours} ${pluralRu(hours, "час", "часа", "часов")} назад`;
  const days = Math.floor(hours / 24);
  return `был ${days} ${pluralRu(days, "день", "дня", "дней")} назад`;
}

function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

export function isAgentOnline(lastSeenAt: Date | string | null | undefined, now = Date.now()): boolean {
  if (!lastSeenAt) return false;
  const t = lastSeenAt instanceof Date ? lastSeenAt.getTime() : new Date(lastSeenAt).getTime();
  if (Number.isNaN(t)) return false;
  return now - t <= ONLINE_WINDOW_MS;
}