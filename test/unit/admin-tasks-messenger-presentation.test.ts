import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAdminTaskMessengerButtons,
  messengerActionsForKind,
} from "../../src/admin-tasks/messenger/presentation";

describe("admin tasks messenger presentation", () => {
  const taskId = "00000000-0000-4000-8000-000000000001";
  const origin = "http://127.0.0.1:3000";

  it("ork_review has no messenger decision row (legacy tasks rely on closed reply)", () => {
    const buttons = buildAdminTaskMessengerButtons("ork_review", taskId, [], origin);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0]!.length, 1);
    assert.ok(JSON.stringify(buttons).includes("Открыть в ЛК"));
    assert.equal(messengerActionsForKind("ork_review", []).length, 0);
  });

  it("kb_question and ork_delivery unchanged", () => {
    const kbActions = [
      { code: "accept", label: "Принять", after: "", type: "do" as const },
      { code: "reject", label: "Отклонить", after: "", type: "do" as const },
      { code: "open", label: "Открыть", after: "", type: "go" as const },
    ];
    assert.deepEqual(
      messengerActionsForKind("kb_question", kbActions).map((a) => a.code),
      ["accept", "reject"],
    );

    const delivery = messengerActionsForKind("ork_delivery", [
      { code: "retry_delivery", label: "Повторить", after: "", type: "do" as const },
    ]);
    assert.deepEqual(
      delivery.map((a) => a.code),
      ["retry_delivery"],
    );

    const kbButtons = buildAdminTaskMessengerButtons("kb_question", taskId, kbActions, origin);
    const kbPayload = JSON.stringify(kbButtons);
    assert.ok(kbPayload.includes("accept"));
    assert.ok(!kbPayload.includes("create_claim"));
  });
});