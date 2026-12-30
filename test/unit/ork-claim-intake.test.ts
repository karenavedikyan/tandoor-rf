import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeClaimIntake,
  intakeMissingFieldLabels,
  intakeSectionSubtitle,
  type IntakeFieldState,
} from "../../src/ork/claim-intake";
import { computeListStatus, intakeMissingListLabel } from "../../src/ork/claims-list";
import { buildClaimWaitingOn } from "../../src/ork/claim-stage-scale";

function emptySource(over: Record<string, unknown> = {}) {
  return {
    client_name: "",
    client_phone: "",
    manager_name: "",
    category: null,
    fields: {},
    intake_no_data: {},
    intake_flags: {},
    attachment_kinds: new Set<string>(),
    has_media_links: false,
    closed: false,
    ...over,
  };
}

const ND = {
  client: { reason: "причина", by_user_id: "u", by_name: "Иван", at: "2026-01-01" },
};

describe("computeClaimIntake", () => {
  it("marks all fields missing on empty claim", () => {
    const r = computeClaimIntake(emptySource());
    assert.equal(r.missing.length, 10);
    assert.equal(r.filled, 0);
  });

  const stateMatrix: Array<{
    name: string;
    filled: boolean;
    nd: boolean;
    flag: boolean;
    closed: boolean;
    want: IntakeFieldState;
  }> = [
    { name: "пусто", filled: false, nd: false, flag: false, closed: false, want: "missing" },
    { name: "пусто закрыта", filled: false, nd: false, flag: false, closed: true, want: "filled" },
    { name: "пусто пометка агента", filled: false, nd: false, flag: true, closed: false, want: "missing" },
    { name: "пусто пометка закрыта", filled: false, nd: false, flag: true, closed: true, want: "filled" },
    { name: "пусто no_data", filled: false, nd: true, flag: false, closed: false, want: "no_data" },
    { name: "пусто no_data закрыта", filled: false, nd: true, flag: false, closed: true, want: "no_data" },
    { name: "пусто no_data и агент", filled: false, nd: true, flag: true, closed: false, want: "no_data" },
    { name: "пусто no_data и агент закрыта", filled: false, nd: true, flag: true, closed: true, want: "no_data" },
    { name: "значение", filled: true, nd: false, flag: false, closed: false, want: "filled" },
    { name: "значение закрыта", filled: true, nd: false, flag: false, closed: true, want: "filled" },
    { name: "значение и агент", filled: true, nd: false, flag: true, closed: false, want: "missing" },
    { name: "значение и агент закрыта", filled: true, nd: false, flag: true, closed: true, want: "filled" },
    { name: "значение и no_data", filled: true, nd: true, flag: false, closed: false, want: "filled" },
    { name: "значение и no_data закрыта", filled: true, nd: true, flag: false, closed: true, want: "filled" },
    { name: "значение no_data и агент", filled: true, nd: true, flag: true, closed: false, want: "no_data" },
    { name: "значение no_data и агент закрыта", filled: true, nd: true, flag: true, closed: true, want: "no_data" },
  ];

  for (const row of stateMatrix) {
    it(`state matrix: ${row.name} → ${row.want}`, () => {
      const r = computeClaimIntake(
        emptySource({
          client_name: row.filled ? "Клиент" : "",
          closed: row.closed,
          intake_no_data: row.nd ? ND : {},
          intake_flags: row.flag ? { client: { note: "уточнить" } } : {},
        }),
      );
      const client = r.items.find((i) => i.key === "client");
      assert.equal(client?.state, row.want);
      if (row.want === "missing" && !row.closed) {
        assert.ok(r.missing.some((m) => m.key === "client"));
      } else if (!row.closed) {
        assert.equal(r.missing.find((m) => m.key === "client"), undefined);
      }
    });
  }

  it("photo: value + no_data + agent flag → no_data with reason", () => {
    const r = computeClaimIntake(
      emptySource({
        intake_no_data: {
          photo: { reason: "нет этикетки", by_user_id: "u", by_name: "X", at: "2026-01-01" },
        },
        intake_flags: { photo: { note: "нет фото этикетки" } },
        attachment_kinds: new Set(["image"]),
      }),
    );
    const photo = r.items.find((i) => i.key === "photo");
    assert.equal(photo?.state, "no_data");
    assert.equal(photo?.no_data?.reason, "нет этикетки");
    assert.equal(r.missing.find((m) => m.key === "photo"), undefined);
  });

  it("photo: files without agent flag clears no_data marker to filled", () => {
    const r = computeClaimIntake(
      emptySource({
        intake_no_data: {
          photo: { reason: "нет фото", by_user_id: "u", by_name: "X", at: "2026-01-01" },
        },
        attachment_kinds: new Set(["image"]),
      }),
    );
    assert.equal(r.items.find((i) => i.key === "photo")?.state, "filled");
  });
});

