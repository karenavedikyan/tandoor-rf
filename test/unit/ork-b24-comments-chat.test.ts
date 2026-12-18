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
  });
});