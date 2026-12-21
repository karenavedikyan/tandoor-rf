import type { PoolClient } from "pg";
import { resolveClaimLkFeedRecipient } from "./agent-questions-addressee";

export async function resolveClaimEventRecipient(client: PoolClient, claimId: string): Promise<string | null> {
  return resolveClaimLkFeedRecipient(client, claimId);
}