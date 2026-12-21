import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const ui = require("../../public/ork-claim-sections-ui.js") as {
  agentWorkSummary: (aw: { summary: { total: number; waiting: number } }) => string;
  approvalsSummary: (a: Array<{ status: string; decision?: string }>) => string;
  timelineSummary: (e: unknown[]) => string;
  defaultSections: (input: Record<string, unknown>) => Array<{ id: string; title: string }>;
};

describe("ork claim sections ui", () => {
  it("agent work summary", () => {
    const t = ui.agentWorkSummary({ summary: { total: 1, waiting: 1 } });
    assert.match(t, /1 агент/);
    assert.match(t, /ждёт людей/);
  });

  it("approvals summary pending", () => {
    const t = ui.approvalsSummary([{ status: "pending" }, { status: "decided", decision: "ok" }]);
    assert.match(t, /ждём ответа: 1/);
    assert.match(t, /согласовано: 1/);
  });

  it("timeline summary with one event", () => {
    const t = ui.timelineSummary([{ id: 1 }]);
    assert.match(t, /1 запись/);
    assert.match(t, /Ход работы/);
  });

  it("default sections order starts with intake and chat", () => {
    const s = ui.defaultSections({
      intake: { section_subtitle: "заполнено 0 из 10" },
      chat: { count: 0 },
      agent_work: { summary: { total: 0, waiting: 0 } },
      approvals: [],
      events: [{ id: 1 }],
      claim: { manager_name: "М" },
      hasAgentWork: false,
      hasApprovals: false,
    });
    assert.equal(s[0].id, "intake");
    assert.equal(s[1].id, "chat");
    assert.ok(s.some((x) => x.id === "timeline"));
  });
});