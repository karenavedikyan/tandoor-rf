import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-chats-logic.js");
const logic = (globalThis as { OrkChatsLogic?: {
  formatFeedTime: (iso: string) => string;
  messagesFingerprint: (msgs: Array<{ id: number; text: string }>) => string;
} }).OrkChatsLogic!;

describe("ork chats logic", () => {
  it("formatFeedTime: today is hh:mm only", () => {
    const now = new Date();
    const iso = now.toISOString();
    const out = logic.formatFeedTime(iso);
    assert.match(out, /^\d{2}:\d{2}$/);
  });

  it("formatFeedTime: older dates include dd.mm", () => {
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const out = logic.formatFeedTime(old);
    assert.match(out, /^\d{2}\.\d{2}[\s,]+\d{2}:\d{2}$/);
  });

  it("messagesFingerprint changes when last message changes", () => {
    const a = logic.messagesFingerprint([{ id: 1, text: "a" }]);
    const b = logic.messagesFingerprint([{ id: 1, text: "a" }, { id: 2, text: "b" }]);
    assert.notEqual(a, b);
  });

  it("draftAfterSuccessfulSend keeps only text appended during send", () => {
    const logicExt = logic as typeof logic & {
      draftAfterSuccessfulSend: (a: string, b: string, c: string) => string;
    };
    assert.equal(
      logicExt.draftAfterSuccessfulSend("Первое сообщение", "Первое сообщение", "Первое сообщение и второе"),
      " и второе",
    );
  });
});