import type { AccessContext } from "../access/types";
import type { McpTokenRow } from "./tokens";

export type McpSession = {
  token: McpTokenRow;
  accessContext: AccessContext;
};