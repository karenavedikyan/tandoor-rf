import { randomUUID } from "node:crypto";
import { loadKbConfig } from "./config";

let fetchOverride: typeof fetch | undefined;

/** Stable delivery id per logical event; bounded LRU by insertion order. */
const deliveryIdCache = new Map<string, string>();

export const KB_WEBHOOK_DELIVERY_ID_CACHE_MAX = 500;

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export function setKbWebhookFetchForTests(impl: typeof fetch | undefined): void {
  deliveryIdCache.clear();
  fetchOverride = impl;
}

function touchDeliveryCacheKey(key: string): string | undefined {
  const existing = deliveryIdCache.get(key);
  if (existing === undefined) return undefined;
  deliveryIdCache.delete(key);
  deliveryIdCache.set(key, existing);
  return existing;
}

function storeDeliveryId(key: string, id: string): void {
  if (deliveryIdCache.has(key)) {
    deliveryIdCache.delete(key);
  } else while (deliveryIdCache.size >= KB_WEBHOOK_DELIVERY_ID_CACHE_MAX) {
    const oldest = deliveryIdCache.keys().next().value;
    if (oldest === undefined) break;
    deliveryIdCache.delete(oldest);
  }
  deliveryIdCache.set(key, id);
}

function deliveryCacheKey(event: string, entityId: string, payload: Record<string, unknown>): string {
  if (event === "question_decided") {
    const state = payload.state != null ? String(payload.state) : "";
    const decidedAt = payload.decided_at != null ? String(payload.decided_at) : "";
    return `${event}:${entityId}:${state}:${decidedAt}`;
  }
  return `${event}:${entityId}`;
}

function webhookDeliveryId(event: string, entityId: string, payload: Record<string, unknown>): string {
  const key = deliveryCacheKey(event, entityId, payload);
  const hit = touchDeliveryCacheKey(key);
  if (hit) return hit;
  const id = randomUUID();
  storeDeliveryId(key, id);
  return id;
}

function primaryEntityId(event: string, payload: Record<string, unknown>): string | null {
  if (event === "upload_created") {
    const id = payload.upload_id;
    return id != null ? String(id) : null;
  }
  if (event === "question_decided") {
    const id = payload.question_id;
    return id != null ? String(id) : null;
  }
  return null;
}

function serializeWebhookField(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value;
}

function buildWebhookBody(event: string, payload: Record<string, unknown>): string | null {
  const bodyObj: Record<string, unknown> = { event, ...payload };
  if (event === "upload_created" && payload.upload_id != null) {
    bodyObj.upload_id = String(payload.upload_id);
  }
  if (event === "question_decided" && payload.question_id != null) {
    bodyObj.question_id = String(payload.question_id);
    if (payload.decided_at != null) bodyObj.decided_at = serializeWebhookField(payload.decided_at);
  }
  const body = JSON.stringify(bodyObj);
  if (Buffer.byteLength(body, "utf8") > MAX_WEBHOOK_BODY_BYTES) return null;
  return body;
}

/** Best-effort notify Librarian agent; failures are ignored (agent may poll). */
export function notifyKbAgent(event: "upload_created" | "question_decided", payload: Record<string, unknown>): void {
  const config = loadKbConfig();
  if (!config.agentWebhookUrl || !config.agentWebhookToken) return;
  const entityId = primaryEntityId(event, payload);
  if (!entityId) return;
  const body = buildWebhookBody(event, payload);
  if (!body) return;
  const deliveryId = webhookDeliveryId(event, entityId, payload);
  void (fetchOverride ?? fetch)(config.agentWebhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Pplx-Automation-Webhook-Token": config.agentWebhookToken,
      "x-pplx-webhook-delivery-id": deliveryId,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    /* silent */
  });
}