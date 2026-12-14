import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { constantTimeEqual, generateMcpToken, hashMcpToken } from "../crypto";
import { checkMcpRateLimit, resetMcpRateLimitForTests } from "../rate-limit";
import type { AccessContext } from "../../access/types";
import { canUseMcpTool } from "../tools/access";

function ctx(partial: Partial<AccessContext> & Pick<AccessContext, "role">): AccessContext {
  return {
    userId: "00000000-0000-4000-8000-000000000001",
    status: "active",
    employeeId: null,
    employeeLinkConflict: false,
    hasEmployeeLink: false,
    hasScopedClientAccess: false,
    fullClientBase: false,
    explicitlyDeniedAll: false,
    ...partial,
  };
}

describe("mcp crypto", () => {
  it("hashes and compares tokens without storing plaintext", () => {
    const token = generateMcpToken();
    assert.ok(token.startsWith("mcp_"));
    const hash = hashMcpToken(token);
    assert.equal(hash.length, 64);
    assert.ok(constantTimeEqual(hash, hashMcpToken(token)));
    assert.equal(constantTimeEqual(hash, hashMcpToken(generateMcpToken())), false);
  });
});

describe("mcp rate limit", () => {
  it("allows up to 60 calls per minute per token", () => {
    resetMcpRateLimitForTests();
    const id = "tok-1";
    for (let i = 0; i < 60; i += 1) {
      assert.equal(checkMcpRateLimit(id).ok, true);
    }
    const blocked = checkMcpRateLimit(id);
    assert.equal(blocked.ok, false);
  });
});

describe("mcp tool visibility", () => {
  it("admin and director see client tools when active readers", () => {
    const admin = ctx({ role: "admin", fullClientBase: true, hasScopedClientAccess: true });
    assert.equal(canUseMcpTool(admin, "clients_search"), true);
    assert.equal(canUseMcpTool(admin, "ork_claims"), true);

    const director = ctx({ role: "director", fullClientBase: true, hasScopedClientAccess: true });
    assert.equal(canUseMcpTool(director, "scope_summary"), true);
  });

  it("manager without client read is denied tools", () => {
    const manager = ctx({ role: "manager", hasScopedClientAccess: false });
    assert.equal(canUseMcpTool(manager, "clients_search"), false);
    assert.equal(canUseMcpTool(manager, "ork_claims"), false);
  });

  it("assistant cannot use work_tasks", () => {
    const assistant = ctx({ role: "assistant", hasScopedClientAccess: true });
    assert.equal(canUseMcpTool(assistant, "work_tasks"), false);
  });
});