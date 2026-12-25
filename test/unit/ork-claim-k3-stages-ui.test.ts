import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-claim-stage-ui.js");
require("../../public/ork-claim-now-ui.js");
require("../../public/ork-claim-stage-chat-ui.js");
const k3 = require("../../public/ork-claim-k3-stages-ui.js") as {
  renderVerticalStages: (ctx: Record<string, unknown>, esc: (x: unknown) => string) => string;
};

function esc(x: unknown): string {
  return String(x ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

describe("ORK claim K3 stages UI", () => {
  it("escapes XSS in done-step summary line from chat data", () => {
    const payload = '<img src=x onerror="alert(1)">';
    const html = k3.renderVerticalStages(
      {
        scale: [
          { code: "P1", kind: "main", state: "done", title: "Приём" },
          { code: "P2", kind: "main", state: "current", title: "Классификация" },
        ],
        openStepCode: "",
        history: [{ stage: "P1", reached_at: "2026-12-01T10:00:00+03:00" }],
        chatBuckets: {
          P1: [{ kind: "agent", text: payload, at: "2026-12-01T11:00:00+03:00", id: 1 }],
        },
        pres: {},
        summary: {},
      },
      esc,
    );
    assert.match(html, /&lt;img src=x onerror=/);
    assert.doesNotMatch(html, /<img src=x onerror=/);
  });

  it("open branch M shows Механика title", () => {
    const html = k3.renderVerticalStages(
      {
        scale: [
          {
            code: "M1–M5",
            kind: "branch",
            state: "current",
            title: "Ветка",
            branch: { variant: "M", current_sub: "M2" },
          },
        ],
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: {},
        summary: {},
      },
      esc,
    );
    assert.match(html, /Механика/);
    assert.doesNotMatch(html, /Ветка M \/ F/);
  });

  it("branch pending shows title Ветка M / F and single если понадобится sub", () => {
    const html = k3.renderVerticalStages(
      {
        scale: [
          {
            code: "M1–M5",
            kind: "branch",
            state: "pending",
            title: "Ветка не нужна",
            branch: { variant: "none" },
          },
        ],
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: {},
        summary: {},
      },
      esc,
    );
    assert.match(html, /Ветка M \/ F/);
    assert.match(html, /если понадобится/);
    assert.doesNotMatch(html, /Ветка не нужна/);
    const subCount = (html.match(/если понадобится/g) ?? []).length;
    assert.equal(subCount, 1);
  });

  it("skipped branch shows не понадобилась once", () => {
    const html = k3.renderVerticalStages(
      {
        scale: [
          {
            code: "M1–M5",
            kind: "branch",
            state: "done",
            title: "Ветка",
            branch: { variant: "none" },
          },
        ],
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: {},
        summary: {},
      },
      esc,
    );
    assert.equal((html.match(/не понадобилась/g) ?? []).length, 1);
  });

  it("closed claim: no сейчас caption on current step", () => {
    const html = k3.renderVerticalStages(
      {
        scale: [{ code: "P7", kind: "main", state: "current", title: "Закрытие" }],
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: {},
        summary: {},
        claimClosed: true,
      },
      esc,
    );
    assert.doesNotMatch(html, /ork-vstage__cap/);
  });

  it("current step caption is только сейчас on the right", () => {
    const html = k3.renderVerticalStages(
      {
        scale: [
          {
            code: "M1–M5",
            kind: "branch",
            state: "current",
            title: "Ветка",
            branch: { variant: "M", current_sub: "M2" },
          },
        ],
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: { headline: "Ход за вами" },
        summary: { tone: "mine", who: "Вы" },
      },
      esc,
    );
    assert.match(html, /ork-vstage__cap/);
    const capMatch = html.match(/<span class="ork-vstage__cap[^"]*">([^<]*)<\/span>/);
    assert.ok(capMatch);
    assert.equal(capMatch![1], "сейчас");
  });
});