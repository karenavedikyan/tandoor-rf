import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AccessContext } from "../../access/types";
import { MCP_TOOL_NAMES } from "../../mcp/tools/definitions";
import { listReadOnlyAnalystToolNames } from "../run";

const adminCtx: AccessContext = {
  userId: "00000000-0000-4000-8000-000000000001",
  role: "admin",
  status: "active",
  employeeId: null,
  employeeLinkConflict: false,
  hasEmployeeLink: false,
  hasScopedClientAccess: true,
  fullClientBase: true,
  explicitlyDeniedAll: false,
};

describe("LK analyst chat read-only tools", () => {
  it("lists only known MCP analyst tools", () => {
    const names = listReadOnlyAnalystToolNames(adminCtx);
    for (const name of names) {
      assert.ok((MCP_TOOL_NAMES as readonly string[]).includes(name));
    }
    const blocked = ["send_message", "write_client", "issue_code", "mcp_token_create"];
    for (const bad of blocked) {
      assert.equal(names.includes(bad), false);
    }
  });
});