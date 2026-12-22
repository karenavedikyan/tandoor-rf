import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const logic = require("../../public/ork-chats-logic.js") as {
  defaultThreadId: (screen: Record<string, unknown>) => number;
  composeHint: (kind: string | null, canWrite: boolean) => string;
  preserveDraftBeforePaint: (st: { draft: string }) => string;
};

describe("ork chats logic", () => {
  it("default thread picks latest activity", () => {
    const id = logic.defaultThreadId({
      common_thread_id: 10,
      agents: [{ thread_id: 20, last_message_at: "2026-12-22T11:00:00Z" }],
      groups: [{ id: 10, last_message_at: "2026-12-22T09:00:00Z" }],
    });
    assert.equal(id, 20);
  });

  it("compose hints mention Enter and Shift+Enter", () => {
    const h = logic.composeHint("dm", true);
    assert.match(h, /Shift\+Enter/);
    assert.match(h, /Enter/);
  });
});