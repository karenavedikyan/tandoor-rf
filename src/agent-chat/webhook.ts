import type { Pool } from "pg";
import { AGENT_WEBHOOK_RETRY_MINUTES, AGENT_WEBHOOK_TIMEOUT_MS, loadOrkConfig } from "../ork/config";
import { loadOrkExecutor } from "../ork/executor";
import { buildDeliveryId } from "../ork/agent-webhook";
import { loadKbConfig } from "../kb/config";
import { loadCustomAgentSignalTargets, recordAgentSignalDeliveryOutcome } from "./signal-store";

let fetchOverride: typeof fetch | undefined;

export function setAgentChatWebhookFetchForTests(impl: typeof fetch | undefined): void {
  fetchOverride = impl;
}

type WebhookTargets = { url: string | null; token: string | null; customSignal: boolean };

async function webhookTargetsForAgent(pool: Pool, code: string): Promise<WebhookTargets> {
  if (code === "ork") {
    const c = loadOrkConfig();
    return { url: c.agentWebhookUrl, token: c.agentWebhookToken, customSignal: false };
  }
  if (code === "kb") {
    const c = loadKbConfig();
    return { url: c.agentWebhookUrl, token: c.agentWebhookToken, customSignal: false };
  }
  const custom = await loadCustomAgentSignalTargets(pool, code);
  if (custom.deleted || custom.builtin) {
    return { url: null, token: null, customSignal: false };
  }
  return { url: custom.url, token: custom.token, customSignal: true };
}

export type AgentChatWebhookPayload = {
  event: "agent_chat.message";
  message_id: number;
  to_agent: string;
  channel: "dm" | "room";
  room: string | null;
  from: { kind: "admin"; name: string };
  text: string;
  needs_reply: boolean;
  created_at: string;
  lk_url: string;
};

async function loadDeliveryContext(
  pool: Pool,
  deliveryId: number,
): Promise<{
  delivery_id: number;
  message_id: string;
  agent_code: string;
  attempts: number;
  text: string;
  needs_reply: boolean;
  created_at: Date;
  admin_name: string;
  channel: "dm" | "room";
  room_code: string | null;
  agent_deleted: boolean;
} | null> {
  const r = await pool.query<{
    delivery_id: string;
    message_id: string;
    agent_code: string;
    attempts: number;
    text: string;
    needs_reply: boolean;
    created_at: Date;
    admin_name: string | null;
    room_id: string | null;
    dm_agent_id: string | null;
    room_code: string | null;
    author_user_id: string | null;
    agent_deleted_at: Date | null;
  }>(
    `SELECT d.id::text AS delivery_id, d.message_id::text, a.code AS agent_code, d.attempts,
            m.text, m.needs_reply, m.created_at, u.full_name AS admin_name,
            m.room_id::text, m.dm_agent_id::text, r.code AS room_code, m.author_user_id::text,
            a.deleted_at AS agent_deleted_at
       FROM agent_chat_deliveries d
       JOIN agent_chat_messages m ON m.id = d.message_id
       JOIN agent_chat_agents a ON a.id = d.agent_id
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN agent_chat_rooms r ON r.id = m.room_id
      WHERE d.id = $1`,
    [deliveryId],
  );
  const row = r.rows[0];
  if (!row || !row.author_user_id) return null;
  const channel: "dm" | "room" = row.room_id ? "room" : "dm";
  return {
    delivery_id: Number(row.delivery_id),
    message_id: row.message_id,
    agent_code: row.agent_code,
    attempts: row.attempts,
    text: row.text,
    needs_reply: row.needs_reply,
    created_at: row.created_at,
    admin_name: row.admin_name ?? "Администратор",
    channel,
    room_code: row.room_code,
    agent_deleted: Boolean(row.agent_deleted_at),
  };
}

function buildPayload(ctx: NonNullable<Awaited<ReturnType<typeof loadDeliveryContext>>>, origin: string): AgentChatWebhookPayload {
  return {
    event: "agent_chat.message",
    message_id: Number(ctx.message_id),
    to_agent: ctx.agent_code,
    channel: ctx.channel,
    room: ctx.room_code,
    from: { kind: "admin", name: ctx.admin_name },
    text: ctx.text,
    needs_reply: ctx.needs_reply,
    created_at: ctx.created_at.toISOString(),
    lk_url: `${origin.replace(/\/$/, "")}/admin/agent-chat`,
  };
}

