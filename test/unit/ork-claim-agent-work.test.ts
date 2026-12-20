import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildClaimAgentWork, type AgentBlockStored, type BuildClaimAgentWorkInput } from "../../src/ork/claim-agent-work";

const CATALOG = [
  { code: "coordinator", title: "Координатор", responsibility: "Приём и закрытие" },
  { code: "expert", title: "Эксперт", responsibility: "Экспертиза" },
];

function base(over: Partial<BuildClaimAgentWorkInput> = {}): BuildClaimAgentWorkInput {
  return {
    agentBlocks: [
      { agent: "coordinator", title: "Координатор", text: "Итог", updated_at: "2026-12-10T12:00:00+03:00", status: "done" },
    ],
    catalog: CATALOG,
    currentAgentCode: "coordinator",
    stage: "P4",
    category: "VH",
    lifecycleMode: "active",
    closedAt: null,
    manualBy: null,
    failureAgentLead: false,
    openExpertRequest: null,
    pendingApprovals: [],
    pendingDraftAction: null,
    canEditClaimActions: true,
    viewerUserId: "u1",
    viewerName: "Тест",
    openQuestion: null,
    ...over,
  };
}

describe("buildClaimAgentWork", () => {
  it("a) archived sets stopped for all", () => {
    const r = buildClaimAgentWork(base({ lifecycleMode: "archived" }));
    assert.equal(r.rows[0]!.status, "stopped");
    assert.equal(r.summary.stopped, 1);
  });

  it("a) deleted sets stopped", () => {
    const r = buildClaimAgentWork(base({ lifecycleMode: "deleted" }));
    assert.equal(r.rows[0]!.status, "stopped");
  });

  it("b) closed sets done for all", () => {
    const r = buildClaimAgentWork(base({ closedAt: "2026-12-11T10:00:00+03:00" }));
    assert.equal(r.rows.every((x) => x.status === "done"), true);
  });

  it("c) manual lead: current stopped, others done", () => {
    const blocks: AgentBlockStored[] = [
      { agent: "coordinator", text: "a", updated_at: "2026-12-10T12:00:00+03:00" },
      { agent: "expert", text: "b", updated_at: "2026-12-10T11:00:00+03:00", status: "working" },
    ];
    const r = buildClaimAgentWork(base({ agentBlocks: blocks, currentAgentCode: "coordinator", manualBy: "human-1" }));
    const coord = r.rows.find((x) => x.agent_code === "coordinator")!;
    const exp = r.rows.find((x) => x.agent_code === "expert")!;
    assert.equal(coord.status, "stopped");
    assert.equal(exp.status, "done");
  });

  it("d) current agent waiting on expert", () => {
    const r = buildClaimAgentWork(
      base({
        openExpertRequest: { expert_user_id: "ex-1", expert_name: "Иванов" },
        pendingApprovals: [],
      }),
    );
    assert.equal(r.rows[0]!.status, "waiting");
    assert.equal(r.rows[0]!.needs[0]!.what, "ответить на запрос ОРК");
    assert.equal(r.rows[0]!.needs[0]!.role, "эксперт");
  });

  it("d) current agent stalled when agent link unhealthy", () => {
    const r = buildClaimAgentWork(base({ failureAgentLead: true }));
    assert.equal(r.rows[0]!.status, "stalled");
  });

  it("d) other agent working vs stalled on link failure", () => {
    const blocks: AgentBlockStored[] = [
      { agent: "coordinator", text: "x", updated_at: "2026-12-10T12:00:00+03:00", status: "working" },
      { agent: "expert", text: "y", updated_at: "2026-12-10T11:00:00+03:00", status: "working" },
    ];
    const r = buildClaimAgentWork(base({ agentBlocks: blocks, currentAgentCode: "coordinator", failureAgentLead: true }));
    const other = r.rows.find((x) => x.agent_code === "expert")!;
    assert.equal(other.status, "stalled");
  });

  it("current agent not specified uses stage default", () => {
    const r = buildClaimAgentWork(base({ currentAgentCode: null, stage: "P4", category: "VH" }));
    assert.equal(r.rows[0]!.agent_code, "coordinator");
    assert.equal(r.rows[0]!.status, "working");
  });

  it("current agent absent from blocks — rule g not applied", () => {
    const blocks: AgentBlockStored[] = [
      { agent: "expert", text: "only", updated_at: "2026-12-10T12:00:00+03:00", status: "working" },
    ];
    const r = buildClaimAgentWork(base({ agentBlocks: blocks, currentAgentCode: "coordinator", stage: "P4" }));
    assert.equal(r.rows[0]!.agent_code, "expert");
    assert.equal(r.rows[0]!.status, "working");
  });

  it("needs: two approvers, one decided", () => {
    const r = buildClaimAgentWork(
      base({
        pendingApprovals: [
          {
            status: "pending",
            stage_name: "④ Решение",
            approvers: [
              { name: "А", role: "ork_head", decision: "ok" },
              { name: "Б", role: "sales_head", decision: null },
            ],
          },
        ],
      }),
    );
    assert.equal(r.rows[0]!.needs.length, 1);
    assert.match(r.rows[0]!.needs[0]!.what, /согласовать:/);
  });

  it("needs: draft mine only when can edit", () => {
    const withDraft = buildClaimAgentWork(
      base({
        pendingDraftAction: { kind: "client_reply" },
        canEditClaimActions: true,
      }),
    );
    assert.ok(withDraft.rows[0]!.needs.some((n) => n.mine && n.what.includes("черновик")));
    const noEdit = buildClaimAgentWork(
      base({
        pendingDraftAction: { kind: "client_reply" },
        canEditClaimActions: false,
      }),
    );
    assert.equal(noEdit.rows[0]!.needs.some((n) => n.what.includes("черновик")), false);
  });

  it("needs order: expert before approval", () => {
    const r = buildClaimAgentWork(
      base({
        openExpertRequest: { expert_user_id: "e1", expert_name: "Эксперт" },
        pendingApprovals: [
          {
            status: "pending",
            stage_title: "Решение",
            approvers: [{ name: "В", role: "ork_head", decision: null }],
          },
        ],
      }),
    );
    assert.equal(r.rows[0]!.needs[0]!.role, "эксперт");
    assert.match(r.rows[0]!.needs[1]!.what, /согласовать/);
  });

  it("task from block, catalog, or absent", () => {
    const t1 = buildClaimAgentWork(
      base({ agentBlocks: [{ agent: "coordinator", text: "x", task: "Своё поручение", updated_at: null }] }),
    );
    assert.equal(t1.rows[0]!.task, "Своё поручение");
    const t2 = buildClaimAgentWork(
      base({ agentBlocks: [{ agent: "coordinator", text: "x", updated_at: null }] }),
    );
    assert.equal(t2.rows[0]!.task, "Приём и закрытие");
    const t3 = buildClaimAgentWork(
      base({ agentBlocks: [{ agent: "factory_agent", text: "x", updated_at: null }], catalog: [] }),
    );
    assert.equal(t3.rows[0]!.task, null);
  });

  it("legacy block: result label and done for non-current", () => {
    const blocks: AgentBlockStored[] = [
      { agent: "coordinator", text: "текст", updated_at: "2026-12-10T12:00:00+03:00" },
      { agent: "expert", text: "старый", updated_at: "2026-12-10T11:00:00+03:00" },
    ];
    const r = buildClaimAgentWork(base({ agentBlocks: blocks, currentAgentCode: "coordinator" }));
    const legacy = r.rows.find((x) => x.agent_code === "expert")!;
    assert.equal(legacy.text_label, "result");
    assert.equal(legacy.status, "done");
  });

  it("openQuestion: question label and need", () => {
    const r = buildClaimAgentWork(
      base({
        openQuestion: {
          text: "Уточните срок",
          to_name: "Менеджер",
          to_role: "менеджер",
          addressee_user_id: "addr-1",
          agent_code: "coordinator",
          created_at: "2026-12-10T13:00:00+03:00",
        },
      }),
    );
    assert.equal(r.rows[0]!.status, "waiting");
    assert.equal(r.rows[0]!.text_label, "question");
    assert.ok(r.rows[0]!.needs.some((n) => n.what === "ответить на вопрос агента"));
  });

  it("summary and sort: current first, then by time", () => {
    const blocks: AgentBlockStored[] = [
      { agent: "expert", text: "1", updated_at: "2026-12-10T13:00:00+03:00", status: "done" },
      { agent: "coordinator", text: "2", updated_at: "2026-12-10T12:00:00+03:00", status: "working" },
    ];
    const r = buildClaimAgentWork(base({ agentBlocks: blocks, currentAgentCode: "coordinator" }));
    assert.equal(r.rows[0]!.agent_code, "coordinator");
    assert.equal(r.summary.total, 2);
    assert.equal(r.summary.working, 1);
    assert.equal(r.summary.done, 1);
  });

  it("openQuestion without agent block adds synthetic waiting row", () => {
    const r = buildClaimAgentWork(
      base({
        agentBlocks: [],
        currentAgentCode: "coordinator",
        openQuestion: {
          text: "Нужен срок",
          to_name: "Адресат",
          to_role: "исполнитель",
          addressee_user_id: "addr-2",
          agent_code: "coordinator",
          created_at: "2026-12-11T10:00:00+03:00",
        },
      }),
    );
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0]!.agent_code, "coordinator");
    assert.equal(r.rows[0]!.status, "waiting");
    assert.equal(r.rows[0]!.text_label, "question");
    assert.equal(r.rows[0]!.task, null);
    assert.equal(r.rows[0]!.at, "2026-12-11T10:00:00+03:00");
    assert.equal(r.summary.waiting, 1);
    assert.equal(r.summary.total, 1);
  });

  it("skips blocks without text and task", () => {
    const r = buildClaimAgentWork(
      base({
        agentBlocks: [
          { agent: "coordinator", text: "", task: "", updated_at: null },
          { agent: "expert", text: "", task: "only task", updated_at: null },
        ],
        currentAgentCode: "expert",
      }),
    );
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0]!.agent_code, "expert");
  });
});