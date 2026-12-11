export const ORK_SRV_ACT_STATUSES = ["not_received", "received", "paid"] as const;
export type OrkSrvActStatus = (typeof ORK_SRV_ACT_STATUSES)[number];

export const ORK_SRV_RESPONSIBILITY = ["yes", "no", "investigating"] as const;
export type OrkSrvResponsibility = (typeof ORK_SRV_RESPONSIBILITY)[number];

export const ORK_SRV_RECOMMENDATIONS = ["revisit_contractor", "withhold_payment", "close_without_withhold"] as const;
export type OrkSrvRecommendation = (typeof ORK_SRV_RECOMMENDATIONS)[number];

export type OrkSrvClaimFields = {
  srv_contractor_id: string | null;
  srv_contractor_name: string;
  srv_act_reference: string;
  srv_act_status: OrkSrvActStatus;
  srv_contractor_responsibility: OrkSrvResponsibility;
  srv_recommendation: OrkSrvRecommendation | "";
};

/** Плашка «Не оплачивать подрядчику…» и payment_hint для API агента. */
export function srvPaymentHint(claim: {
  category: string | null;
  closed_at: Date | string | null;
  srv_act_status: string;
  srv_contractor_responsibility: string;
}): boolean {
  if (claim.category !== "SRV") return false;
  if (claim.closed_at) return false;
  if (claim.srv_contractor_responsibility !== "investigating") return false;
  if (claim.srv_act_status === "received" || claim.srv_act_status === "paid") return false;
  return true;
}

export function srvFieldsForAgent(row: OrkSrvClaimFields & { category: string | null }): Record<string, unknown> | null {
  if (row.category !== "SRV") return null;
  return {
    contractor_id: row.srv_contractor_id,
    contractor_name: row.srv_contractor_name,
    act_reference: row.srv_act_reference,
    act_status: row.srv_act_status,
    contractor_responsibility: row.srv_contractor_responsibility,
    recommendation: row.srv_recommendation || null,
  };
}