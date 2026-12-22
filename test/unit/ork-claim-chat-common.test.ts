import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCommonFeed,
  collapseAdjacentStageDividers,
  filterCommonFeedView,
  humanMessageStatus,
} from "../../src/ork/claim-chat-common-feed";
import { mergeCommonAgents, mergeCommonHumans, manualCommonMemberRemovable } from "../../src/ork/claim-chat-common-members";

describe("mergeCommonAgents", () => {
  it("merges stage, blocks, chat and manual", () => {
    const rows = mergeCommonAgents({
      current_agent_code: "coordinator",
      block_agents: ["factory"],
      chat_agents: ["coordinator", "legal"],
      manual_agents: ["legal"],
    });
    assert.equal(rows.length, 3);
    const coord = rows.find((r) => r.agent_code === "coordinator");
    assert.ok(coord?.leads_stage);
    assert.ok(coord?.chatted);
    const legal = rows.find((r) => r.agent_code === "legal");
    assert.ok(legal?.manual);
  });
});

describe("humanMessageStatus", () => {
  it("queued delivered read", () => {
    assert.equal(
      humanMessageStatus({ author_user_id: "u1", viewer_user_id: "u1", receipts: [] }),
      "queued",
    );
    assert.equal(
      humanMessageStatus({
        author_user_id: "u1",
        viewer_user_id: "u1",
        receipts: [{ delivered_at: "x", read_at: null }],
      }),
      "delivered",
    );
    assert.equal(
      humanMessageStatus({
        author_user_id: "u1",
        viewer_user_id: "u2",
        receipts: [{ delivered_at: "x", read_at: "y" }],
      }),
      null,
    );
  });
});

describe("buildCommonFeed", () => {
  it("marks agent_log not important and collapses stage dividers", () => {
    const { items } = buildCommonFeed({
      messages: [{ id: 1, author_kind: "human", message_kind: "user", text: "hi", created_at: "2026-12-22T10:00:00Z" }],
      events: [
        {
          id: "1",
          kind: "claim_upsert",
          created_at: "2026-12-22T09:00:00Z",
          payload: { stage: "P1" },
          agent_code: "coordinator",
        },
        {
          id: "2",
          kind: "claim_upsert",
          created_at: "2026-12-22T09:01:00Z",
          payload: { stage: "P2" },
          agent_code: "coordinator",
        },
        {
          id: "3",
          kind: "agent_log",
          created_at: "2026-12-22T09:02:00Z",
          payload: { text: "work" },
          agent_code: "coordinator",
        },
      ],
      agentBlocks: [],
      stageTitle: () => "Этап",
      agentTitle: () => "Агент",
      openQuestion: null,
    });
    const dividers = items.filter((i) => i.kind === "stage_divider");
    assert.equal(dividers.length, 1);
    const imp = filterCommonFeedView(items, "important");
    assert.ok(imp.some((i) => i.kind === "message"));
    assert.ok(!imp.some((i) => i.journal?.event_kind === "agent_log"));
    const collapsed = items.slice();
    collapseAdjacentStageDividers(collapsed);
    assert.equal(collapsed.filter((i) => i.kind === "stage_divider").length, 1);
  });
});

describe("mergeCommonHumans", () => {
  it("manual flag removable", () => {
    const merged = mergeCommonHumans([
      { user_id: "a", full_name: "A", role_hint: "ответственный" },
      { user_id: "a", full_name: "A", role_hint: "добавлен", manual: true },
    ]);
    assert.equal(merged.length, 1);
    assert.ok(manualCommonMemberRemovable(merged[0]!));
  });
});