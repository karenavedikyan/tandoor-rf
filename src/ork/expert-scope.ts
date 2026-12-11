import type { OrkActor } from "./access";

/** Claim categories from agents map to expert lines VH / MK / NP; HW (фурнитура) → MK. */
export const EXPERT_CLAIM_CATEGORY_CODES = ["VH", "MK", "NP", "HW"] as const;

export function claimCategoryVisibleToExpert(
  claimCategory: string | null,
  expertCategories: readonly string[],
): boolean {
  if (!claimCategory || !expertCategories.length) return false;
  if (expertCategories.includes(claimCategory)) return true;
  return claimCategory === "HW" && expertCategories.includes("MK");
}

/** SQL on alias `c` (ork_claims): $categoriesParam = text[], optional factory flag literal. */
export function expertClaimVisibilitySql(categoriesParam: number, includeFactorySql: boolean): string {
  const categoryMatch =
    `(c.category = ANY($${categoriesParam}::text[]) OR (c.category = 'HW' AND 'MK' = ANY($${categoriesParam}::text[])))`;
  if (!includeFactorySql) return categoryMatch;
  return `(${categoryMatch}
    OR c.stage LIKE 'F%'
    OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
    OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`;
}

export function actorIncludesFactoryClaims(actor: Pick<OrkActor, "orkRole" | "factoryCoordinator">): boolean {
  return actor.orkRole === "factory_coordinator" || Boolean(actor.factoryCoordinator);
}