/** Attempt one webhook delivery for a queued row. */
export async function attemptAgentChatDelivery(pool: Pool, deliveryId: number): Promise<"delivered" | "pending" | "failed" | "skipped"> {
  const claimed = await pool.query<{ id: string }>(
    `UPDATE agent_chat_deliveries
        SET locked_until = NOW() + INTERVAL '30 seconds'
      WHERE id = $1 AND status = 'queued' AND next_attempt_at <= NOW()
        AND (locked_until IS NULL OR locked_until < NOW())
      RETURNING id::text`,
    [deliveryId],
  );
  if (!claimed.rows[0]) return "skipped";

  const ctx = await loadDeliveryContext(pool, deliveryId);
  if (!ctx) {
    await pool.query(
      `UPDATE agent_chat_deliveries
          SET locked_until = NULL, next_attempt_at = 'infinity'::timestamptz
        WHERE id = $1`,
      [deliveryId],
    );
    return "skipped";
  }

  if (ctx.agent_deleted) {
    await pool.query(
      `UPDATE agent_chat_deliveries
          SET locked_until = NULL, next_attempt_at = 'infinity'::timestamptz
        WHERE id = $1`,
      [deliveryId],
    );
    return "skipped";
  }

  if (ctx.agent_code === "ork" && (await loadOrkExecutor(pool)) === "cowork") {
    await pool.query(
      `UPDATE agent_chat_deliveries
          SET locked_until = NULL, next_attempt_at = 'infinity'::timestamptz
        WHERE id = $1`,
      [deliveryId],
    );
    return "skipped";
  }

  const targets = await webhookTargetsForAgent(pool, ctx.agent_code);
  let httpStatus: number | null = null;
  let error: string | null = null;
  const origin = loadOrkConfig().publicOrigin;
  const payload = buildPayload(ctx, origin);
  const deliveryIdHeader = buildDeliveryId("agent-chat", ctx.message_id, ctx.agent_code);

  const isBuiltin = ctx.agent_code === "ork" || ctx.agent_code === "kb";

  if (!targets.url || !targets.token) {
    if (!isBuiltin) {
      await pool.query(
        `UPDATE agent_chat_deliveries
            SET locked_until = NULL, next_attempt_at = 'infinity'::timestamptz
          WHERE id = $1`,
        [deliveryId],
      );
      if (targets.customSignal && targets.url && !targets.token) {
        await recordAgentSignalDeliveryOutcome(pool, ctx.agent_code, { ok: false, error: "NOT_CONFIGURED" });
      }
      return "skipped";
    }
    error = "NOT_CONFIGURED";
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AGENT_WEBHOOK_TIMEOUT_MS);
    try {
      const response = await (fetchOverride ?? fetch)(targets.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Pplx-Automation-Webhook-Token": targets.token,
          "x-pplx-webhook-delivery-id": deliveryIdHeader,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      });
      httpStatus = response.status;
      await response.arrayBuffer().catch(() => undefined);
      if (response.status < 200 || response.status >= 300) error = `HTTP_${response.status}`;
    } catch (e) {
      error = e instanceof Error && e.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
    } finally {
      clearTimeout(timer);
    }
  }

  const attempts = ctx.attempts + 1;
  if (!error) {
    await pool.query(
      `UPDATE agent_chat_deliveries
          SET status = 'delivered', attempts = $2, delivered_at = NOW(), locked_until = NULL,
              next_attempt_at = NOW()
        WHERE id = $1`,
      [deliveryId, attempts],
    );
    if (targets.customSignal) {
      await recordAgentSignalDeliveryOutcome(pool, ctx.agent_code, { ok: true, error: null });
    }
    return "delivered";
  }

  const delay = AGENT_WEBHOOK_RETRY_MINUTES[attempts - 1];
  const finalFail = delay === undefined;
  if (targets.customSignal && finalFail) {
    await recordAgentSignalDeliveryOutcome(pool, ctx.agent_code, { ok: false, error });
  }
  await pool.query(
    `UPDATE agent_chat_deliveries
        SET attempts = $2, locked_until = NULL, status = 'queued',
            next_attempt_at = CASE
              WHEN $3::int IS NULL THEN 'infinity'::timestamptz
              ELSE NOW() + make_interval(mins => $3::int)
            END
      WHERE id = $1`,
    [deliveryId, attempts, delay ?? null],
  );
  void httpStatus;
  return finalFail ? "failed" : "pending";
}

export function deliverAgentChatSoon(pool: Pool, deliveryId: number): void {
  void attemptAgentChatDelivery(pool, deliveryId).catch(() => undefined);
}

export async function deliverDueAgentChatDeliveries(pool: Pool, limit = 20): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id::text FROM agent_chat_deliveries
      WHERE status = 'queued' AND next_attempt_at <= NOW()
        AND (locked_until IS NULL OR locked_until < NOW())
      ORDER BY next_attempt_at
      LIMIT $1`,
    [limit],
  );
  for (const row of due.rows) {
    await attemptAgentChatDelivery(pool, Number(row.id));
  }
  return due.rows.length;
}

export function startAgentChatWebhookWorker(pool: Pool, intervalMs = 20_000): { stop: () => void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void deliverDueAgentChatDeliveries(pool)
      .catch(() => undefined)
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  return {
    stop: () => clearInterval(timer),
  };
}