import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const logic = require("../../public/agent-chat-logic.js") as {
  kindOf: (k: string) => string;
  codeOf: (k: string) => string;
  pluralAgents: (n: number) => string;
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