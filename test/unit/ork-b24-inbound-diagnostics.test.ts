import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  b24WebhookBodyKeyHints,
  formatB24InboundProcessingError,
  sanitizeInboundLogMessage,
} from "../../src/ork/b24-events/inbound-diagnostics";

describe("ork b24 inbound diagnostics", () => {
  it("lists key names only", () => {
    const hints = b24WebhookBodyKeyHints({
      event: "ONTASKCOMMENTADD",
      auth: { access_token: "secret-value" },
      data: {
        FIELDS_AFTER: { ID: "0", TASK_ID: "1", MESSAGE_ID: "9", POST_MESSAGE: "hidden text" },
      },
    });
    assert.deepEqual(hints.topKeys, ["auth", "data", "event"]);
    assert.deepEqual(hints.dataKeys, ["FIELDS_AFTER"]);
    assert.deepEqual(hints.fieldsAfterKeys, ["ID", "MESSAGE_ID", "POST_MESSAGE", "TASK_ID"]);
  });

  it("redacts tokens, urls and comment-shaped fragments from log messages", () => {
    const raw =
      "fail https://portal.bitrix24.ru/rest/1/abc123def456/ token=deadbeef0123456789deadbeef POST_MESSAGE=секретный";
    const sanitized = sanitizeInboundLogMessage(raw);
    assert.equal(sanitized.includes("deadbeef"), false);
    assert.equal(sanitized.includes("https://"), false);
    assert.equal(sanitized.includes("секретный"), false);
    assert.ok(sanitized.includes("[redacted]"));
  });

  it("formats bitrix transport failures without throwing", () => {
    const formatted = formatB24InboundProcessingError({
      ok: false,
      code: "FORBIDDEN",
      message: "tasks.task.get denied",
      httpStatus: 403,
      retryable: false,
    });
    assert.equal(formatted.bitrixCode, "FORBIDDEN");
    assert.equal(formatted.httpStatus, 403);
  });
});