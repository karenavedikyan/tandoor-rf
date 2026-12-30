import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { B24_ATTACHMENT_RETRY_MINUTES } from "../../src/ork/b24-events/attachment-retry";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ui = require("../../public/ork-claim-timeline-ui.js") as {
  claimTimelineIncludesEvent: (
    e: { kind: string },
    commentsOnly: boolean,
    standardKinds: Record<string, boolean>,
  ) => boolean;
};

describe("B24 attachment retry schedule", () => {
  it("defines five retry delays ending at six hours", () => {
    assert.deepEqual([...B24_ATTACHMENT_RETRY_MINUTES], [1, 5, 15, 60, 360]);
  });
});

describe("timeline includes B24 attachment retry events", () => {
  const STANDARD = { comment: true };

  it("shows loaded and failed attachment events in work log feed", () => {
    for (const kind of ["b24_attachments_loaded", "b24_attachments_failed"]) {
      assert.equal(ui.claimTimelineIncludesEvent({ kind }, false, STANDARD), true);
    }
  });
});