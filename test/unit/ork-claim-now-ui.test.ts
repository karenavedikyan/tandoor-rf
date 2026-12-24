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
  shouldOmitStageLine: (input: Record<string, unknown>) => boolean;
  approvalWaitingAlsoNames: (label: string, skipFirst: boolean) => string[];
  buildAlsoWaitingLabels: (input: Record<string, unknown>) => string[];
  closedWhatLine: (closedDay: string, outcome: string) => string | null;
  shouldShowClaimDueHead: (lifecycleMode: string, closedAt: string | null | undefined) => boolean;
  formatClaimPageTitle: (claimNo: string, clientName: string | null | undefined) => string;
  buildClaimDueHeadLabels: (input: Record<string, unknown>) => {
    variant: string;
    full?: string;
    short?: string;
    tone?: string;
  };
};

const ui = require("../../public/ork-claim-now-ui.js") as NowUi;

const scale = [
  { code: "P1", kind: "main", state: "done" },
  { code: "P2", kind: "main", state: "done" },
  { code: "P3", kind: "main", state: "done" },
  { code: "P4", kind: "main", state: "done" },
  { code: "P5", kind: "main", state: "done" },
  { code: "P6", kind: "main", state: "done" },
  { code: "P7", kind: "main", state: "current" },
];

describe("ork claim now ui", () => {
  it("builds main stage line", () => {
    const line = ui.buildStageLine(scale, "P4");
    assert.equal(line, "Этап 4 из 7 · Решение");
  });

  it("omits stage line for closed claim via claim.closed_at", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { closed_at: "2026-12-10T12:00:00.000Z", stage: "P7" },
      stageScale: scale,
      formatDayShort: () => "10.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
      closeOutcome: "Возврат",
    });
    assert.equal(pres.stageLine, null);
    assert.equal(pres.state, "closed");
    assert.match(pres.whatLine || "", /10\.12/);
    assert.match(pres.whatLine || "", /Возврат/);
  });

  it("prioritises open agent question for addressee", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P4" },
      stageScale: scale,
      agentQuestion: { status: "open", kind: "decision", can_answer: true },
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.state, "your_turn_agent_question");
    assert.equal(pres.accent, true);
  });

  it("shows wait state for agent question addressed to another person", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P4" },
      stageScale: scale,
      waitingOn: { kind: "agent_question", label: "Иван Иванов" },
      agentQuestion: { status: "open", kind: "decision", can_answer: false, addressee: { name: "Иван Иванов" } },
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.state, "wait_agent_question");
  });

  it("names the addressee when admin views another person's question", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P1" },
      stageScale: scale,
      waitingOn: { kind: "agent_question", label: "Иван Иванов" },
      agentQuestion: {
        status: "open",
        kind: "decision",
        can_answer: true,
        is_addressee: false,
        addressee: { name: "Иван Иванов" },
      },
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.state, "your_turn_agent_question");
    assert.equal(pres.headline, "Ждём ответа: Иван Иванов");
    assert.ok(!pres.accent);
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

  it("lists other approvers in also-waiting", () => {
    const also = ui.approvalWaitingAlsoNames("Иванов И., Петров П.", true);
    assert.deepEqual(also, ["Петров П. · согласование"]);
    const built = ui.buildAlsoWaitingLabels({
      lifecycleMode: "active",
      claim: { stage: "P4" },
      stageScale: scale,
      waitingOn: { kind: "approval", label: "Иванов И., Петров П." },
      formatDayShort: () => "",
      formatTimeShort: () => "",
      draftLabelForKind: () => "",
    });
    assert.deepEqual(built, ["Петров П. · согласование"]);
  });

  it("manual lead headline for other viewer", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P4" },
      stageScale: scale,
      manualLead: { active: true, manual_user_id: "other", executor_label: "Сидоров" },
      viewerUserId: "me",
      formatDayShort: () => "",
      formatTimeShort: () => "",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.headline, "Ведёт вручную: Сидоров");
    assert.equal(pres.whatLine, null);
  });

  it("archived line without double dot after name", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "archived",
      lifecycleBanner: { at: "2026-12-11T10:00:00.000Z", by: "Аведикян К." },
      claim: { stage: "P4" },
      stageScale: scale,
      formatDayShort: () => "11.12",
      formatTimeShort: () => "",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.whatLine, "В архиве с 11.12, Аведикян К.");
  });

  it("clamps long quote text", () => {
    assert.equal(ui.textNeedsClamp("x".repeat(111)), true);
    assert.equal(ui.textNeedsClamp("коротко"), false);
  });

  it("hides due head for closed claim", () => {
    assert.equal(ui.shouldShowClaimDueHead("active", "2026-12-10T12:00:00.000Z"), false);
    assert.equal(ui.shouldShowClaimDueHead("archived", null), true);
    assert.equal(ui.shouldShowClaimDueHead("deleted", null), true);
    assert.equal(ui.shouldShowClaimDueHead("active", null), true);
  });

  it("builds compact due head labels for narrow action row", () => {
    const now = new Date("2026-12-18T10:00:00+03:00").getTime();
    const twoDays = ui.buildClaimDueHeadLabels({
      due: "2026-12-19T22:00:00+03:00",
      slaState: "warn",
      lifecycleMode: "active",
      closed: false,
      nowMs: now,
    });
    assert.equal(twoDays.full, "Осталось 2 дн");
    assert.equal(twoDays.short, "2 дн");
    assert.equal(twoDays.tone, "warn");

    const today = ui.buildClaimDueHeadLabels({
      due: "2026-12-18T20:00:00+03:00",
      lifecycleMode: "active",
      closed: false,
      nowMs: now,
    });
    assert.equal(today.short, "Сегодня");
    assert.match(today.full || "", /18\.12/);

    const overdue = ui.buildClaimDueHeadLabels({
      due: "2026-12-15T12:00:00+03:00",
      slaState: "overdue",
      lifecycleMode: "active",
      closed: false,
      nowMs: now,
    });
    assert.equal(overdue.full, "Просрочено на 3 дн");
    assert.equal(overdue.short, "−3 дн");
    assert.equal((overdue as { badge?: string }).badge, "Просрочено");
  });

  it("formats claim title without dangling separator", () => {
    assert.equal(ui.formatClaimPageTitle("1058097", "ООО Ромашка"), "№1058097 · ООО Ромашка");
    assert.equal(ui.formatClaimPageTitle("1058097", ""), "№1058097");
    assert.equal(ui.formatClaimPageTitle("1058097", "   "), "№1058097");
  });

  it("waiting client headline on P1", () => {
    const pres = ui.resolveNowPresentation({
      lifecycleMode: "active",
      claim: { stage: "P1" },
      stageScale: [
        { code: "P1", kind: "main", state: "current", title: "Приём" },
        { code: "P2", kind: "main", state: "upcoming", title: "Классификация" },
      ],
      waitingOn: { kind: "client", label: "клиент", note: "ждём документы" },
      formatDayShort: () => "11.12",
      formatTimeShort: () => "12:00",
      draftLabelForKind: () => "",
    });
    assert.equal(pres.headline, "Ждём: клиент");
    assert.equal(pres.state, "wait_client");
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