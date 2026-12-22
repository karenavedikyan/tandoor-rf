export const ORK_CLAIM_STAGE_EVENT = "ork.claim.stage";
export const ORK_CLAIM_CLOSED_EVENT = "ork.claim.closed";
export const ORK_CLAIM_APPROVAL_EVENT = "ork.claim.approval";
export const ORK_CLAIM_EXPERT_EVENT = "ork.claim.expert";
export const ORK_CLAIM_CHAT_AGENT_EVENT = "ork.claim.chat_agent";
export const ORK_CLAIM_CHAT_AGENT_DM_EVENT = "ork.claim.chat_agent_dm";

export const ORK_DM_AGENT_BODY_PREFIX = "#ork_dm_agent=";

export function orkClaimLkBodyWithDmAgent(claimNo: string, clientName: string, agentCode: string): string {
  return `${orkClaimLkBody(claimNo, clientName)}\n${ORK_DM_AGENT_BODY_PREFIX}${agentCode}`;
}

export function orkClaimLkBody(claimNo: string, clientName: string): string {
  return `Рекламация №${claimNo} · ${clientName || "—"}`;
}