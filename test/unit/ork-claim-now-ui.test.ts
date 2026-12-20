import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);

type NowUi = {
  buildStageLine: (scale: unknown[], stageCode: string | null) => string | null;
  resolveNowPresentation: (input: Record<string, unknown>) => {
    state: string;
    accent: boolean;
    headline: string;
    whatLine: string | null;
    stageLine: string | null;
  };
  textNeedsClamp: (text: string, threshold?: number) => boolean;
  hasPendingDraftForViewer: (input: Record<string, unknown>) => boolean;
  expertTurnForViewer: (input: Record<string, unknown>) => boolean;
};

const ui = require("../../public/ork-claim-now-ui.js") as NowUi;

const scale = [
  { code: "P1", kind: "main", state: "done" },
  { code: "P2", kind: "main", state: "done" },
  { code: "P3", kind: "main", state: "done" },
  { code: "P4", kind: "main", state: "current" },
  { code: "BRANCH", kind: "branch", state: "pending", branch: { variant: "M", sub_codes: ["M1", "M2", "M3"], current_sub: "M3" } },
  { code: "P5", kind: "main", state: "pending" },
];

describe("ork claim now ui", () => {
  it("builds main stage line", () => {
    const line = ui.buildStageLine(scale, "P4");
    assert.equal(line, "Этап 4 из 7 · Решение");
  });

  it("builds branch stage line", () => {
    const line = ui.buildStageLine(scale, "M3");
    assert.equal(line, "Механика · шаг 3 из 5 · Чья вина");
  });

  it("detects viewer draft turn", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P4" },
      stageScale: scale,
      pendingDraftAction: { kind: "client_reply" },
      canEditClaimActions: true,
      viewerUserId: "u1",
      mineApprovalsCount: 0,
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "Ответ клиенту",
    });
    assert.equal(pres.state, "your_turn_draft");
    assert.equal(pres.accent, true);
    assert.match(pres.whatLine || "", /Ответ клиенту/);
  });

  it("clamps long quote text", () => {
    assert.equal(ui.textNeedsClamp("x".repeat(111)), true);
    assert.equal(ui.textNeedsClamp("коротко"), false);
  });

  it("hides stage line for archived claims", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "archived",
      lifecycleBanner: { at: "2026-12-11T10:00:00.000Z", by: "Иван" },
      claim: { stage: "P4" },
      stageScale: scale,
      canArchive: true,
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.stageLine, null);
    assert.equal(pres.headline, "Рекламация в архиве");
  });

  it("expertTurnForViewer", () => {
    assert.equal(
      ui.expertTurnForViewer({
        openExpertRequest: { expert_user_id: "e1" },
        viewerUserId: "e1",
      }),
      true,
    );
    assert.equal(
      ui.hasPendingDraftForViewer({
        pendingDraftAction: { kind: "client_reply", linked_approval_id: "a1" },
        canEditClaimActions: true,
      }),
      false,
    );
  });
});