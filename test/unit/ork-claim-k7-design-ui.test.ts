import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-claim-stage-ui.js");
require("../../public/ork-claim-now-ui.js");
require("../../public/ork-claim-k3-stages-ui.js");
require("../../public/ork-claim-icons-ui.js");
require("../../public/ork-claim-k4-desktop-ui.js");
const scUi = require("../../public/ork-claim-stage-chat-ui.js") as {
  renderStageChatFullLink: (claimId: string, esc: (x: unknown) => string) => string;
};
const k4 = require("../../public/ork-claim-k4-desktop-ui.js") as {
  renderHorizontalStages: (ctx: Record<string, unknown>, esc: (x: unknown) => string) => string;
};
const k3 = require("../../public/ork-claim-k3-stages-ui.js") as {
  renderVerticalStages: (ctx: Record<string, unknown>, esc: (x: unknown) => string) => string;
};

function esc(x: unknown): string {
  return String(x ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;");
}

const scale = [
  { code: "P1", kind: "main", state: "done", title: "Приём" },
  { code: "P2", kind: "main", state: "current", title: "Классификация" },
  { code: "P3", kind: "main", state: "pending", title: "Проверка" },
];

describe("ORK claim K7 design UI", () => {
  it("stage chat full link has icon and no pc-link underline class", () => {
    const html = scUi.renderStageChatFullLink("11111111-1111-4111-8111-111111111111", esc);
    assert.match(html, /ork-claim-ico/);
    assert.match(html, /stroke-width="1\.8"/);
    assert.match(html, /Весь чат/);
    assert.doesNotMatch(html, /pc-link/);
  });

  it("horizontal current step gets wait accent when summary tone is wait", () => {
    const html = k4.renderHorizontalStages(
      {
        scale,
        openStepCode: "P2",
        history: [],
        claimClosed: false,
        approvals: [],
        summary: { tone: "wait" },
      },
      esc,
    );
    assert.match(html, /ork-hstage__step--accent-wait/);
    assert.match(html, /ork-hstage__dot--accent-wait/);
    assert.match(html, /ork-hstage__cap--wait/);
  });

  it("vertical current step gets mine accent when summary tone is mine", () => {
    const html = k3.renderVerticalStages(
      {
        scale,
        openStepCode: "",
        history: [],
        chatBuckets: {},
        pres: { headline: "Ход за вами" },
        summary: { tone: "mine" },
        stepBodyHtml: {},
        claimClosed: false,
        approvals: [],
      },
      esc,
    );
    assert.match(html, /ork-vstage__item--accent-mine/);
    assert.match(html, /ork-vstage__dot--accent-mine/);
  });
});