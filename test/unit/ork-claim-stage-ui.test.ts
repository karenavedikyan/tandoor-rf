import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);

type StageUi = {
  buildHistorySegments: (
    history: Array<{ stage: string; reached_at: string }>,
    closedAt: string | null,
    nowMs: number,
  ) => Array<{ stage: string; start: number; end: number }>;
  sumDurationForStageCodes: (
    segments: Array<{ stage: string; start: number; end: number }>,
    codes: string[],
  ) => number;
  approvalBadgeState: (
    approvals: Array<{ stage: string; status: string; decision?: string | null; approvers?: Array<{ decision: string | null }> }>,
    codes: string[],
  ) => string;
  findLastAgentLog: (
    events: Array<{ kind: string; created_at: string; agent_code?: string | null }>,
    segments: Array<{ stage: string; start: number; end: number }>,
    codes: string[],
  ) => { created_at: string } | null;
  countWorkItemsInStage: (
    items: Array<{ at: string }>,
    segments: Array<{ stage: string; start: number; end: number }>,
    codes: string[],
  ) => number;
  stageCodesForScaleStep: (step: { kind: string; code: string; branch?: { variant: string; sub_codes?: string[] } }) => string[];
  sumDurationForSlaKind: (
    segments: Array<{ stage: string; start: number; end: number }>,
    kind: string,
  ) => number;
  normMsForKind: (kind: string, norms: { clientReplyHours: number; decisionDays: number }) => number;
};

const ui = require("../../public/ork-claim-stage-ui.js") as StageUi;

const t0 = "2026-12-10T08:00:00.000Z";
const t1 = "2026-12-10T10:00:00.000Z";
const t2 = "2026-12-10T14:00:00.000Z";
const tNow = "2026-12-10T18:00:00.000Z";

