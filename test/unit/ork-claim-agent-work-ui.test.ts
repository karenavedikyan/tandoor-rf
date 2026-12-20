import assert from "node:assert/strict";
import { describe, it } from "node:test";

const ui = require("../../public/ork-claim-agent-work-ui.js") as {
  buildSummaryText: (s: { total: number; done?: number; working?: number; waiting?: number; stalled?: number; stopped?: number }) => string;
  pluralAgents: (n: number) => string;
  pluralWorking: (n: number) => string;
  pluralWaiting: (n: number) => string;
  textNeedsClamp: (t: string) => boolean;
  renderAgentWorkSection: (
    work: { summary: { total: number; done: number }; rows: Array<Record<string, unknown>> },
    esc: (s: string) => string,
    fmt: (s: string | null) => string,
    exp: Record<string, boolean>,
  ) => string;
  textLineLabel: (row: { text_label?: string; kind?: string }) => string;
};

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

describe("ork-claim-agent-work-ui", () => {
  it("summary plural forms", () => {
    assert.equal(ui.pluralAgents(1), "1 агент");
    assert.equal(ui.pluralAgents(3), "3 агента");
    assert.equal(ui.pluralAgents(5), "5 агентов");
    assert.equal(ui.pluralWorking(1), "1 работает");
    assert.equal(ui.pluralWorking(2), "2 работают");
    assert.equal(ui.pluralWaiting(1), "1 ждёт людей");
    assert.equal(ui.pluralWaiting(3), "3 ждут людей");
    const s = ui.buildSummaryText({ total: 3, done: 2, working: 1 });
    assert.match(s, /3 агента/);
    assert.match(s, /2 готово/);
    assert.match(s, /1 работает/);
  });

  it("mine renders as вас", () => {
    const html = ui.renderAgentWorkSection(
      {
        summary: { total: 1, done: 0 },
        rows: [
          {
            agent_code: "c",
            title: "A",
            status: "waiting",
            at: null,
            task: null,
            text: "t",
            needs: [{ who: "X", role: "роль", what: "согласовать черновик «Ответ»", mine: true }],
          },
        ],
      },
      esc,
      () => "",
      {},
    );
    assert.match(html, /Нужно от: вас/);
    assert.doesNotMatch(html, /Нужно от: вас, роль/);
  });

  it("clamp by length and newlines", () => {
    assert.equal(ui.textNeedsClamp("a".repeat(171)), true);
    assert.equal(ui.textNeedsClamp("line1\nline2\nline3\nline4"), true);
    assert.equal(ui.textNeedsClamp("short"), false);
    const html = ui.renderAgentWorkSection(
      {
        summary: { total: 1, done: 0 },
        rows: [
          {
            agent_code: "c",
            title: "A",
            status: "done",
            at: null,
            task: null,
            text: "x".repeat(200),
            needs: [],
          },
        ],
      },
      esc,
      () => "",
      {},
    );
    assert.match(html, /Показать полностью/);
    assert.match(html, /ork-agent-work-row__text-body--clamp/);
  });

  it("escapes agent html", () => {
    const html = ui.renderAgentWorkSection(
      {
        summary: { total: 1, done: 0 },
        rows: [
          {
            agent_code: "c",
            title: "<b>",
            status: "done",
            at: null,
            task: null,
            text: "<i>bad</i>",
            needs: [],
          },
        ],
      },
      esc,
      () => "",
      {},
    );
    assert.match(html, /&lt;b&gt;/);
    assert.match(html, /&lt;i&gt;bad&lt;\/i&gt;/);
    assert.doesNotMatch(html, /<i>bad<\/i>/);
  });

  it("text line labels", () => {
    assert.equal(ui.textLineLabel({ text_label: "question" }), "Вопрос");
    assert.equal(ui.textLineLabel({ kind: "proposal" }), "Предложение");
    assert.equal(ui.textLineLabel({}), "Вывод");
  });
});