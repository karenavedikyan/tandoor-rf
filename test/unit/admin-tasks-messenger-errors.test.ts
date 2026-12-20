import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OrkError } from "../../src/ork/errors";
import { messengerReplyForActionError } from "../../src/admin-tasks/messenger/handlers";
import type { AdminTaskRow } from "../../src/admin-tasks/service";

const row = { kind: "kb_question" } as AdminTaskRow;

describe("admin tasks messenger 409 replies", () => {
  it("ALREADY_DECIDED keeps legacy wording", async () => {
    const msg = await messengerReplyForActionError(
      null as never,
      new OrkError(409, "ALREADY_DECIDED", "Решение по этому запросу уже принято."),
      { row, code: "accept" },
    );
    assert.equal(msg, "Решение уже принято.");
  });

  it("unknown 409 with message echoes reason", async () => {
    const msg = await messengerReplyForActionError(
      null as never,
      new OrkError(409, "REASSIGNED", "Запрос переназначен другому согласующему."),
      { row, code: "accept" },
    );
    assert.equal(msg, "Не выполнено: Запрос переназначен другому согласующему.");
  });

  it("unknown 409 without message uses fallback", async () => {
    const msg = await messengerReplyForActionError(
      null as never,
      new OrkError(409, "SOME_CODE", ""),
      { row, code: "accept" },
    );
    assert.equal(msg, "Не выполнено: действие сейчас недоступно");
  });
});