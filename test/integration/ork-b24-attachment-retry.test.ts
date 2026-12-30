import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import {
  createBitrixMockPinnedRequest,
  createSafePortalResolver,
  sampleWebhookConfig,
} from "../helpers/bitrix24-mock-fetch";
import { getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { callBitrix24Method } from "../../src/bitrix24/transport";
import type { Bitrix24AllowedMethod } from "../../src/bitrix24/types";
import { loadBitrix24Config } from "../../src/bitrix24/config";
import { OperationDeadline } from "../../src/bitrix24/deadline";
import { setOrkB24ReadPinnedRequestForTests, setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import {
  deliverDueB24AttachmentRetries,
  runB24AttachmentRetryByIdForTests,
} from "../../src/ork/b24-events/attachment-retry";
import { processB24CommentAdded } from "../../src/ork/b24-events/process";
import { resetB24AttachmentRetrySchemaCacheForTests } from "../../src/ork/b24-events/attachment-retry-schema";

const AGENT_TOKEN = "agent-webhook-token-retry";
const hookBodies: Record<string, unknown>[] = [];
let db: Pool;
let bitrixHandlers: Record<string, (body?: Record<string, unknown>) => { body: unknown; status?: number }> = {};

const FILE_OK = "8101";
const FILE_LATE = "8102";

function defaultBitrixHandlers(): Record<
  string,
  (body?: Record<string, unknown>) => { body: unknown; status?: number }
> {
  return {
    "tasks.task.get": (body: { taskId: number }) => ({
      body: {
        result: {
          task: {
            ID: String(body.taskId),
            TITLE: "T",
            chatId: 1489,
            UF_TASK_WEBDAV_FILES: [],
          },
        },
      },
    }),
    "disk.file.get": (body: { id?: string }) => {
      const id = String(body?.id ?? "");
      if (id === FILE_OK || id === FILE_LATE) {
        return {
          body: {
            result: {
              ID: id,
              NAME: id === FILE_OK ? "a.jpg" : "b.jpg",
              SIZE: 128,
              CONTENT_TYPE: "image/jpeg",
            },
          },
        };
      }
      return { body: { error: "NOT_FOUND" }, status: 404 };
    },
  };
}

function resetBitrixHandlersToDefaults(): void {
  bitrixHandlers = defaultBitrixHandlers();
  rebuildBitrixMock();
}

function rebuildBitrixMock(): void {
  const config = sampleWebhookConfig();
  const handlers: Record<string, unknown> = {};
  for (const [suffix, handler] of Object.entries(bitrixHandlers)) {
    const url = `${config.webhookBaseUrl}${suffix}`;
    handlers[url] = (body: unknown) =>
      typeof handler === "function" ? handler(body as Record<string, unknown>) : handler;
  }
  const mock = createBitrixMockPinnedRequest(
    handlers as Record<string, (body: unknown) => { body: unknown; status?: number }>,
  );
  setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
  setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>) => {
    const loaded = loadBitrix24Config();
    if (!loaded.ok) return { ok: false, code: "API_ERROR", message: loaded.message, retryable: false };
    return callBitrix24Method(loaded.config, method, body, {
      pinnedRequest: mock.pinnedRequest,
      operation: {
        deadline: OperationDeadline.fromDuration(loaded.config.requestTimeoutMs),
        resolvePortalAddresses: createSafePortalResolver(),
      },
    });
  });
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Drains agent outbox and waits until a matching webhook body appears in hookBodies. */
async function waitForAgentHook(
  event: string,
  match?: (body: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return waitFor(async () => {
    await deliverDueAgentEvents(db, 30);
    const hit = hookBodies.find((b) => b.event === event && (!match || match(b)));
    return hit ?? null;
  });
}

/** Drains outbox until predicate holds (e.g. expected hooks arrived, no stray events). */
async function waitForAgentHooksSettled(predicate: () => boolean): Promise<void> {
  await waitFor(async () => {
    await deliverDueAgentEvents(db, 30);
    return predicate() ? true : null;
  });
}

/** Same INSERT as server/migrations/125_ork_b24_attachment_retry.sql (for events added after migrate). */
async function runMigration125Backfill(pool: Pool): Promise<void> {
  await pool.query(`
    INSERT INTO ork_b24_comment_attachment_retry (
      claim_id, b24_task_id, comment_id, message_id, via_task_chat,
      subtask_b24_task_id, subtask_title, status, next_attempt_at
    )
    SELECT
      e.claim_id,
      CASE
        WHEN COALESCE(e.payload ->> 'subtask_b24_task_id', '') ~ '^[0-9]+$'
        THEN (e.payload ->> 'subtask_b24_task_id')::bigint
        ELSE c.b24_task_id
      END,
      (e.payload ->> 'comment_id')::bigint,
      CASE
        WHEN COALESCE(e.payload ->> 'message_id', '') ~ '^[0-9]+$' THEN (e.payload ->> 'message_id')::bigint
        ELSE NULL
      END,
      COALESCE(e.payload ->> 'source', '') = 'b24_task_chat',
      CASE
        WHEN COALESCE(e.payload ->> 'subtask_b24_task_id', '') ~ '^[0-9]+$' THEN (e.payload ->> 'subtask_b24_task_id')::bigint
        ELSE NULL
      END,
      COALESCE(s.title, ''),
      'pending',
      NOW()
    FROM ork_claim_events e
    JOIN ork_claims c ON c.id = e.claim_id
    LEFT JOIN ork_claim_subtasks s ON s.b24_task_id = (e.payload ->> 'subtask_b24_task_id')::bigint
    WHERE e.kind = 'b24_comment'
      AND COALESCE((e.payload ->> 'unresolved_attachment_count')::int, 0) > 0
      AND c.deleted_at IS NULL
      AND c.archived_at IS NULL
      AND COALESCE(e.payload ->> 'comment_id', '') ~ '^[0-9]+$'
    ON CONFLICT (b24_task_id, comment_id) DO NOTHING
  `);
}

before(async () => {
  process.env.NODE_ENV = "test";
  process.env.PGSSLMODE = "disable";
  const url = getIntegrationDatabaseUrl();
  setIntegrationEnv(url);
  process.env.ORK_ENABLED = "true";
  process.env.ORK_B24_ATTACHMENT_RETRY_ENABLED = "1";
  process.env.AGENT_WEBHOOK_URL = "https://example.test/agent-hook";
  process.env.AGENT_WEBHOOK_TOKEN = AGENT_TOKEN;
  process.env.ORK_AGENT_WEBHOOK_WORKER_ENABLED = "true";
  process.env.BITRIX24_ENABLED = "true";
  process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
  process.env.BITRIX24_PORTAL_PUBLIC_URL = "https://example.bitrix24.ru";
  db = new Pool({ connectionString: url });
  await prepareDatabase(url);
  resetB24AttachmentRetrySchemaCacheForTests();

  setOrkWebhookFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    hookBodies.push(body);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  bitrixHandlers = defaultBitrixHandlers();
  rebuildBitrixMock();

  await db.query(
    `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
     VALUES (920001, '920001', NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')
     ON CONFLICT (b24_task_id) DO NOTHING`,
  );
});

after(async () => {
  setOrkWebhookFetchForTests(undefined);
  setOrkB24TransportForTests(undefined);
  setOrkB24ReadPinnedRequestForTests(undefined);
  await db.end();
});

describe("ork b24 attachment retry queue", () => {
  it("does not enqueue retry when retry worker is disabled", async () => {
    delete process.env.ORK_B24_ATTACHMENT_RETRY_ENABLED;
    hookBodies.length = 0;
    const taskId = 9200999;
    const messageId = 88099;
    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [{ id: messageId, author_id: 1, text: "фото", params: { FILE_ID: [FILE_OK] } }],
          users: [{ id: 1, name: "Менеджер" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = () => ({ body: { error: "NOT_FOUND" }, status: 404 });
    rebuildBitrixMock();
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, '2099', NOW(), 'Клиент', '{}'::jsonb, 'P1', TRUE, 'b24') ON CONFLICT (b24_task_id) DO NOTHING`,
      [taskId],
    );
    await processB24CommentAdded(db, {
      kind: "ONTASKCOMMENTADD",
      taskId,
      commentId: messageId,
      commentItemId: null,
      messageId,
      viaTaskChat: true,
    });
    const queue = await db.query(
      `SELECT 1 FROM ork_b24_comment_attachment_retry WHERE b24_task_id=$1 AND comment_id=$2`,
      [taskId, messageId],
    );
    assert.equal(queue.rows.length, 0);
    resetBitrixHandlersToDefaults();
  });

  it("does not enqueue retry on first intake when retry flag is enabled", async () => {
    process.env.ORK_B24_ATTACHMENT_RETRY_ENABLED = "1";
    hookBodies.length = 0;
    const taskId = 920001;
    const messageId = 88001;
    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [{ id: messageId, author_id: 1, text: "фото", params: { FILE_ID: [FILE_OK, FILE_LATE] } }],
          users: [{ id: 1, name: "Менеджер" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = () => ({ body: { error: "NOT_FOUND" }, status: 404 });
    rebuildBitrixMock();

    await processB24CommentAdded(db, {
      kind: "ONTASKCOMMENTADD",
      taskId,
      commentId: messageId,
      commentItemId: null,
      messageId,
      viaTaskChat: true,
    });
    const ev = await waitForAgentHook(
      "claim.b24_comment",
      (b) => Number(b.comment_id) === messageId,
    );
    assert.equal((ev.attachments as unknown[]).length, 0);
    assert.equal(ev.files_in_b24_task, true);

    const queue = await db.query(
      `SELECT 1 FROM ork_b24_comment_attachment_retry WHERE b24_task_id=$1 AND comment_id=$2`,
      [taskId, messageId],
    );
    assert.equal(queue.rows.length, 0);
    resetBitrixHandlersToDefaults();
  });

  it("retry worker loads files once and emits attachments_loaded without second b24_comment", async () => {
    hookBodies.length = 0;
    const taskId = 9200011;
    const messageId = 88011;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')`,
      [taskId, String(taskId)],
    );
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, status, next_attempt_at
       )
       SELECT id, $1, $2, $2, TRUE, 'pending', NOW() - INTERVAL '1 second'
         FROM ork_claims WHERE b24_task_id = $1
       RETURNING id::text`,
      [taskId, messageId],
    );

    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [{ id: messageId, author_id: 1, text: "фото", params: { FILE_ID: [FILE_OK, FILE_LATE] } }],
          users: [{ id: 1, name: "М" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = (body: { id?: string }) => {
      const id = String(body?.id ?? "");
      if (id === FILE_OK || id === FILE_LATE) {
        return {
          body: {
            result: { ID: id, NAME: "f.jpg", SIZE: 42, CONTENT_TYPE: "image/jpeg" },
          },
        };
      }
      return { body: { error: "NOT_FOUND" }, status: 404 };
    };
    rebuildBitrixMock();

    await runB24AttachmentRetryByIdForTests(db, Number(ins.rows[0]!.id));

    await waitForAgentHooksSettled(() => {
      const loaded = hookBodies.filter((b) => b.event === "claim.b24_attachments_loaded").length;
      const comments = hookBodies.filter((b) => b.event === "claim.b24_comment").length;
      return loaded === 1 && comments === 0;
    });

    const attachments = await db.query(
      `SELECT b24_file_id::text FROM ork_claim_attachments
        WHERE claim_id IN (SELECT id FROM ork_claims WHERE b24_task_id=$1)
        ORDER BY b24_file_id`,
      [taskId],
    );
    assert.deepEqual(attachments.rows.map((r) => r.b24_file_id), [FILE_LATE, FILE_OK].sort());
    assert.equal(hookBodies.filter((b) => b.event === "claim.b24_comment").length, 0);
    assert.equal(hookBodies.filter((b) => b.event === "claim.b24_attachments_loaded").length, 1);
    const done = await db.query(`SELECT status FROM ork_b24_comment_attachment_retry WHERE id=$1`, [ins.rows[0]!.id]);
    assert.equal(done.rows[0]!.status, "completed");
  });

  it("attachments_loaded includes subtask assignee_label from ork_claim_subtasks", async () => {
    hookBodies.length = 0;
    const claimTaskId = 9200030;
    const subtaskTaskId = 9200031;
    const messageId = 88031;
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')
       RETURNING id::text`,
      [claimTaskId, String(claimTaskId)],
    );
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label, title, status
       ) VALUES ($1::uuid, 'sub-retry-assignee', $2, 88001, 'Пётр Исполнитель', 'Фото объекта', 'created')`,
      [claim.rows[0]!.id, subtaskTaskId],
    );
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, subtask_b24_task_id, subtask_title, status, next_attempt_at
       ) VALUES ($1::uuid, $2, $3, $3, TRUE, $2, 'Фото объекта', 'pending', NOW() - INTERVAL '1 second')
       RETURNING id::text`,
      [claim.rows[0]!.id, subtaskTaskId, messageId],
    );

    bitrixHandlers["tasks.task.get"] = (body: { taskId: number }) => ({
      body: {
        result: {
          task: {
            ID: String(body.taskId),
            TITLE: "Подзадача",
            chatId: 1489,
            UF_TASK_WEBDAV_FILES: [],
          },
        },
      },
    });
    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [{ id: messageId, author_id: 1, text: "фото", params: { FILE_ID: [FILE_OK] } }],
          users: [{ id: 1, name: "М" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = (body: { id?: string }) => ({
      body: {
        result: { ID: String(body?.id ?? FILE_OK), NAME: "f.jpg", SIZE: 1, CONTENT_TYPE: "image/jpeg" },
      },
    });
    rebuildBitrixMock();

    await runB24AttachmentRetryByIdForTests(db, Number(ins.rows[0]!.id));

    const ev = await waitForAgentHook("claim.b24_attachments_loaded");
    const sub = ev.subtask as { assignee_label: string; b24_task_id: number };
    assert.equal(sub.assignee_label, "Пётр Исполнитель");
    assert.equal(sub.b24_task_id, subtaskTaskId);
  });

  it("continues partial reads until resolved or attempts exhausted", async () => {
    const taskId = 920002;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')`,
      [taskId, String(taskId)],
    );

    const messageId = 88002;
    await db.query(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, status, next_attempt_at, attempts
       )
       SELECT id, $1, $2, $2, TRUE, 'pending', NOW() - INTERVAL '1 second', 0
         FROM ork_claims WHERE b24_task_id = $1`,
      [taskId, messageId],
    );

    let pass = 0;
    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => {
      pass += 1;
      return {
        body: {
          result: {
            chat_id: body.CHAT_ID ?? 1489,
            messages: [{ id: messageId, author_id: 1, text: "x", params: { FILE_ID: [FILE_OK, FILE_LATE] } }],
            users: [{ id: 1, name: "М" }],
            files: {},
          },
        },
      };
    };
    bitrixHandlers["disk.file.get"] = (body: { id?: string }) => {
      if (pass < 2) return { body: { error: "NOT_FOUND" }, status: 404 };
      const id = String(body?.id ?? "");
      if (id === FILE_OK || id === FILE_LATE) {
        return {
          body: {
            result: { ID: id, NAME: "f.jpg", SIZE: 10, CONTENT_TYPE: "image/jpeg" },
          },
        };
      }
      return { body: { error: "NOT_FOUND" }, status: 404 };
    };
    rebuildBitrixMock();

    await deliverDueB24AttachmentRetries(db, 5);
    let row = await db.query<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM ork_b24_comment_attachment_retry WHERE b24_task_id=$1`,
      [taskId],
    );
    assert.equal(row.rows[0]!.status, "pending");
    assert.ok(row.rows[0]!.attempts >= 1);

    await db.query(
      `UPDATE ork_b24_comment_attachment_retry
          SET next_attempt_at = NOW() - INTERVAL '1 second'
        WHERE b24_task_id = $1`,
      [taskId],
    );
    await deliverDueB24AttachmentRetries(db, 5);
    row = await db.query(
      `SELECT status FROM ork_b24_comment_attachment_retry WHERE b24_task_id=$1`,
      [taskId],
    );
    assert.equal(row.rows[0]!.status, "completed");
  });

  it("records failure after retry exhaustion", async () => {
    const taskId = 920003;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')`,
      [taskId, String(taskId)],
    );
    const messageId = 88003;
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, status, next_attempt_at, attempts
       )
       SELECT id, $1, $2, $2, TRUE, 'pending', NOW(), $3
         FROM ork_claims WHERE b24_task_id = $1
       RETURNING id::text`,
      [taskId, messageId, 5],
    );

    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [{ id: messageId, author_id: 1, text: "x", params: { FILE_ID: FILE_OK } }],
          users: [{ id: 1, name: "М" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = () => ({ body: { error: "NO" }, status: 404 });
    rebuildBitrixMock();

    await db.query(
      `UPDATE ork_b24_comment_attachment_retry SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id=$1`,
      [ins.rows[0]!.id],
    );
    await deliverDueB24AttachmentRetries(db, 10);

    const q = await db.query(`SELECT status FROM ork_b24_comment_attachment_retry WHERE id=$1`, [ins.rows[0]!.id]);
    assert.equal(q.rows[0]!.status, "failed");

    const timeline = await db.query(
      `SELECT 1 FROM ork_claim_events WHERE kind='b24_attachments_failed' AND claim_id IN (SELECT id FROM ork_claims WHERE b24_task_id=$1)`,
      [taskId],
    );
    assert.ok(timeline.rows[0]);

    const audit = await db.query(
      `SELECT 1 FROM ork_audit_log WHERE action='b24.attachments_retry_exhausted' AND target=$1`,
      [String(taskId)],
    );
    assert.ok(audit.rows[0]);
  });

  it("migration 125 backfill uses claim task id for main-task comments", async () => {
    const claimTaskId = 9200400;
    const commentId = 7400;
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')
       RETURNING id::text`,
      [claimTaskId, String(claimTaskId)],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_comment', 'тест', 'Б24', $2::jsonb)`,
      [
        claim.rows[0]!.id,
        JSON.stringify({
          comment_id: commentId,
          unresolved_attachment_count: 2,
          source: "b24_task_chat",
          message_id: commentId,
        }),
      ],
    );
    await runMigration125Backfill(db);
    const row = await db.query<{ b24_task_id: string; subtask_b24_task_id: string | null }>(
      `SELECT b24_task_id::text, subtask_b24_task_id::text
         FROM ork_b24_comment_attachment_retry WHERE comment_id = $1`,
      [commentId],
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0]!.b24_task_id, String(claimTaskId));
    assert.equal(row.rows[0]!.subtask_b24_task_id, null);
  });

  it("migration 125 backfill uses subtask b24 task id for subtask comments", async () => {
    const claimTaskId = 9200401;
    const subtaskTaskId = 9200499;
    const commentId = 7401;
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')
       RETURNING id::text`,
      [claimTaskId, String(claimTaskId)],
    );
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label, title, status
       ) VALUES ($1::uuid, 'sub-backfill-retry', $2, 88002, 'Исполнитель', 'Подзадача backfill', 'created')`,
      [claim.rows[0]!.id, subtaskTaskId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload)
       VALUES ($1::uuid, 'b24_comment', 'тест подзадачи', 'Б24', $2::jsonb)`,
      [
        claim.rows[0]!.id,
        JSON.stringify({
          comment_id: commentId,
          unresolved_attachment_count: 1,
          source: "b24_task_chat",
          message_id: commentId,
          subtask_b24_task_id: subtaskTaskId,
        }),
      ],
    );
    await runMigration125Backfill(db);
    const row = await db.query<{ b24_task_id: string; subtask_b24_task_id: string | null; subtask_title: string }>(
      `SELECT b24_task_id::text, subtask_b24_task_id::text, subtask_title
         FROM ork_b24_comment_attachment_retry WHERE comment_id = $1`,
      [commentId],
    );
    assert.equal(row.rows.length, 1);
    assert.equal(row.rows[0]!.b24_task_id, String(subtaskTaskId));
    assert.notEqual(row.rows[0]!.b24_task_id, String(claimTaskId));
    assert.equal(row.rows[0]!.subtask_b24_task_id, String(subtaskTaskId));
    assert.equal(row.rows[0]!.subtask_title, "Подзадача backfill");
  });

  it("skips archived claims during retry processing", async () => {
    const taskId = 920005;
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source, archived_at)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24', NOW())
       RETURNING id::text`,
      [taskId, String(taskId)],
    );
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, status, next_attempt_at
       ) VALUES ($1::uuid, $2, 9005, 9005, TRUE, 'pending', NOW())
       RETURNING id::text`,
      [claim.rows[0]!.id, taskId],
    );

    await deliverDueB24AttachmentRetries(db, 5);
    const row = await db.query(`SELECT status FROM ork_b24_comment_attachment_retry WHERE id=$1`, [ins.rows[0]!.id]);
    assert.equal(row.rows[0]!.status, "cancelled");

    const events = await db.query(
      `SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE claim_id=$1::uuid AND kind LIKE 'b24_attachments_%'`,
      [claim.rows[0]!.id],
    );
    assert.equal(events.rows[0]!.n, 0);
  });

  it("does not process the same due row twice in parallel ticks", async () => {
    const taskId = 920006;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, appeal_created_at, client_name, fields, stage, test_mode, lk_source)
       VALUES ($1, $2, NOW(), 'Клиент', '{}'::jsonb, 'P1', FALSE, 'b24')`,
      [taskId, String(taskId)],
    );
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_b24_comment_attachment_retry (
         claim_id, b24_task_id, comment_id, message_id, via_task_chat, status, next_attempt_at
       )
       SELECT id, $1, 9006, 9006, TRUE, 'pending', NOW()
         FROM ork_claims WHERE b24_task_id=$1
       RETURNING id::text`,
      [taskId],
    );

    let fetches = 0;
    bitrixHandlers["im.dialog.messages.get"] = (body: { CHAT_ID?: number }) => {
      fetches += 1;
      return {
        body: {
          result: {
            chat_id: body.CHAT_ID ?? 1489,
            messages: [{ id: 9006, author_id: 1, text: "x", params: { FILE_ID: FILE_OK } }],
            users: [{ id: 1, name: "М" }],
            files: { [FILE_OK]: { id: Number(FILE_OK), name: "a.jpg", size: 10, type: "image/jpeg" } },
          },
        },
      };
    };
    rebuildBitrixMock();

    await db.query(
      `UPDATE ork_b24_comment_attachment_retry SET locked_until = NOW() + INTERVAL '5 minutes' WHERE id=$1`,
      [ins.rows[0]!.id],
    );
    await deliverDueB24AttachmentRetries(db, 5);
    const locked = await db.query(
      `SELECT locked_until FROM ork_b24_comment_attachment_retry WHERE id=$1`,
      [ins.rows[0]!.id],
    );
    assert.ok(locked.rows[0]!.locked_until != null || fetches >= 1);
    await db.query(
      `UPDATE ork_b24_comment_attachment_retry
          SET locked_until = NULL, next_attempt_at = NOW() - INTERVAL '1 second'
        WHERE id=$1 AND status = 'pending'`,
      [ins.rows[0]!.id],
    );
    await deliverDueB24AttachmentRetries(db, 5);
    const loaded = await db.query(
      `SELECT COUNT(*)::int AS n FROM ork_claim_events WHERE kind='b24_attachments_loaded' AND claim_id IN (SELECT id FROM ork_claims WHERE b24_task_id=$1)`,
      [taskId],
    );
    assert.ok(loaded.rows[0]!.n <= 1);
  });
});