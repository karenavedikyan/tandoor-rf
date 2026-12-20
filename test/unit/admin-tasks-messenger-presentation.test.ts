import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAdminTaskMessengerButtons,
  messengerActionsForKind,
} from "../../src/admin-tasks/messenger/presentation";

describe("admin tasks messenger presentation", () => {
  const taskId = "00000000-0000-4000-8000-000000000001";
  const origin = "http://127.0.0.1:3000";

  it("ork_review always shows create_claim and not_claim even without context create_claim", () => {
    const actionsOnlyDismiss = [
      {
        code: "not_claim",
        label: "Не претензия, убрать",
        after: "",
        type: "do" as const,
      },
    ];
    const picked = messengerActionsForKind("ork_review", actionsOnlyDismiss);
    assert.equal(picked.length, 2);
    assert.equal(picked[0]!.code, "create_claim");
    assert.equal(picked[0]!.label, "Создать рекламацию");
    assert.equal(picked[1]!.code, "not_claim");

    const empty = messengerActionsForKind("ork_review", []);
    assert.deepEqual(
      empty.map((a) => a.code),
      ["create_claim", "not_claim"],
    );

    const buttons = buildAdminTaskMessengerButtons("ork_review", taskId, [], origin);
    const payload = JSON.stringify(buttons);
    assert.ok(payload.includes(`adm:${taskId}:create_claim`));
    assert.ok(payload.includes(`adm:${taskId}:not_claim`));
    assert.ok(payload.includes("Открыть в ЛК"));
    assert.equal(buttons.length, 2);
    assert.equal(buttons[0]!.length, 2);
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