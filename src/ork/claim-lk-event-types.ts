export const ORK_CLAIM_STAGE_EVENT = "ork.claim.stage";
export const ORK_CLAIM_CLOSED_EVENT = "ork.claim.closed";
export const ORK_CLAIM_APPROVAL_EVENT = "ork.claim.approval";
export const ORK_CLAIM_EXPERT_EVENT = "ork.claim.expert";

export function orkClaimLkBody(claimNo: string, clientName: string): string {
  return `Рекламация №${claimNo} · ${clientName || "—"}`;
}