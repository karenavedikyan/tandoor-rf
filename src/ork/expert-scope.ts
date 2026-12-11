import type { OrkActor } from "./access";
import { actorHasFactoryCoordinatorRole, actorIsProjectExpert } from "./profile-roles";

export const EXPERT_CLAIM_CATEGORY_CODES = ["VH", "MK", "HW", "NP", "SRV"] as const;

export function claimCategoryVisibleToExpert(
  claimCategory: string | null,
  expertCategories: readonly string[],
): boolean {
  if (!claimCategory || !expertCategories.length) return false;
  return expertCategories.includes(claimCategory);
}

/** SQL on alias `c` (ork_claims): $categoriesParam = text[], optional factory stages OR. */
export function expertClaimVisibilitySql(categoriesParam: number, includeFactorySql: boolean): string {
  const categoryMatch = `c.category = ANY($${categoriesParam}::text[])`;
  if (!includeFactorySql) return categoryMatch;
  return `(${categoryMatch}
    OR c.stage LIKE 'F%'
    OR EXISTS (SELECT 1 FROM ork_approvals fa WHERE fa.claim_id = c.id AND fa.stage LIKE 'F%')
    OR c.agent_blocks @> '[{"agent":"factory"}]'::jsonb)`;
}

export function actorIncludesFactoryClaims(
  actor: Pick<OrkActor, "orkRoles" | "factoryCoordinator">,
): boolean {
  return actorHasFactoryCoordinatorRole(actor.orkRoles) || Boolean(actor.factoryCoordinator);
}

export function actorHasExpertCategoryScope(actor: Pick<OrkActor, "orkRoles" | "expertCategories">): boolean {
  return actorIsProjectExpert(actor.orkRoles) && actor.expertCategories.length > 0;
}