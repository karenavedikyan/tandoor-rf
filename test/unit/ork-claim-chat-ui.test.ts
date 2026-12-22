import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const ui = require("../../public/ork-claim-chat-ui.js") as {
  chatSectionTitle: (chat: Record<string, unknown>) => string;
};

describe("ork claim chat ui", () => {
  it("chat section title when agent replied and can write", () => {
    const t = ui.chatSectionTitle({ count: 2, last_author_kind: "agent", can_write: true });
    assert.match(t, /нужен ваш ответ/);
    assert.match(t, /сообщений: 2/);
  });

  it("chat section title when agent replied read-only", () => {
    const t = ui.chatSectionTitle({ count: 2, last_author_kind: "agent", can_write: false });
    assert.match(t, /агент ответил/);
  });

  it("chat section title when can write and empty", () => {
    const t = ui.chatSectionTitle({ count: 0, can_write: true });
    assert.match(t, /общую группу/);
  });

  it("chat section title when read-only empty", () => {
    const t = ui.chatSectionTitle({ count: 0, can_write: false });
    assert.match(t, /сообщений нет/);
  });
});