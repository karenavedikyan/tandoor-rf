import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseTelegramWebhookUpdate } from "../../src/tanbot-telegram/update-parse";

describe("parseTelegramWebhookUpdate document", () => {
  it("parses private document before empty text rejection", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 1,
      message: {
        message_id: 9,
        date: 1,
        chat: { id: 100, type: "private" },
        from: { id: 100, is_bot: false },
        document: {
          file_id: "doc-file-id",
          file_name: "invoice.pdf",
          mime_type: "application/pdf",
        },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.parsed.kind, "document");
      assert.equal(parsed.parsed.update.fileId, "doc-file-id");
      assert.equal(parsed.parsed.update.fileName, "invoice.pdf");
    }
  });

  it("parses document caption when present", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 3,
      message: {
        message_id: 11,
        date: 1,
        chat: { id: 102, type: "private" },
        from: { id: 102, is_bot: false },
        caption: "  Подпись к документу  ",
        document: {
          file_id: "doc-with-cap",
          file_name: "scan.pdf",
          mime_type: "application/pdf",
        },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok && parsed.parsed.kind === "document") {
      assert.equal(parsed.parsed.update.caption, "Подпись к документу");
    }
  });

  it("parses photo caption when present", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 4,
      message: {
        message_id: 12,
        date: 1,
        chat: { id: 103, type: "private" },
        from: { id: 103, is_bot: false },
        caption: "Фото с пояснением",
        photo: [{ file_id: "ph1", file_unique_id: "uniq", width: 100, height: 100 }],
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok && parsed.parsed.kind === "photo") {
      assert.equal(parsed.parsed.update.caption, "Фото с пояснением");
    }
  });

  it("parses video caption when present", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 5,
      message: {
        message_id: 13,
        date: 1,
        chat: { id: 104, type: "private" },
        from: { id: 104, is_bot: false },
        caption: "Видео-комментарий",
        video: { file_id: "vid1", mime_type: "video/mp4" },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok && parsed.parsed.kind === "video") {
      assert.equal(parsed.parsed.update.caption, "Видео-комментарий");
    }
  });

  it("photo without caption has null caption", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 6,
      message: {
        message_id: 14,
        date: 1,
        chat: { id: 105, type: "private" },
        from: { id: 105, is_bot: false },
        photo: [{ file_id: "ph2", file_unique_id: "u2", width: 1, height: 1 }],
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok && parsed.parsed.kind === "photo") {
      assert.equal(parsed.parsed.update.caption, null);
    }
  });

  it("still prefers photo array over document when both present", () => {
    const parsed = parseTelegramWebhookUpdate({
      update_id: 2,
      message: {
        message_id: 10,
        date: 1,
        chat: { id: 101, type: "private" },
        from: { id: 101, is_bot: false },
        photo: [{ file_id: "p1", file_unique_id: "u1", width: 1, height: 1 }],
        document: { file_id: "d1", file_name: "x.pdf" },
      },
    });
    assert.equal(parsed.ok, true);
    if (parsed.ok) assert.equal(parsed.parsed.kind, "photo");
  });
});
