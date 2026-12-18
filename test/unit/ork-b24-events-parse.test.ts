import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseB24WebhookBody, titleHasPretensionMarker, buildDedupKey } from "../../src/ork/b24-events/parse";

describe("ork b24 events parse", () => {
  it("parses ONTASKADD", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKADD",
      data: { FIELDS_AFTER: { ID: "90001", TITLE: "претензия на фасад" } },
    });
    assert.ok(p);
    assert.equal(p!.kind, "ONTASKADD");
    assert.equal(p!.taskId, 90001);
    assert.equal(buildDedupKey(p!), "task:90001");
  });

  it("parses ONTASKCOMMENTADD", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKCOMMENTADD",
      data: { FIELDS_AFTER: { ID: "55", TASK_ID: "90001" } },
    });
    assert.ok(p);
    assert.equal(p!.commentId, 55);
    assert.equal(buildDedupKey(p!), "comment:90001:55");
  });

  it("detects претенз marker case-insensitively", () => {
    assert.equal(titleHasPretensionMarker("ПРЕТЕНЗ по двери"), true);
    assert.equal(titleHasPretensionMarker("заявка"), false);
  });
});