import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isKnownMcpProtocolVersion, resolveEffectiveProtocolVersion } from "../headers";

describe("mcp MCP-Protocol-Version header", () => {
  it("recognizes supported versions including 2025-11-25", () => {
    assert.equal(isKnownMcpProtocolVersion("2025-11-25"), true);
    assert.equal(isKnownMcpProtocolVersion("2099-99-99"), false);
  });

  it("prefers negotiated version over header for audit", () => {
    assert.equal(resolveEffectiveProtocolVersion("2025-11-25", "2025-03-26"), "2025-11-25");
  });

  it("uses header when negotiate not yet stored and does not require known version", () => {
    assert.equal(resolveEffectiveProtocolVersion(undefined, "2099-01-01"), "2099-01-01");
  });
});