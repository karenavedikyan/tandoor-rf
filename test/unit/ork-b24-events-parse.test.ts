import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  b24WebhookRejectReason,
  buildDedupKey,
  parseB24WebhookBody,
} from "../../src/ork/b24-events/parse";

describe("ork b24 events parse", () => {
  it("parses ONTASKADD", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKADD",
      data: { FIELDS_AFTER: { ID: "90001", TITLE: "претензия на фасад" } },
    });
    assert.ok(p);
    assert.equal(p!.kind, "ONTASKADD");
    assert.equal(p!.taskId, 90001);
    assert.equal(buildDedupKey(p!), "task:add:90001");
  });

  it("parses ONTASKUPDATE", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKUPDATE",
      data: { FIELDS_AFTER: { ID: "90002", TITLE: "смена ответственного" } },
    });
    assert.ok(p);
    assert.equal(p!.kind, "ONTASKUPDATE");
    assert.equal(p!.taskId, 90002);
    assert.equal(buildDedupKey(p!), "task:update:90002");
    assert.equal(b24WebhookRejectReason({ event: "ONTASKUPDATE", data: { FIELDS_AFTER: { ID: "1" } } }), null);
  });

  it("parses ONTASKCOMMENTADD", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKCOMMENTADD",
      data: { FIELDS_AFTER: { ID: "55", TASK_ID: "90001" } },
    });
    assert.ok(p);
    assert.equal(p!.commentId, 55);
    assert.equal(p!.viaTaskChat, false);
    assert.equal(buildDedupKey(p!), "comment:90001:55");
  });

  it("parses ONTASKCOMMENTADD for new task card chat message", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKCOMMENTADD",
      data: { FIELDS_AFTER: { ID: "0", TASK_ID: "1057975", MESSAGE_ID: "1458" } },
    });
    assert.ok(p);
    assert.equal(p!.commentId, 1458);
    assert.equal(p!.viaTaskChat, true);
    assert.equal(buildDedupKey(p!), "chatmsg:1057975:1458");
  });

  it("reads MESSAGE_ID from data.PARAMETERS", () => {
    const p = parseB24WebhookBody({
      event: "ONTASKCOMMENTADD",
      data: { PARAMETERS: { TASK_ID: "42", MESSAGE_ID: "77" }, FIELDS_AFTER: { ID: 0 } },
    });
    assert.ok(p);
    assert.equal(p!.taskId, 42);
    assert.equal(p!.commentId, 77);
  });

  it("rejects chat comment without identifiers", () => {
    const body = { event: "ONTASKCOMMENTADD", data: { FIELDS_AFTER: { ID: "0", TASK_ID: "1" } } };
    assert.equal(parseB24WebhookBody(body), null);
    assert.equal(b24WebhookRejectReason(body), "no_comment_id");
  });
});