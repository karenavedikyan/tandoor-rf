import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatAgentConnectionStatus, isAgentOnline } from "../../src/agent-chat/presence";

describe("agent chat presence", () => {
  const now = Date.parse("2026-01-01T12:00:00.000Z");

  it("reports never connected", () => {
    assert.equal(formatAgentConnectionStatus(null, now), "ещё не подключался");
  });

  it("reports online within 5 minutes", () => {
    assert.equal(formatAgentConnectionStatus("2026-01-01T11:56:00.000Z", now), "в сети");
    assert.equal(isAgentOnline("2026-01-01T11:56:00.000Z", now), true);
  });

  it("reports minutes hours days ago", () => {
    assert.match(formatAgentConnectionStatus("2026-01-01T11:30:00.000Z", now), /минут/);
    assert.match(formatAgentConnectionStatus("2026-01-01T08:00:00.000Z", now), /час/);
    assert.match(formatAgentConnectionStatus("2025-12-28T12:00:00.000Z", now), /дн/);
  });
});