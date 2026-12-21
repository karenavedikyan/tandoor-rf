import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const intakeUi = require("../../public/ork-claim-intake-ui.js");
const chatUi = require("../../public/ork-claim-chat-ui.js");
globalThis.OrkClaimChatUi = chatUi;
const sectionsUi = require("../../public/ork-claim-sections-ui.js");

describe("ork claim intake/chat UI labels", () => {
  it("intake section title reflects missing count", () => {
    const t = intakeUi.intakeSectionTitle({
      section_subtitle: "заполнено 2 из 10 · не хватает 8",
    });
    assert.match(t, /Данные рекламации/);
    assert.match(t, /не хватает 8/);
  });

  it("chat section title waiting for agent", () => {
    const t = chatUi.chatSectionTitle({ count: 2, last_author_kind: "human", can_write: true });
    assert.match(t, /ждём ответ агента/);
  });

  it("defaultSections puts intake and chat first", () => {
    const sections = sectionsUi.defaultSections({ intake: {}, chat: {} });
    assert.equal(sections[0].id, "intake");
    assert.equal(sections[1].id, "chat");
  });
});