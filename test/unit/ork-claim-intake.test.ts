import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeClaimIntake,
  intakeMissingFieldLabels,
  intakeSectionSubtitle,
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

describe("computeClaimIntake", () => {
  it("marks all fields missing on empty claim", () => {
    const r = computeClaimIntake(emptySource());
    assert.equal(r.missing.length, 10);
    assert.equal(r.filled, 0);
  });

  it("treats no_data as filled for stage guard", () => {
    const r = computeClaimIntake(
      emptySource({
        intake_no_data: {
          client: { reason: "нет доступа", by_user_id: "u", by_name: "Иван", at: "2026-01-01" },
        },
      }),
    );
    assert.equal(r.missing.find((m) => m.key === "client"), undefined);
    const client = r.items.find((i) => i.key === "client");
    assert.equal(client?.state, "no_data");
  });

  it("filled clears missing and nodata marker", () => {
    const r = computeClaimIntake(
      emptySource({
        client_name: "Клиент",
        intake_no_data: {
          client: { reason: "устарело", by_user_id: "u", by_name: "X", at: "2026-01-01" },
        },
      }),
    );
    const client = r.items.find((i) => i.key === "client");
    assert.equal(client?.state, "filled");
    assert.equal(r.missing.find((m) => m.key === "client"), undefined);
  });

  it("agent flag keeps filled field as missing", () => {
    const r = computeClaimIntake(
      emptySource({
        client_name: "ООО Ромашка",
        intake_flags: { photo: { note: "нет фото этикетки" } },
        attachment_kinds: new Set(["image"]),
      }),
    );
    assert.ok(r.missing.some((m) => m.key === "photo"));
  });

  it("no_data stays filled for stage guard when agent flags field again", () => {
    const r = computeClaimIntake(
      emptySource({
        intake_no_data: {
          client: { reason: "нет доступа", by_user_id: "u", by_name: "Иван", at: "2026-01-01" },
        },
        intake_flags: { client: { note: "уточните юрлицо" } },
      }),
    );
    const client = r.items.find((i) => i.key === "client");
    assert.equal(client?.state, "no_data");
    assert.equal(r.missing.find((m) => m.key === "client"), undefined);
  });

  it("physical fill wins over no_data marker in state", () => {
    const r = computeClaimIntake(
      emptySource({
        client_name: "Новый клиент",
        intake_no_data: {
          client: { reason: "устарело", by_user_id: "u", by_name: "X", at: "2026-01-01" },
        },
      }),
    );
    assert.equal(r.items.find((i) => i.key === "client")?.state, "filled");
  });

  it("attachment clears no_data display state for photo", () => {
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
  it("computeListStatus prefers waiting client after approvals", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: false,
        waitingClient: true,
        agentStatusLabel: "Агент",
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

  it("computeListStatus priority: client before agent label", () => {
    assert.equal(
      computeListStatus({
        closed: false,
        waitingMe: false,
        waitingOthers: false,
        waitingClient: true,
        agentStatusLabel: "Координатор думает",
      }),
      "Ждём: клиент",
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