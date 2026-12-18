import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { Pool } from "pg";
import { fetchB24TaskComment } from "../../src/ork/b24-events/comments";
import { setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import type { Bitrix24AllowedMethod, Bitrix24TransportResult } from "../../src/bitrix24/types";

describe("ork b24 chat comment fetch", () => {
  const db = {} as Pool;

  after(() => {
    setOrkB24TransportForTests(undefined);
  });

  it("loads comment text via im.dialog.messages.get fallback", async () => {
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>): Promise<Bitrix24TransportResult> => {
      if (method === "tasks.task.get") {
        return {
          ok: true,
          result: { task: { ID: "910001", chatId: 555 } },
          next: null,
          total: null,
        };
      }
      if (method === "im.dialog.messages.get") {
        assert.equal(body.CHAT_ID, 555);
        return {
          ok: true,
          result: {
            messages: [
              { id: 1458, author_id: 77002, text: "Чат-комментарий", date: "2026-12-10T12:01:00+03:00" },
            ],
            users: [{ id: 77002, name: "Менеджер" }],
          },
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "METHOD_NOT_ALLOWED", message: method, retryable: false };
    });

    const { comment, failureCode } = await fetchB24TaskComment(
      db,
      {
        taskId: 910001,
        commentId: 1458,
        commentItemId: null,
        messageId: 1458,
        viaTaskChat: true,
      },
      "00000000-0000-4000-8000-000000000001",
    );
    assert.equal(failureCode, null);
    assert.ok(comment);
    assert.equal(comment!.text, "Чат-комментарий");
    assert.equal(comment!.authorB24Id, 77002);
    assert.equal(comment!.attachments.length, 0);
  });

  it("loads chat message attachments from im files envelope", async () => {
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>): Promise<Bitrix24TransportResult> => {
      if (method === "tasks.task.get") {
        return { ok: true, result: { task: { ID: "910001", chatId: 555 } }, next: null, total: null };
      }
      if (method === "im.dialog.messages.get") {
        return {
          ok: true,
          result: {
            messages: [
              {
                id: 9001,
                author_id: 77002,
                text: "С файлом",
                date: "2026-12-10T12:01:00+03:00",
                params: { FILE_ID: ["77", "88"] },
              },
            ],
            users: [{ id: 77002, name: "Менеджер" }],
            files: {
              "77": { id: 77, name: "scan.pdf", size: 239000, type: "application/pdf" },
              "88": { id: 88, name: "pic.png", size: 1200, type: "image/png" },
            },
          },
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "METHOD_NOT_ALLOWED", message: method, retryable: false };
    });

    const { comment } = await fetchB24TaskComment(
      db,
      {
        taskId: 910001,
        commentId: 9001,
        commentItemId: null,
        messageId: 9001,
        viaTaskChat: true,
      },
      "00000000-0000-4000-8000-000000000001",
    );
    assert.ok(comment);
    assert.equal(comment!.attachments.length, 2);
    assert.equal(comment!.attachments[0]!.file_id, "77");
    assert.equal(comment!.attachments[0]!.kind, "document");
    assert.equal(comment!.unresolvedAttachmentCount, 0);
  });

  it("counts unresolved chat attachments when metadata missing", async () => {
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod): Promise<Bitrix24TransportResult> => {
      if (method === "tasks.task.get") {
        return { ok: true, result: { task: { ID: "910001", chatId: 555 } }, next: null, total: null };
      }
      if (method === "im.dialog.messages.get") {
        return {
          ok: true,
          result: {
            messages: [{ id: 9002, author_id: 77002, text: "Битый файл", params: { FILE_ID: "404" } }],
            users: [{ id: 77002, name: "Менеджер" }],
            files: {},
          },
          next: null,
          total: null,
        };
      }
      if (method === "disk.file.get") {
        return { ok: false, code: "NOT_FOUND", message: "missing", retryable: false };
      }
      return { ok: false, code: "METHOD_NOT_ALLOWED", message: method, retryable: false };
    });

    const { comment } = await fetchB24TaskComment(
      db,
      {
        taskId: 910001,
        commentId: 9002,
        commentItemId: null,
        messageId: 9002,
        viaTaskChat: true,
      },
      "00000000-0000-4000-8000-000000000001",
    );
    assert.ok(comment);
    assert.equal(comment!.attachments.length, 0);
    assert.equal(comment!.unresolvedAttachmentCount, 1);
    assert.equal(comment!.unresolvedAttachmentCode, "file_not_in_envelope");
  });
});