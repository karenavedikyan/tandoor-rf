import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-claim-details-ui.js");
const dui = (globalThis as {
  OrkClaimDetailsUi?: {
    chatDetailSubtitle: (chat: { count: number; last_author_kind?: string }) => string;
    pluralChatMessages: (n: number) => string;
  };
}).OrkClaimDetailsUi!;

describe("ork claim details ui", () => {
  it("pluralChatMessages declines Russian message count", () => {
    assert.equal(dui.pluralChatMessages(1), "1 сообщение");
    assert.equal(dui.pluralChatMessages(2), "2 сообщения");
    assert.equal(dui.pluralChatMessages(4), "4 сообщения");
    assert.equal(dui.pluralChatMessages(5), "5 сообщений");
    assert.equal(dui.pluralChatMessages(11), "11 сообщений");
  });

  it("chatDetailSubtitle is capitalized and uses full message word", () => {
    assert.equal(
      dui.chatDetailSubtitle({ count: 4, last_author_kind: "human" }),
      "В общем чате: 4 сообщения · последним писал человек",
    );
    assert.equal(dui.chatDetailSubtitle({ count: 0 }), "В общем чате пока нет сообщений");
  });
});