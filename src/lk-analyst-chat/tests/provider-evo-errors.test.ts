import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  lkAnalystEvoHttpErrorMessage,
  lkAnalystEvoStreamFailureMessage,
} from "../provider-evo-errors";

describe("Evo error messages", () => {
  it("maps HTTP auth and credit errors to short Russian text", () => {
    assert.match(lkAnalystEvoHttpErrorMessage(401, "invalid_api_key"), /доступ/i);
    assert.match(lkAnalystEvoHttpErrorMessage(402, null), /кредит/i);
    assert.match(lkAnalystEvoHttpErrorMessage(504, "generation_timeout"), /время/i);
  });

  it("maps stream generation failures without leaking codes", () => {
    const msg = lkAnalystEvoStreamFailureMessage("credits_exhausted");
    assert.match(msg, /кредит/i);
    assert.ok(!msg.includes("credits_exhausted"));
  });
});