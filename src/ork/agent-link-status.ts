import type { Pool } from "pg";
import { toMskClock, toMskShort } from "./format";
import { loadOrkExecutor } from "./executor";

export type AgentLinkStatus = {
  healthy: boolean;
  /** Совместимость: полная строка для подписи. */
  message: string;
  title: string;
  subtitle: string | null;
  lastDeliveredAt: string | null;
  failedSince: string | null;
  canRetry: boolean;
  executor: "agents" | "cowork";
  lastCoworkFetchAt: string | null;
};

export function formatAgentLinkLine(
  link: AgentLinkStatus,
  lastSeenAt: Date | string | null | undefined,
): string {
  if (!link.healthy) {
    return link.failedSince ? `Нет связи с ${toMskShort(new Date(link.failedSince))}` : "Нет связи";
  }
  if (link.lastDeliveredAt) return `Последняя доставка ${toMskShort(new Date(link.lastDeliveredAt))}`;
  if (lastSeenAt) return `Последняя связь ${toMskShort(new Date(lastSeenAt))}`;
  return "";
}

export async function loadAgentLinkStatus(pool: Pool): Promise<AgentLinkStatus> {
  const executor = await loadOrkExecutor(pool);
  if (executor === "cowork") {
    const cowork = await pool.query<{ delivered_at: Date | null }>(
      `SELECT delivered_at FROM ork_agent_webhook_outbox
        WHERE consumed_by = 'cowork'
        ORDER BY delivered_at DESC NULLS LAST LIMIT 1`,
    );
    const lastCowork = cowork.rows[0]?.delivered_at ?? null;
    const fetchLine = lastCowork
      ? ` Последний забор событий ${toMskShort(lastCowork)}.`
      : "";
    const subtitle = lastCowork
      ? `Последний забор событий ${toMskShort(lastCowork)}. Агенты остановлены.`
      : "Агенты остановлены.";
    return {
      healthy: true,
      message: `Работает Cowork.${fetchLine} Агенты остановлены.`,
      title: "Работает Cowork",
      subtitle,
      lastDeliveredAt: null,
      failedSince: null,
      canRetry: false,
      executor: "cowork",
      lastCoworkFetchAt: lastCowork ? lastCowork.toISOString() : null,
    };
  }
  const delivered = await pool.query<{ delivered_at: Date | null }>(
    `SELECT delivered_at FROM ork_agent_webhook_outbox WHERE status = 'delivered'
       ORDER BY delivered_at DESC NULLS LAST LIMIT 1`,
  );
  const failed = await pool.query<{ created_at: Date }>(
    `SELECT created_at FROM ork_agent_webhook_outbox WHERE status = 'failed'
       ORDER BY created_at DESC LIMIT 1`,
  );
  const pendingFailed = await pool.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE status IN ('pending', 'failed') AND attempts > 0`,
  );
  const hasIssues = Number(pendingFailed.rows[0]?.n ?? 0) > 0;
  const lastDelivered = delivered.rows[0]?.delivered_at ?? null;
  if (!hasIssues) {
    const subtitle = lastDelivered
      ? `Все решения доставлены, последняя доставка в ${toMskClock(lastDelivered)}`
      : "Все решения доставлены.";
    const message = lastDelivered
      ? `Агенты работают. ${subtitle}`
      : "Агенты работают. Все решения доставлены.";
    return {
      healthy: true,
      message,
      title: "Агенты работают",
      subtitle,
      lastDeliveredAt: lastDelivered ? lastDelivered.toISOString() : null,
      failedSince: null,
      canRetry: false,
      executor: "agents",
      lastCoworkFetchAt: null,
    };
  }
  const since = failed.rows[0]?.created_at ?? null;
  const subtitle = since
    ? `С ${toMskClock(since)}. Решения сохранены и уйдут агентам автоматически.`
    : "Решения сохранены и уйдут агентам автоматически.";
  return {
    healthy: false,
    message: since
      ? `Сбой доставки с ${toMskShort(since)}. ${subtitle}`
      : `Сбой доставки. ${subtitle}`,
    title: "Сбой доставки",
    subtitle,
    lastDeliveredAt: lastDelivered ? lastDelivered.toISOString() : null,
    failedSince: since ? since.toISOString() : null,
    canRetry: true,
    executor: "agents",
    lastCoworkFetchAt: null,
  };
}