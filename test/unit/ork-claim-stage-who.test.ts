import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
const ui = require("../../public/ork-claim-stage-ui.js") as {
  buildWhoDoesWhat: (input: {
    phase: string;
    rows: Array<{ kind: string; name: string; state: string }>;
    answeredCount?: number;
    noHumanNeeded?: boolean;
  }) => { title: string; footer: string | null; rows: unknown[] };
  formatStageTimeLine: (ctx: {
    skipped?: boolean;
    isFuture?: boolean;
    isCurrent?: boolean;
    durationMs?: number;
    normLabel?: string;
    overNorm?: boolean;
    noTimestamps?: boolean;
  }) => string;
  agentRowStateLabel: (s: string) => string;
};

describe("ork claim stage who", () => {
  it("current stage with answered collapses to footer count", () => {
    const block = ui.buildWhoDoesWhat({
      phase: "current",
      rows: [{ kind: "agent", name: "Координатор", state: "Работает" }],
      answeredCount: 2,
    });
    assert.equal(block.title, "Кто что делает");
    assert.equal(block.footer, "Уже ответили: 2");
  });

  it("done stage uses итог title", () => {
    const block = ui.buildWhoDoesWhat({
      phase: "done",
      rows: [{ kind: "human", name: "Иван", state: "Ок" }],
    });
    assert.equal(block.title, "Итог этапа");
  });

  it("no human needed hint", () => {
    const block = ui.buildWhoDoesWhat({
      phase: "current",
      rows: [{ kind: "agent", name: "Агент", state: "Работает" }],
      noHumanNeeded: true,
    });
    assert.match(block.footer || "", /не нужен/);
  });

  it("formatStageTimeLine over norm", () => {
    const line = ui.formatStageTimeLine({
      isCurrent: true,
      durationMs: 5 * 86400000,
      normLabel: "2 дн",
      overNorm: true,
    });
    assert.match(line, /превышена/);
  });

  it("agent status labels", () => {
    assert.equal(ui.agentRowStateLabel("waiting"), "Ждёт людей");
    assert.equal(ui.agentRowStateLabel("done"), "Готово");
  });
});