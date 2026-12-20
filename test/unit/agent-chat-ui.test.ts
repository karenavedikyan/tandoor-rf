import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const logic = require("../../public/agent-chat-logic.js") as {
  kindOf: (k: string) => string;
  codeOf: (k: string) => string;
  pluralAgents: (n: number) => string;
  selectConversation: (state: { sel: string; draft: string }, nextSel: string) => { changed: boolean; draftCleared: boolean };
  mobileShellLayout: (pane: string, viewportWide: boolean) => { shellClass: string; mobileFull: boolean };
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