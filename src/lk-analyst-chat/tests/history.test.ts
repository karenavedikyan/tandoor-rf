import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLIENT_HISTORY_MAX_MESSAGES,
  CLIENT_HISTORY_MAX_TOTAL_CHARS,
  normalizeClientHistory,
} from "../history";
import { buildModelMessages } from "../run";

describe("LK analyst chat client history", () => {
  it("keeps only user and assistant roles with non-empty content", () => {
    const normalized = normalizeClientHistory([
      { role: "user", content: "  hi  " },
      { role: "system", content: "ignore" },
      { role: "tool", content: "ignore", name: "x" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "" },
      { role: "nope", content: "x" },
    ]);
    assert.deepEqual(normalized, [
      { role: "user", content: "hi" },
      { role: "assistant", content: "answer" },
    ]);
  });

  it("limits message count and total characters", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: "x".repeat(500),
    }));
    const normalized = normalizeClientHistory(many);
    assert.ok(normalized.length <= CLIENT_HISTORY_MAX_MESSAGES);
    const total = normalized.reduce((n, m) => n + m.content.length, 0);
    assert.ok(total <= CLIENT_HISTORY_MAX_TOTAL_CHARS);
  });

  it("orders model messages as system, history, new user", () => {
    const messages = buildModelMessages("SYS", [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
    ], "three");
    assert.deepEqual(
      messages.map((m) => ({ role: m.role, content: m.content })),
      [
        { role: "system", content: "SYS" },
        { role: "user", content: "one" },
        { role: "assistant", content: "two" },
        { role: "user", content: "three" },
      ],
    );
  });
});