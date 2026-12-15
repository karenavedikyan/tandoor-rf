import type { AccessContext } from "../access/types";
import { assertStage1TokenRole } from "../mcp/tools/access";

export function canUseLkAnalystChat(context: AccessContext): boolean {
  return context.status === "active" && assertStage1TokenRole(context);
}