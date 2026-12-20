import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { textContainsOrkPublicationTag } from "../../src/bitrix24/claims/ork-parser";
import { OrkValidationError, parseAgentQuestionInput, parseAgentQuestionAnswerText } from "../../src/ork/validate";

describe("ork agent questions validate", () => {
  it("rejects #орк in client_text option", () => {
    assert.throws(
      () =>
        parseAgentQuestionInput({
          claim_b24_task_id: 1,
          stage: "P4",
          kind: "client_text",
          question: "Какой текст?",
          options: [
            { key: "o1", text: "Здравствуйте" },
            { key: "o2", text: "Текст с #орк меткой" },
          ],
        }),
      OrkValidationError,
    );
  });

  it("accepts decision with 2 options and labels", () => {
    const v = parseAgentQuestionInput({
      claim_b24_task_id: 1,
      stage: "P4",
      kind: "decision",
      question: "Как поступить?",
      options: [
        { key: "o1", label: "Заменить" },
        { key: "o2", label: "Отказать" },
      ],
    });
    assert.equal(v.options.length, 2);
    assert.equal(v.options[0]!.label, "Заменить");
  });

  it("parseAgentQuestionAnswerText blocks ork tag for client_text", () => {
    assert.throws(() => parseAgentQuestionAnswerText("client_text", "текст #орк"), OrkValidationError);
  });

  it("textContainsOrkPublicationTag detects standalone tag", () => {
    assert.equal(textContainsOrkPublicationTag("привет #орк текст"), true);
    assert.equal(textContainsOrkPublicationTag("оркестр"), false);
  });
});