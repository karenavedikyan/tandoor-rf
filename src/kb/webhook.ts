import { randomUUID } from "node:crypto";
import { loadKbConfig } from "./config";

let fetchOverride: typeof fetch | undefined;

/** Stable delivery id per logical event (same entity → same id on resend). */
const deliveryIdCache = new Map<string, string>();

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export function setKbWebhookFetchForTests(impl: typeof fetch | undefined): void {
  deliveryIdCache.clear();
  fetchOverride = impl;
}

function webhookDeliveryId(event: string, entityId: string): string {
  const key = `${event}:${entityId}`;
  let id = deliveryIdCache.get(key);
  if (!id) {
    id = randomUUID();
    deliveryIdCache.set(key, id);
  }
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

function buildWebhookBody(event: string, payload: Record<string, unknown>): string | null {
  const bodyObj: Record<string, unknown> = { event, ...payload };
  if (event === "upload_created" && payload.upload_id != null) {
    bodyObj.upload_id = String(payload.upload_id);
  }
  if (event === "question_decided" && payload.question_id != null) {
    bodyObj.question_id = String(payload.question_id);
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
  const deliveryId = webhookDeliveryId(event, entityId);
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