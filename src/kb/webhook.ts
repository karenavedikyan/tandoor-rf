import { loadKbConfig } from "./config";

let fetchOverride: typeof fetch | undefined;

export function setKbWebhookFetchForTests(impl: typeof fetch | undefined): void {
  fetchOverride = impl;
}

/** Best-effort notify Librarian agent; failures are ignored (agent may poll). */
export function notifyKbAgent(eventType: string, payload: Record<string, unknown>): void {
  const config = loadKbConfig();
  if (!config.agentWebhookUrl || !config.agentWebhookToken) return;
  const body = JSON.stringify({ event: eventType, ...payload });
  void (fetchOverride ?? fetch)(config.agentWebhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.agentWebhookToken}`,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    /* silent */
  });
}