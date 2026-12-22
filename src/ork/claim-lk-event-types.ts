export const ORK_CLAIM_STAGE_EVENT = "ork.claim.stage";
export const ORK_CLAIM_CLOSED_EVENT = "ork.claim.closed";
export const ORK_CLAIM_APPROVAL_EVENT = "ork.claim.approval";
export const ORK_CLAIM_EXPERT_EVENT = "ork.claim.expert";
export const ORK_CLAIM_CHAT_AGENT_EVENT = "ork.claim.chat_agent";
export const ORK_CLAIM_CHAT_THREAD_EVENT = "ork.claim.chat_thread";

export function orkClaimLkBody(claimNo: string, clientName: string): string {
  return `Рекламация №${claimNo} · ${clientName || "—"}`;
}