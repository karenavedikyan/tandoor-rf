import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);

type TimelineUi = {
  claimTimelineIncludesEvent: (
    e: { kind: string; payload?: Record<string, unknown> },
    commentsOnly: boolean,
    standardKinds: Record<string, boolean>,
  ) => boolean;
  timelineEventHeadline: (e: { kind: string; text?: string; actor_label?: string; payload?: Record<string, unknown> }) => string | null;
  timelineEventBody: (e: { kind: string; text?: string; actor_label?: string; payload?: Record<string, unknown> }) => string | null;
};

const ui = require("../../public/ork-claim-timeline-ui.js") as TimelineUi;

const STANDARD = { comment: true, agent_log: true };

describe("claim timeline B24 subtask filter", () => {
  it("includes only subtask b24_comment, not main-task comments", () => {
    assert.equal(
      ui.claimTimelineIncludesEvent({ kind: "b24_comment", payload: { subtask_b24_task_id: 91201 } }, false, STANDARD),
      true,
    );
    assert.equal(ui.claimTimelineIncludesEvent({ kind: "b24_comment", payload: {} }, false, STANDARD), false);
    assert.equal(ui.claimTimelineIncludesEvent({ kind: "b24_comment" }, false, STANDARD), false);
  });

  it("includes subtask lifecycle event kinds from part 1 and 2", () => {
    for (const kind of ["b24_subtask_created", "b24_subtask_failed", "b24_subtask_completed", "b24_subtask_files"]) {
      assert.equal(ui.claimTimelineIncludesEvent({ kind }, false, STANDARD), true);
    }
  });

  it("formats subtask comment without duplicating author in title and body", () => {
    const e = {
      kind: "b24_comment",
      actor_label: "Исполнитель Пётр",
      text: "Подзадача «Очень длинное название подзадачи для переноса строк»: Исполнитель Пётр: Текст ответа (вложений: 1)",
      payload: { subtask_b24_task_id: 1, attachment_count: 1 },
    };
    assert.equal(ui.timelineEventHeadline(e), "Подзадача «Очень длинное название подзадачи для переноса строк»");
    const body = ui.timelineEventBody(e);
    assert.equal(body, "Исполнитель Пётр: Текст ответа\nвложения в задаче Битрикс24");
    assert.notEqual(ui.timelineEventHeadline(e), "Исполнитель Пётр");
  });
});