describe("ork claim stage ui", () => {
  it("computes single visit duration until next stage", () => {
    const history = [
      { stage: "P1", reached_at: t0 },
      { stage: "P2", reached_at: t1 },
    ];
    const segs = ui.buildHistorySegments(history, null, Date.parse(tNow));
    const ms = ui.sumDurationForStageCodes(segs, ["P1"]);
    assert.equal(ms, Date.parse(t1) - Date.parse(t0));
  });

  it("sums repeat visits when history lists same stage twice", () => {
    const history = [
      { stage: "P3", reached_at: t0 },
      { stage: "P4", reached_at: t1 },
      { stage: "P3", reached_at: t2 },
    ];
    const closed = "2026-12-10T20:00:00.000Z";
    const segs = ui.buildHistorySegments(history, closed, Date.parse(closed));
    const ms = ui.sumDurationForStageCodes(segs, ["P3"]);
    const first = Date.parse(t1) - Date.parse(t0);
    const second = Date.parse(closed) - Date.parse(t2);
    assert.equal(ms, first + second);
  });

  it("uses closed_at as end for open claim last segment", () => {
    const history = [{ stage: "P7", reached_at: t0 }];
    const closed = "2026-12-11T08:00:00.000Z";
    const segs = ui.buildHistorySegments(history, closed, Date.parse(tNow));
    assert.equal(segs[0]!.end, Date.parse(closed));
  });

  it("branch step codes cover M or F substeps", () => {
    const mCodes = ui.stageCodesForScaleStep({
      kind: "branch",
      code: "M1–M5",
      branch: { variant: "M", sub_codes: ["M1", "M2", "M3", "M4", "M5"] },
    });
    assert.deepEqual(mCodes, ["M1", "M2", "M3", "M4", "M5"]);
    const fCodes = ui.stageCodesForScaleStep({
      kind: "branch",
      code: "F1–F5",
      branch: { variant: "F", sub_codes: ["F1", "F2"] },
    });
    assert.deepEqual(fCodes, ["F1", "F2"]);
  });

  it("approval badge: pending / approved / rejected / none", () => {
    const base = { stage: "P4", status: "pending", approvers: [{ decision: null }] };
    assert.equal(ui.approvalBadgeState([base], ["P4"]), "pending");
    assert.equal(
      ui.approvalBadgeState([{ stage: "P4", status: "decided", decision: "ok", approvers: [{ decision: "ok" }] }], ["P4"]),
      "approved",
    );
    assert.equal(
      ui.approvalBadgeState([{ stage: "P4", status: "decided", approvers: [{ decision: "no" }] }], ["P4"]),
      "rejected",
    );
    assert.equal(ui.approvalBadgeState([], ["P4"]), "none");
    assert.equal(
      ui.approvalBadgeState([{ stage: "F3", status: "pending", approvers: [] }], ["F1", "F2", "F3"]),
      "pending",
    );
  });

  it("picks last agent_log in stage window and counts timeline items", () => {
    const history = [
      { stage: "P2", reached_at: t0 },
      { stage: "P3", reached_at: t1 },
    ];
    const segs = ui.buildHistorySegments(history, null, Date.parse(tNow));
    const events = [
      { kind: "agent_log", created_at: "2026-12-10T08:30:00.000Z", agent_code: "a" },
      { kind: "agent_log", created_at: "2026-12-10T09:30:00.000Z", agent_code: "b" },
      { kind: "agent_log", created_at: "2026-12-10T11:00:00.000Z", agent_code: "c" },
    ];
    const log = ui.findLastAgentLog(events, segs, ["P2"]);
    assert.equal(log!.created_at, "2026-12-10T09:30:00.000Z");
    const items = [
      { at: "2026-12-10T08:10:00.000Z" },
      { at: "2026-12-10T09:00:00.000Z" },
      { at: "2026-12-10T12:00:00.000Z" },
    ];
    assert.equal(ui.countWorkItemsInStage(items, segs, ["P2"]), 2);
  });

  it("formats duration with hours and minutes", () => {
    const uiFull = require("../../public/ork-claim-stage-ui.js") as { formatDurationHuman: (ms: number) => string };
    assert.equal(uiFull.formatDurationHuman(0), "меньше минуты");
    assert.equal(uiFull.formatDurationHuman(59 * 1000), "меньше минуты");
    assert.equal(uiFull.formatDurationHuman(60 * 1000), "1 мин");
    assert.equal(uiFull.formatDurationHuman(45 * 60000), "45 мин");
    assert.equal(uiFull.formatDurationHuman(90 * 60000), "1 ч 30 мин");
    assert.equal(uiFull.formatDurationHuman(100 * 60000), "1 ч 40 мин");
    assert.equal(uiFull.formatDurationHuman(26 * 3600000), "1 дн 2 ч");
  });

  it("marks done main stage without history as passed without timestamp", () => {
    const mod = require("../../public/ork-claim-stage-ui.js") as {
      buildPanelContext: (input: {
        step: { kind: string; code: string; state: string; agent_title?: string };
        stage_history: Array<{ stage: string; reached_at: string }>;
        closed_at: string | null;
        sla_norms: { clientReplyHours: number; decisionDays: number };
        events: unknown[];
        approvals: unknown[];
        resolveAgentTitle: () => string;
      }) => { noTimestamps?: boolean };
    };
    const norms = { clientReplyHours: 24, decisionDays: 3 };
    const base = {
      stage_history: [{ stage: "P3", reached_at: t0 }],
      closed_at: null as string | null,
      sla_norms: norms,
      events: [] as unknown[],
      approvals: [] as unknown[],
      resolveAgentTitle: () => "Агент",
    };
    const skipped = mod.buildPanelContext({
      ...base,
      step: { kind: "main", code: "P1", state: "done", agent_title: "Классификатор" },
    });
    assert.equal(skipped.noTimestamps, true);
    const withVisit = mod.buildPanelContext({
      ...base,
      stage_history: [
        { stage: "P1", reached_at: t0 },
        { stage: "P3", reached_at: t1 },
      ],
      step: { kind: "main", code: "P1", state: "done" },
    });
    assert.equal(withVisit.noTimestamps, false);
    const branch = mod.buildPanelContext({
      ...base,
      step: {
        kind: "branch",
        code: "M1–M5",
        state: "done",
        branch: { variant: "M", sub_codes: ["M1", "M2"] },
      },
    });
    assert.equal(branch.noTimestamps, false);
  });

  it("pluralizes visit count in Russian", () => {
    const mod = require("../../public/ork-claim-stage-ui.js") as { pluralVisitsRu: (n: number) => string };
    assert.equal(mod.pluralVisitsRu(1), "входили 1 раз");
    assert.equal(mod.pluralVisitsRu(2), "входили 2 раза");
    assert.equal(mod.pluralVisitsRu(5), "входили 5 раз");
  });

  it("counts packed timeline rows in stage window", () => {
    const mod = require("../../public/ork-claim-stage-ui.js") as {
      buildHistorySegments: StageUi["buildHistorySegments"];
      packedTimelineKeysInStage: (
        rows: Array<{ type: string; key: string; item?: { at: string }; lead?: { at: string } }>,
        segments: ReturnType<StageUi["buildHistorySegments"]>,
        codes: string[],
      ) => string[];
    };
    const history = [
      { stage: "P4", reached_at: t0 },
      { stage: "P5", reached_at: t2 },
    ];
    const segs = mod.buildHistorySegments(history, null, Date.parse(tNow));
    const rows = [
      { type: "single", key: "a", item: { at: "2026-12-10T09:00:00.000Z" } },
      { type: "route-group", key: "rg:1", lead: { at: "2026-12-10T09:05:00.000Z" } },
      { type: "single", key: "b", item: { at: "2026-12-10T15:00:00.000Z" } },
    ];
    const keys = mod.packedTimelineKeysInStage(rows, segs, ["P4"]);
    assert.equal(keys.length, 2);
    assert.deepEqual(keys, ["a", "rg:1:lead"]);
  });

  it("detects SLA group overspend vs norm", () => {
    const history = [
      { stage: "P1", reached_at: t0 },
      { stage: "P2", reached_at: t1 },
      { stage: "P4", reached_at: t2 },
    ];
    const segs = ui.buildHistorySegments(history, null, Date.parse(tNow));
    const spent = ui.sumDurationForSlaKind(segs, "client_reply");
    const norm = ui.normMsForKind("client_reply", { clientReplyHours: 2, decisionDays: 1 });
    assert.ok(spent > norm);
  });
});