describe("list and waiting presentation", () => {
  it("computeListStatus prefers agent label over stale waiting_client", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: false,
        waitingClient: true,
        agentStatusLabel: "Ждём фабрику до 30.12",
      }),
      "Ждём фабрику до 30.12",
    );
  });

  it("computeListStatus shows waiting client when no agent label", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: false,
        waitingClient: true,
        agentStatusLabel: "",
      }),
      "Ждём: клиент",
    );
  });

  it("intake missing list label pluralization", () => {
    assert.equal(intakeMissingListLabel(1), "не хватает 1 поля");
    assert.equal(intakeMissingListLabel(3), "не хватает 3 полей");
  });

  it("buildClaimWaitingOn client kind", () => {
    const w = buildClaimWaitingOn({
      closedAt: null,
      agentTitle: "Координатор",
      slaDueAt: null,
      waitingClient: { since_at: "2026-01-01T10:00:00.000Z", note: "ждём фото" },
      approvals: [],
    });
    assert.equal(w.kind, "client");
    assert.equal(w.label, "клиент");
  });

  it("intake section subtitle full when complete", () => {
    const intake = computeClaimIntake(
      emptySource({
        client_name: "A",
        client_phone: "+7",
        manager_name: "B",
        category: "VH",
        fields: {
          product: "x",
          qty: "1",
          realization_no: "r",
          defect_reason: "d",
          client_requirement: "c",
          client_contact: "p",
        },
        attachment_kinds: new Set(["image"]),
      }),
    );
    assert.equal(intake.missing.length, 0);
    assert.equal(intakeSectionSubtitle(intake), "заполнено 10 из 10");
  });

  it("computeListStatus priority: approval before client", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: true,
        waitingClient: true,
        agentStatusLabel: "Агент",
      }),
      "Ждёт согласования",
    );
  });

  it("computeListStatus priority: agent label before waiting client", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: false,
        waitingClient: true,
        agentStatusLabel: "Координатор думает",
      }),
      "Координатор думает",
    );
  });

  it("buildClaimWaitingOn priority: question before approval", () => {
    const w = buildClaimWaitingOn({
      closedAt: null,
      agentTitle: "Координатор",
      slaDueAt: null,
      agentQuestion: { addressee_name: "Иванов", escalate_at: null },
      waitingClient: { since_at: "2026-01-01T10:00:00.000Z", note: "ждём" },
      approvals: [{ status: "pending", due_at: null, approvers: [{ name: "Петров", decision: null }] }],
    });
    assert.equal(w.kind, "agent_question");
  });

  it("buildClaimWaitingOn priority: approval before client", () => {
    const w = buildClaimWaitingOn({
      closedAt: null,
      agentTitle: "Координатор",
      slaDueAt: null,
      waitingClient: { since_at: "2026-01-01T10:00:00.000Z", note: "ждём" },
      approvals: [{ status: "pending", due_at: null, approvers: [{ name: "Петров", decision: null }] }],
    });
    assert.equal(w.kind, "approval");
  });
});