import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  enrichClaimDrafts,
  enrichedStatusFromDecidedApproval,
  type ClaimDraftApprovalLink,
} from "../../src/ork/claim-draft-state";

const CLIENT = "Здравствуйте! Заменим сердцевину.";
const MANAGER = "Отгрузить сердцевину";

function apr(over: Partial<ClaimDraftApprovalLink> & Pick<ClaimDraftApprovalLink, "id" | "status">): ClaimDraftApprovalLink {
  return {
    draft_kind: "client_reply",
    draft_text: CLIENT,
    decision: null,
    approvers: [],
    ...over,
  };
}

describe("enrichClaimDrafts", () => {
  const drafts = [
    { kind: "client_reply", text: CLIENT },
    { kind: "manager_task", text: MANAGER },
  ];

  it("maps decided approval ok to agreed", () => {
    const approvals = [apr({ id: "a1", status: "decided", decision: "ok", approvers: [{ decision: "ok" }] })];
    const out = enrichClaimDrafts(drafts, {}, approvals);
    const client = out.find((d) => d.kind === "client_reply");
    assert.equal(client?.status, "agreed");
    assert.equal(client?.final_text, CLIENT);
    assert.equal(client?.linked_approval_id, null);
  });

  it("maps decided approval no to rejected", () => {
    const approvals = [apr({ id: "a1", status: "decided", decision: "no", approvers: [{ decision: "no" }] })];
    const out = enrichClaimDrafts([drafts[0]!], {}, approvals);
    assert.equal(out[0]!.status, "rejected");
  });

  it("maps decided approval edit and ok+edited body to edited", () => {
    const edited = "Здравствуйте! Заменим сердцевину за 3 дня.";
    const byEdit = enrichClaimDrafts(
      [drafts[0]!],
      {},
      [apr({ id: "e1", status: "decided", decision: "edit", approvers: [{ decision: "edit", edited_draft_text: edited }] })],
    );
    assert.equal(byEdit[0]!.status, "edited");
    assert.equal(byEdit[0]!.final_text, edited);

    const byOkEdit = enrichClaimDrafts(
      [drafts[0]!],
      {},
      [apr({ id: "e2", status: "decided", decision: "ok", approvers: [{ decision: "ok", edited_draft_text: edited }] })],
    );
    assert.equal(byOkEdit[0]!.status, "edited");
    assert.equal(byOkEdit[0]!.final_text, edited);
  });

  it("returns draft after agent changes text post-decision", () => {
    const approvals = [apr({ id: "a1", status: "decided", decision: "ok", approvers: [{ decision: "ok" }] })];
    const out = enrichClaimDrafts([{ kind: "client_reply", text: "Новый текст от агента" }], {}, approvals);
    assert.equal(out[0]!.status, "draft");
  });

  it("keeps pending and awaiting_second for matching open approval", () => {
    const pending = enrichClaimDrafts(
      [drafts[0]!],
      {},
      [apr({ id: "p1", status: "pending", approvers: [{ decision: null }, { decision: null }] })],
    );
    assert.equal(pending[0]!.status, "pending");
    assert.equal(pending[0]!.linked_approval_id, "p1");

    const awaiting = enrichClaimDrafts(
      [drafts[0]!],
      {},
      [
        apr({
          id: "p2",
          status: "pending",
          approvers: [{ decision: "ok" }, { decision: null }],
        }),
      ],
    );
    assert.equal(awaiting[0]!.status, "awaiting_second");
  });

  it("prefers pending over older decided for same text", () => {
    const approvals = [
      apr({ id: "p1", status: "pending", draft_kind: "client_reply" }),
      apr({ id: "d1", status: "decided", decision: "ok", approvers: [{ decision: "ok" }] }),
    ];
    const out = enrichClaimDrafts([drafts[0]!], {}, approvals);
    assert.equal(out[0]!.status, "pending");
    assert.equal(out[0]!.linked_approval_id, "p1");
  });

  it("still uses draft_decisions for unlinked agrees", () => {
    const out = enrichClaimDrafts(
      [drafts[0]!],
      { client_reply: { status: "agreed", final_text: CLIENT } },
      [],
    );
    assert.equal(out[0]!.status, "agreed");
  });
});

describe("enrichedStatusFromDecidedApproval", () => {
  it("exposes rejected for no", () => {
    const s = enrichedStatusFromDecidedApproval(
      { id: "x", draft_kind: "client_reply", status: "decided", draft_text: CLIENT, decision: "no", approvers: [] },
      CLIENT,
    );
    assert.equal(s.status, "rejected");
  });
});