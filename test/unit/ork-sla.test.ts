import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeClaimSla, normWindowMs } from "../../src/ork/sla";

describe("ORK claim SLA", () => {
  const norms = { clientReplyHours: 2, materialsDays: 2, decisionDays: 1, factoryDays: 2 };

  it("overdue when due is in the past", () => {
    const now = new Date("2026-12-11T12:00:00+03:00");
    const r = computeClaimSla({
      stage: "P4",
      sla: { decision_due: "2026-12-11T11:00:00+03:00" },
      closedAt: null,
      now,
      norms,
    });
    assert.equal(r.sla, "overdue");
    assert.equal(r.sla_due_at, new Date("2026-12-11T11:00:00+03:00").toISOString());
  });

  it("warn below 25% of decision window", () => {
    const windowMs = normWindowMs("decision", norms);
    const due = new Date("2026-12-11T18:00:00+03:00");
    const now = new Date(due.getTime() - windowMs * 0.2);
    const r = computeClaimSla({
      stage: "P4",
      sla: { decision_due: due.toISOString() },
      closedAt: null,
      now,
      norms,
    });
    assert.equal(r.sla, "warn");
  });

  it("ok above 25% threshold", () => {
    const windowMs = normWindowMs("decision", norms);
    const due = new Date("2026-12-11T18:00:00+03:00");
    const now = new Date(due.getTime() - windowMs * 0.3);
    const r = computeClaimSla({
      stage: "P4",
      sla: { decision_due: due.toISOString() },
      closedAt: null,
      now,
      norms,
    });
    assert.equal(r.sla, "ok");
  });

  it("closed claims are always ok", () => {
    const r = computeClaimSla({
      stage: "P4",
      sla: { decision_due: "2020-01-01T00:00:00+03:00" },
      closedAt: new Date(),
      now: new Date(),
      norms,
    });
    assert.equal(r.sla, "ok");
    assert.equal(r.sla_due_at, null);
  });
});