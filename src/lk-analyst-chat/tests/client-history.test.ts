import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  serializePriorChatHistory,
  type ClientUiChatMessage,
} from "../client-history";

// Browser UMD bundle (must stay aligned with ../client-history.ts).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const browserBundle = require("../../../public/lk-analyst-chat-history.js") as {
  serializePriorChatHistory: typeof serializePriorChatHistory;
};

function priorBeforeNewQuestion(messages: ClientUiChatMessage[]): ReturnType<typeof serializePriorChatHistory> {
  return serializePriorChatHistory(messages);
}

describe("LK analyst chat prior history for POST", () => {
  it("matches browser bundle implementation", () => {
    const sample = [
      { role: "user" as const, content: "a" },
      { role: "assistant" as const, content: "b" },
    ];
    assert.deepEqual(
      browserBundle.serializePriorChatHistory(sample),
      serializePriorChatHistory(sample),
    );
  });

  it("first question sends empty history", () => {
    assert.deepEqual(priorBeforeNewQuestion([]), []);
  });

  it("second question sends full prior user and assistant turns", () => {
    const prior = priorBeforeNewQuestion([
      { role: "user", content: "первый вопрос" },
      { role: "assistant", content: "первый ответ" },
    ]);
    assert.deepEqual(prior, [
      { role: "user", content: "первый вопрос" },
      { role: "assistant", content: "первый ответ" },
    ]);
  });

  it("new conversation resets history to empty", () => {
    assert.deepEqual(priorBeforeNewQuestion([]), []);
  });

  it("ignores in-flight typing placeholder in prior state", () => {
    assert.deepEqual(
      priorBeforeNewQuestion([
        { role: "user", content: "q1" },
        { role: "assistant", content: "", typing: true },
      ]),
      [{ role: "user", content: "q1" }],
    );
  });

  it("includes assistant error text and skips empty completed assistant", () => {
    assert.deepEqual(
      priorBeforeNewQuestion([
        { role: "user", content: "q" },
        { role: "assistant", content: "Ошибка сети." },
        { role: "user", content: "q2" },
        { role: "assistant", content: "" },
      ]),
      [
        { role: "user", content: "q" },
        { role: "assistant", content: "Ошибка сети." },
        { role: "user", content: "q2" },
      ],
    );
  });
});