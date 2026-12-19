import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);

type TimelineUi = {
  packTimelineRows: (items: Array<{ eventKind: string; at: string }>) => Array<{ type: string; count?: number; rest?: unknown[] }>;
  approvalCreatedHeadline: (
    event: { approval_id?: string },
    approvals: Array<{ id: string; mine?: boolean; approvers?: Array<{ name: string }> }>,
  ) => string;
};

const ui = require("../../public/ork-claim-timeline-ui.js") as TimelineUi;

describe("ork claim timeline ui", () => {
  it("merges consecutive approval_route_changed within 10 minutes", () => {
    const items = [
      { eventKind: "approval_route_changed", at: "2026-12-10T12:00:00.000Z" },
      { eventKind: "approval_route_changed", at: "2026-12-10T11:55:00.000Z" },
      { eventKind: "approval_route_changed", at: "2026-12-10T11:52:00.000Z" },
      { eventKind: "comment", at: "2026-12-10T10:00:00.000Z" },
      { eventKind: "approval_route_changed", at: "2026-12-10T09:00:00.000Z" },
    ];
    const rows = ui.packTimelineRows(items);
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.type, "route-group");
    assert.equal(rows[0]!.count, 2);
    assert.equal(rows[1]!.type, "single");
    assert.equal(rows[2]!.type, "single");
  });

  it("does not merge approval_route_changed more than 10 minutes apart", () => {
    const items = [
      { eventKind: "approval_route_changed", at: "2026-12-10T12:00:00.000Z" },
      { eventKind: "approval_route_changed", at: "2026-12-10T11:40:00.000Z" },
    ];
    const rows = ui.packTimelineRows(items);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.type, "single");
    assert.equal(rows[1]!.type, "single");
  });

  it("approval_created headline for mine / others / missing approval", () => {
    const approvals = [
      { id: "a1", mine: true, approvers: [{ name: "Иванов" }] },
      { id: "a2", mine: false, approvers: [{ name: "Петров" }, { name: "Сидоров" }] },
    ];
    assert.equal(ui.approvalCreatedHeadline({ approval_id: "a1" }, approvals), "Запрошено ваше решение");
    assert.equal(ui.approvalCreatedHeadline({ approval_id: "a2" }, approvals), "Запрошено решение: Петров, Сидоров");
    assert.equal(ui.approvalCreatedHeadline({ approval_id: "missing" }, approvals), "Запрошено решение");
  });
});