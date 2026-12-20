import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatRub, redactPersonalData, shortPersonName, toMskIso, toMskShort } from "../../src/ork/format";
import { parseClaimAgentMetaPatch } from "../../src/ork/claim-agent-fields";
import { OrkValidationError, parseApprovalInput, parseClaimInput } from "../../src/ork/validate";
import { parseOrkMaxUpdate } from "../../src/ork/messenger/update-parse";

describe("ork format", () => {
  it("formats Moscow time and names", () => {
    const d = new Date("2026-12-10T14:45:12Z");
    assert.equal(toMskIso(d), "2026-12-10T17:45:12+03:00");
    assert.equal(toMskShort(d), "10.12 17:45");
    assert.equal(shortPersonName("Облучкова Ксения Михайловна"), "Облучкова К. М.");
    assert.equal(shortPersonName("Скляров"), "Скляров");
    assert.equal(formatRub(35000), "35 000 ₽");
    assert.equal(formatRub(0), "—");
  });

  it("masks phones and INN", () => {
    const out = redactPersonalData("Тел +7 (918) 123-45-67, 89181234567, ИНН 231234567890 и 2312345678, заказ 77");
    assert.ok(!out.includes("918") && !out.includes("2312345678"));
    assert.ok(out.includes("заказ 77"));
  });
});

describe("ork validate", () => {
  it("parses agent meta enums and rejects unknown", () => {
    assert.deepEqual(parseClaimAgentMetaPatch({ cause: "factory", business_line: "retail" }), { cause: "factory", business_line: "retail" });
    assert.throws(() => parseClaimAgentMetaPatch({ fault: "aliens" }));
  });

  it("validates agent_blocks task status and kind", () => {
    const body = {
      b24_task_id: 1,
      claim_no: "1",
      agent_blocks: [
        { agent: "coordinator", task: "x".repeat(301) },
      ],
    };
    assert.throws(() => parseClaimInput("1", body), OrkValidationError);
    assert.throws(
      () => parseClaimInput("1", { ...body, agent_blocks: [{ agent: "coordinator", status: "busy" }] }),
      OrkValidationError,
    );
    assert.throws(
      () => parseClaimInput("1", { ...body, agent_blocks: [{ agent: "coordinator", kind: "ask" }] }),
      OrkValidationError,
    );
    const ok = parseClaimInput("1", {
      b24_task_id: 1,
      claim_no: "1",
      agent_blocks: [{ agent: "coordinator", task: "Поручение", status: "working", kind: "proposal", text: "t" }],
    });
    assert.equal(ok.agentBlocks[0]!.task, "Поручение");
    assert.equal(ok.agentBlocks[0]!.status, "working");
    assert.equal(ok.agentBlocks[0]!.kind, "proposal");
    const legacy = parseClaimInput("1", { b24_task_id: 1, claim_no: "1", agent_blocks: [{ agent: "coordinator", text: "t" }] });
    assert.equal(legacy.agentBlocks[0]!.task, "");
    assert.equal(legacy.agentBlocks[0]!.status, undefined);
  });

  it("requires path/body task id match and known stage", () => {
    assert.throws(() => parseClaimInput("1", { b24_task_id: 2 }), OrkValidationError);
    assert.throws(() => parseApprovalInput({ claim_b24_task_id: 1, stage: "ZZ", question: "?" }), OrkValidationError);
    const a = parseApprovalInput({ claim_b24_task_id: 1, stage: "P4", question: "Ок?", approver_roles: ["rop"] });
    assert.deepEqual(a.approverRoles, ["sales_head"]);
  });
});

describe("ork MAX update parser", () => {
  it("parses callbacks, texts and ignores bots/groups", () => {
    const cb = parseOrkMaxUpdate({ update_type: "message_callback", timestamp: 1, callback: { callback_id: "c1", payload: "ork:apr_abcdefgh:ok", user: { user_id: 5 } } });
    assert.equal(cb.type, "callback");
    assert.equal(parseOrkMaxUpdate({ update_type: "message_created", message: { sender: { user_id: 5, is_bot: true }, body: { text: "x" } } }).type, "ignored");
    assert.equal(parseOrkMaxUpdate({ update_type: "message_created", message: { sender: { user_id: 5 }, recipient: { chat_type: "chat" }, body: { text: "x" } } }).type, "ignored");
    assert.equal(parseOrkMaxUpdate(null).type, "ignored");
  });
});
