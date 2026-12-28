import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const logic = require("../../public/agent-chat-logic.js") as {
  kindOf: (k: string) => string;
  codeOf: (k: string) => string;
  pluralAgents: (n: number) => string;
  selectConversation: (
    state: { sel: string; draft: string; copyFeedback?: { id: string; until: number } | null },
    nextSel: string,
  ) => { changed: boolean; draftCleared: boolean };
  mobileShellLayout: (pane: string, viewportWide: boolean) => { shellClass: string; mobileFull: boolean };
  messageCopyButtonHtml: (
    messageId: string | number,
    copyFeedback: { id: string; until: number } | null | undefined,
    nowMs: number,
    ico: (n: string) => string,
  ) => string;
  messageCopyShowsCopied: (
    messageId: string | number,
    copyFeedback: { id: string; until: number } | null | undefined,
    nowMs: number,
  ) => boolean;
  copyFeedbackAfterClick: (messageId: string | number, nowMs: number) => { id: string; until: number };
  MESSAGE_COPY_FEEDBACK_MS: number;
  signalStatusLabel: (
    signal: {
      configured?: boolean;
      last_delivery_ok?: boolean | null;
      last_delivery_error?: string | null;
    } | null,
  ) => string;
  deliveryFoot: (
    m: {
      author: { kind: string };
      delivery_status?: string;
      group_name?: string;
      group_delivery?: { delivered: number; total: number };
    },
    inGroup: boolean,
    ico: (n: string) => string,
  ) => string;
};

const ico = (n: string) => `<i data-lucide="${n}"></i>`;

describe("agent chat logic (public/agent-chat-logic.js)", () => {
  it("pluralizes agent count", () => {
    assert.equal(logic.pluralAgents(1), "1 агент");
    assert.equal(logic.pluralAgents(3), "3 агента");
    assert.equal(logic.pluralAgents(5), "5 агентов");
  });

  it("parses selection keys", () => {
    assert.equal(logic.kindOf("dm:ork"), "dm");
    assert.equal(logic.codeOf("dm:ork"), "ork");
    assert.equal(logic.kindOf("group:general"), "group");
  });

  it("selectConversation clears draft on any selection change", () => {
    const state = { sel: "dm:a", draft: "черновик" };
    const same = logic.selectConversation(state, "dm:a");
    assert.equal(same.changed, false);
    assert.equal(same.draftCleared, false);
    assert.equal(state.draft, "черновик");

    const manual = logic.selectConversation(state, "dm:b");
    assert.equal(manual.draftCleared, true);
    assert.equal(state.draft, "");
    assert.equal(state.sel, "dm:b");

    state.draft = "новый текст";
    const afterAgent = logic.selectConversation(state, "dm:new-agent");
    assert.equal(afterAgent.draftCleared, true);
    assert.equal(state.draft, "");

    state.draft = "группа";
    const afterGroup = logic.selectConversation(state, "group:ops");
    assert.equal(afterGroup.draftCleared, true);
    assert.equal(state.sel, "group:ops");

    state.draft = "удаление";
    const afterDelete = logic.selectConversation(state, "");
    assert.equal(afterDelete.draftCleared, true);
    assert.equal(state.sel, "");
    assert.equal(state.draft, "");
  });

  it("mobileShellLayout toggles fullscreen class without repaint", () => {
    assert.deepEqual(logic.mobileShellLayout("chat", false), {
      shellClass: "ac-shell is-chat",
      mobileFull: true,
    });
    assert.deepEqual(logic.mobileShellLayout("chat", true), {
      shellClass: "ac-shell is-chat",
      mobileFull: false,
    });
    assert.deepEqual(logic.mobileShellLayout("list", false), {
      shellClass: "ac-shell is-list",
      mobileFull: false,
    });
  });

  it("messageCopyButtonHtml renders copy and copied states", () => {
    const btn = logic.messageCopyButtonHtml("42", null, 1_000, ico);
    assert.match(btn, /data-ac-msgcopy="42"/);
    assert.match(btn, /Копировать/);
    assert.match(btn, /data-lucide="copy"/);
    assert.match(btn, /aria-label="Копировать сообщение"/);

    const fb = logic.copyFeedbackAfterClick(42, 5_000);
    const done = logic.messageCopyButtonHtml(42, fb, 5_500, ico);
    assert.match(done, /Скопировано/);
    assert.match(done, /data-lucide="check"/);
    assert.match(done, /is-done/);
    assert.match(done, /aria-label="Скопировано"/);
  });

  it("messageCopyShowsCopied respects id and expiry", () => {
    const fb = logic.copyFeedbackAfterClick("7", 10_000);
    assert.equal(logic.messageCopyShowsCopied("7", fb, 10_000 + logic.MESSAGE_COPY_FEEDBACK_MS - 1), true);
    assert.equal(logic.messageCopyShowsCopied("7", fb, 10_000 + logic.MESSAGE_COPY_FEEDBACK_MS), false);
    assert.equal(logic.messageCopyShowsCopied("8", fb, 10_500), false);
  });

  it("selectConversation clears copy feedback on change", () => {
    const state = {
      sel: "dm:a",
      draft: "",
      copyFeedback: logic.copyFeedbackAfterClick("1", 100),
    };
    logic.selectConversation(state, "dm:a");
    assert.ok(state.copyFeedback);

    logic.selectConversation(state, "dm:b");
    assert.equal(state.copyFeedback, null);
  });

  it("signalStatusLabel describes connection and last send", () => {
    assert.match(logic.signalStatusLabel(null), /не подключён/i);
    assert.match(
      logic.signalStatusLabel({ configured: true, last_delivery_ok: true }),
      /доставлено/i,
    );
    assert.match(
      logic.signalStatusLabel({ configured: true, last_delivery_ok: false, last_delivery_error: "HTTP_500" }),
      /кодом 500/,
    );
  });

  it("shows delivered status for group message in dm thread", () => {
    const html = logic.deliveryFoot(
      {
        author: { kind: "admin" },
        group_name: "Все агенты",
        delivery_status: "delivered",
      },
      false,
      ico,
    );
    assert.match(html, /Доставлено/);
    assert.doesNotMatch(html, /В очереди/);
  });
});