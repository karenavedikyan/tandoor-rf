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
  NEXT_BY_STAGE: Record<string, string>;
  buildNextLine: (input: Record<string, unknown>, pres: Record<string, unknown>) => string;
  buildNowSummary: (
    input: Record<string, unknown>,
    pres: Record<string, unknown>,
    opts?: Record<string, unknown>,
  ) => {
    whoLabel: string;
    who: string;
    tone: string;
    icon: string;
    whatLabel: string;
    what: string;
    notes: string[];
    details: string[];
    next: string;
    actionTitle: string;
  };
  actionCardMode: (parts: {
    hasQuote?: boolean;
    hasFields?: boolean;
    buttons?: unknown[] | number;
  }) => "card" | "inline" | "none";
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
    assert.equal(pres.headline, "Ждём: Иван Иванов");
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

  const fmt = {
    formatDayShort: () => "11.12",
    formatTimeShort: (iso: string) => (iso.includes("18:20") ? "18:20" : "12:00"),
    draftLabelForKind: () => "",
  };

  const baseActive = {
    lifecycleMode: "active",
    claim: { stage: "P4" },
    stageScale: scale,
    ...fmt,
  };

  describe("buildNowSummary and buildNextLine (K1)", () => {
    it("summary а) your_turn_expert — mine", () => {
      const input = {
        ...baseActive,
        openExpertRequest: { expert_user_id: "me", closed_at: null },
        viewerUserId: "me",
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Вас");
      assert.equal(sum.tone, "mine");
      assert.equal(sum.whatLabel, "Что нужно сделать");
      assert.equal(sum.actionTitle, "Ваше действие");
    });

    it("summary а) your_turn_draft — mine", () => {
      const input = {
        ...baseActive,
        pendingDraftAction: { kind: "x" },
        canEditClaimActions: true,
        draftLabelForKind: () => "Черновик",
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.tone, "mine");
      assert.match(sum.what, /Черновик/);
    });

    it("summary а) your_turn_approval — mine", () => {
      const input = { ...baseActive, mineApprovalsCount: 1 };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.tone, "mine");
      assert.equal(sum.what, "Примите решение по согласованию.");
    });

    it("summary а) agent question for addressee — mine", () => {
      const input = {
        ...baseActive,
        agentQuestion: { status: "open", kind: "decision", can_answer: true, is_addressee: true },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.tone, "mine");
      assert.equal(sum.what, "Ответьте на вопрос агента.");
    });

    it("summary б) wait on another person for agent question", () => {
      const input = {
        ...baseActive,
        waitingOn: { kind: "agent_question", label: "Иван Иванов" },
        agentQuestion: {
          status: "open",
          kind: "decision",
          can_answer: true,
          is_addressee: false,
          addressee: { name: "Иван Иванов." },
          created_at: "2026-12-11T15:20:00.000Z",
        },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.tone, "wait");
      assert.equal(sum.who, "Иван Иванов");
      assert.equal(sum.whatLabel, "Чего ждём");
      assert.match(sum.what, /Нужно ответить на вопрос агента/);
      assert.match(sum.what, /Ждём с 12:00/);
      assert.ok(sum.notes.includes("От вас ничего не требуется."));
    });

    it("summary б) client_text on another person", () => {
      const input = {
        ...baseActive,
        agentQuestion: {
          status: "open",
          kind: "client_text",
          can_answer: true,
          is_addressee: false,
          addressee: { name: "Мария" },
        },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.match(sum.what, /выбрать текст для клиента/i);
    });

    it("summary б) answerSelf mode", () => {
      const input = {
        ...baseActive,
        agentQuestion: {
          status: "open",
          kind: "decision",
          can_answer: true,
          is_addressee: false,
          addressee: { name: "Петров" },
        },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres, { answerSelf: true });
      assert.equal(sum.whatLabel, "Что происходит");
      assert.equal(sum.what, "Вы отвечаете сами. У сотрудника вопрос закроется.");
      assert.equal(sum.tone, "wait");
      assert.equal(sum.who, "Петров");
      assert.ok(!sum.notes.some((n) => n.includes("От вас ничего не требуется")));
    });

    it("summary в) wait_agent_question", () => {
      const input = {
        ...baseActive,
        waitingOn: { kind: "agent_question", label: "Иван Иванов, Петров" },
        agentQuestion: {
          status: "open",
          kind: "decision",
          can_answer: false,
          created_at: "2026-12-11T15:20:00.000Z",
        },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(pres.state, "wait_agent_question");
      assert.equal(sum.who, "Иван Иванов");
      assert.ok(sum.notes.includes("От вас ничего не требуется."));
    });

    it("summary г) wait_expert", () => {
      const input = {
        ...baseActive,
        openExpertRequest: {
          expert_user_id: "other",
          expert_name: "Эксперт Сидоров",
          requested_at: "2026-12-11T15:18:20.000Z",
        },
        viewerUserId: "me",
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Эксперт Сидоров");
      assert.match(sum.what, /Ждём с 18:20/);
    });

    it("summary д) wait_approval", () => {
      const input = {
        ...baseActive,
        waitingOn: { kind: "approval", label: "Иванов И., Петров П." },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Иванов И.");
      assert.equal(sum.what, "Ждём согласования.");
    });

    it("summary е) wait_client", () => {
      const input = {
        ...baseActive,
        waitingOn: { kind: "client", label: "клиент", note: "ждём документы", due_at: "2026-12-11T09:00:00.000Z" },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Клиента");
      assert.equal(sum.what, "ждём документы");
      assert.ok(sum.notes.some((n) => n.includes("Запрос отправлен")));
      assert.ok(sum.notes.some((n) => n.includes("От вас ничего не требуется")));
      const waitNote = sum.notes.find((n) => n.includes("Запрос отправлен"));
      assert.ok(waitNote && waitNote.includes("От вас ничего не требуется"));
    });

    it("summary ж) agent working", () => {
      const input = {
        ...baseActive,
        waitingOn: { kind: "agent", label: "ОРК-бот" },
        manualLead: { status_label: "в работе" },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Агента");
      assert.equal(sum.tone, "agent");
      assert.match(sum.what, /ОРК-бот/);
    });

    it("summary ж) idle agent", () => {
      const input = { ...baseActive, waitingOn: {} };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(pres.state, "idle");
      assert.equal(sum.what, "Агент работает над этапом.");
    });

    it("summary з) agent_question_answered with long answer note", () => {
      const longWord = "слово".repeat(50);
      const input = {
        ...baseActive,
        agentQuestion: {
          status: "answered",
          answer_text: `  первый  ${longWord}  хвост `,
        },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.what, "Агент получил ответ и продолжает этап.");
      const answerNote = sum.notes.find((n) => n.startsWith("Ответ:"));
      assert.ok(answerNote);
      assert.ok(answerNote!.length <= "Ответ: ".length + 161);
      assert.ok(answerNote!.endsWith("…"));
    });

    it("summary и) agent_stalled", () => {
      const input = {
        ...baseActive,
        manualLead: { active: false, failure_agent_lead: true },
        claim: { stage: "P4", agent_title: "Бот", status_label: "стоп" },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.whoLabel, "Состояние");
      assert.equal(sum.tone, "bad");
    });

    it("summary к) manual_self", () => {
      const input = {
        ...baseActive,
        manualLead: { active: true, manual_user_id: "me" },
        viewerUserId: "me",
        claim: { stage: "P4", status_label: "На связи с клиентом" },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Вы ведёте вручную");
      assert.equal(sum.what, "На связи с клиентом.");
    });

    it("summary л) manual_other", () => {
      const input = {
        ...baseActive,
        manualLead: { active: true, manual_user_id: "other", executor_label: "Сидоров" },
        viewerUserId: "me",
        claim: { stage: "P4", status_label: "В работе" },
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.whoLabel, "Ведёт вручную");
      assert.equal(sum.who, "Сидоров");
      assert.equal(sum.what, "В работе.");
    });

    it("summary м) closed", () => {
      const input = {
        ...baseActive,
        claim: { stage: "P7", closed_at: "2026-12-10T12:00:00.000Z" },
        closeOutcome: "Возврат",
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.whatLabel, "Итог");
      assert.equal(sum.next, "Работа по рекламации завершена.");
    });

    it("summary н) archived", () => {
      const input = {
        lifecycleMode: "archived",
        lifecycleBanner: { at: "2026-12-11T10:00:00.000Z", by: "Аведикян К." },
        claim: { stage: "P4" },
        stageScale: scale,
        ...fmt,
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Рекламация в архиве");
      assert.equal(sum.next, "Только для просмотра.");
    });

    it("summary о) deleted", () => {
      const input = {
        lifecycleMode: "deleted",
        lifecycleBanner: { at: "2026-12-01T10:00:00.000Z", by: "Админ" },
        claim: { stage: "P4" },
        stageScale: scale,
        canManageDeleted: false,
        ...fmt,
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres);
      assert.equal(sum.who, "Рекламация удалена");
      assert.ok(sum.next.includes("Удалится окончательно") || sum.next === "");
    });

    it("summary unknown state fallback", () => {
      const pres = { state: "alien", icon: "bot", headline: "Заголовок", whatLine: "Текст." };
      const sum = ui.buildNowSummary(baseActive, pres);
      assert.equal(sum.whoLabel, "Состояние");
      assert.equal(sum.who, "Заголовок");
      assert.equal(sum.what, "Текст.");
    });

    it("summary drops duplicate detail lines", () => {
      const input = {
        ...baseActive,
        openExpertRequest: {
          expert_user_id: "other",
          expert_name: "Эксперт",
          requested_at: "2026-12-11T15:18:00.000Z",
        },
        viewerUserId: "me",
        formatTimeShort: () => "18:20",
      };
      const pres = ui.resolveNowPresentation(input);
      const sum = ui.buildNowSummary(input, pres, {
        detailLines: ["Ждём с 18:20.", "Ждём с 18:20.", "Другая строка", ""],
      });
      assert.match(sum.what, /Ждём с 18:20/);
      assert.ok(!sum.details.includes("Ждём с 18:20."));
      assert.deepEqual(sum.details, ["Другая строка"]);
    });

    it("buildNextLine closed archived deleted", () => {
      assert.equal(
        ui.buildNextLine(baseActive, { state: "closed" }),
        "Работа по рекламации завершена.",
      );
      assert.equal(ui.buildNextLine(baseActive, { state: "archived" }), "Только для просмотра.");
      assert.equal(
        ui.buildNextLine(baseActive, { state: "deleted", noteLine: "Удалится окончательно 01.01." }),
        "Удалится окончательно 01.01.",
      );
    });

    it("buildNextLine open agent question with stage P4 table", () => {
      const pres = { state: "your_turn_agent_question" };
      const input = {
        ...baseActive,
        claim: { stage: "P4" },
        agentQuestion: { status: "open", kind: "decision" },
      };
      const next = ui.buildNextLine(input, pres);
      assert.match(next, /Агент получит ответ/);
      assert.match(next, /исполнение: ответ клиенту/);
    });

    it("buildNextLine open agent question without table stage", () => {
      const input = {
        ...baseActive,
        claim: { stage: "X9" },
        agentQuestion: { status: "open", kind: "decision" },
      };
      assert.equal(
        ui.buildNextLine(input, { state: "wait_agent_question" }),
        "Агент получит ответ и продолжит этап.",
      );
    });

    it("buildNextLine client_text open question", () => {
      const input = {
        ...baseActive,
        agentQuestion: { status: "open", kind: "client_text" },
      };
      assert.equal(
        ui.buildNextLine(input, { state: "your_turn_client_text" }),
        "Клиент увидит текст в ЛК, агент запишет его в задачу Б24 и продолжит этап.",
      );
    });

    it("buildNextLine stage keys M3 and F2 map to M and F", () => {
      const idlePres = { state: "idle" };
      const mInput = { ...baseActive, claim: { stage: "M3" } };
      const fInput = { ...baseActive, claim: { stage: "F2" } };
      assert.match(ui.buildNextLine(mInput, idlePres), /ветки механики/i);
      assert.match(ui.buildNextLine(fInput, idlePres), /ответа фабрики/i);
    });

    it("buildNextLine unknown stage yields empty next", () => {
      const input = { ...baseActive, claim: { stage: "Z1" } };
      assert.equal(ui.buildNextLine(input, { state: "idle" }), "");
    });

    it("buildNextLine default stage line capitalized", () => {
      const input = { ...baseActive, claim: { stage: "P1" } };
      const next = ui.buildNextLine(input, { state: "idle" });
      assert.match(next, /^Классификация/);
      assert.ok(next.endsWith("."));
    });

    it("NEXT_BY_STAGE has expected P1 text", () => {
      assert.match(ui.NEXT_BY_STAGE.P1, /Координатор определит направление и тип/);
    });

    it("actionCardMode all branches", () => {
      assert.equal(ui.actionCardMode({ hasFields: true, buttons: 0 }), "card");
      assert.equal(ui.actionCardMode({ hasFields: false, buttons: [1, 2] }), "card");
      assert.equal(ui.actionCardMode({ hasQuote: true, buttons: [1] }), "card");
      assert.equal(ui.actionCardMode({ hasQuote: false, buttons: [1] }), "inline");
      assert.equal(ui.actionCardMode({ buttons: [] }), "none");
    });
  });
});