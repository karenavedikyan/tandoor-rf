import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import {
  createBitrixMockPinnedRequest,
  createSafePortalResolver,
  sampleWebhookConfig,
} from "../helpers/bitrix24-mock-fetch";
import { setOrkB24ReadPinnedRequestForTests, setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { loadBitrix24Config } from "../../src/bitrix24/config";
import type { Bitrix24AllowedMethod } from "../../src/bitrix24/types";
import { processB24CommentAdded } from "../../src/ork/b24-events/process";
import { callBitrix24Method } from "../../src/bitrix24/transport";
import { OperationDeadline } from "../../src/bitrix24/deadline";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const B24_EVENTS_SECRET = "ork-b24-events-secret-test-01";
const COORD_B24_ID = 88000;
async function ensureCoordinatorAgent(pool: Pool, b24UserId: number): Promise<void> {
  await pool.query(
    `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, b24_user_id, b24_user_name)
     VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE, $1, 'Координатор')
     ON CONFLICT (code) DO UPDATE SET
       b24_user_id = EXCLUDED.b24_user_id,
       active = TRUE`,
    [b24UserId],
  );
}
const AGENT_TOKEN = "agent-webhook-token-123";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);
const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0xff, 0x00, 0x0a]);

const hookBodies: Record<string, unknown>[] = [];
let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};
let bitrixHandlers: Record<string, unknown> = {};

/** Fails only tasks.task.get for this task id (other Bitrix methods unaffected). */
let bitrixFailForTaskId: number | null = null;
let bitrixFailRemaining = 0;
let bitrixFailPermanent = false;
const taskGetCalls = new Map<number, number>();
let diskAttachedObjectGetCalls = 0;

function armTaskGetFailure(taskId: number, mode: "permanent" | number): void {
  bitrixFailForTaskId = taskId;
  if (mode === "permanent") {
    bitrixFailPermanent = true;
    bitrixFailRemaining = 0;
    return;
  }
  bitrixFailPermanent = false;
  bitrixFailRemaining = mode;
}

async function assertReadFailedCount(taskId: number, expected: number): Promise<void> {
  const row = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action = 'b24.read_failed' AND target = $1`,
    [String(taskId)],
  );
  assert.equal(row.rows[0]!.n, String(expected));
}

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitForB24InboundAccepted(taskId: number): Promise<void> {
  await waitFor(async () => {
    const r = await db.query(
      `SELECT 1 FROM ork_audit_log WHERE action = 'b24.events.accepted' AND target = $1`,
      [String(taskId)],
    );
    return r.rows[0] ? true : null;
  }, 15000);
}

async function waitForInboundWorkSettled(taskId: number): Promise<void> {
  const taskKey = String(taskId);
  let stableTicks = 0;
  let previous = "";
  const deadline = Date.now() + 15000;
  while (stableTicks < 5) {
    await new Promise((r) => setTimeout(r, 30));
    const snap = JSON.stringify({
      claims: (await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]))
        .rows[0]!.n,
      review: (await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_b24_review_queue WHERE b24_task_id=$1`,
        [taskId],
      )).rows[0]!.n,
      admin: (await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM admin_tasks WHERE kind='ork_review' AND dedupe_key=$1`,
        [taskKey],
      )).rows[0]!.n,
      gets: taskGetCalls.get(taskId) ?? 0,
      failed: (await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action='b24.events.failed' AND target=$1`,
        [taskKey],
      )).rows[0]!.n,
      draft: (await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action='b24.claim_draft_created' AND target=$1`,
        [taskKey],
      )).rows[0]!.n,
      readFail: (await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action='b24.read_failed' AND target=$1`,
        [taskKey],
      )).rows[0]!.n,
    });
    if (snap === previous) stableTicks += 1;
    else {
      stableTicks = 0;
      previous = snap;
    }
    if (Date.now() > deadline) throw new Error(`waitForInboundWorkSettled timeout task=${taskId}`);
  }
}

async function waitForB24InboundDone(
  taskId: number,
  options: { expectTaskGet?: boolean } = {},
): Promise<void> {
  await waitForB24InboundAccepted(taskId);
  if (options.expectTaskGet ?? true) {
    await waitFor(async () => ((taskGetCalls.get(taskId) ?? 0) >= 1 ? true : null), 15000);
  }
  await waitForInboundWorkSettled(taskId);
}

async function waitForInboundSettled(taskId: number, options?: { expectTaskGet?: boolean }): Promise<void> {
  await waitForB24InboundDone(taskId, options);
}

function resetBitrixFailState(): void {
  bitrixFailForTaskId = null;
  bitrixFailRemaining = 0;
  bitrixFailPermanent = false;
}

function defaultCommentListHandler() {
  return {
    body: {
      result: [
        {
          ID: "101",
          AUTHOR_ID: "77002",
          AUTHOR_NAME: "Менеджер",
          POST_MESSAGE: "Комментарий с файлом",
          UF_FORUM_MESSAGE_DOC: ["att-1"],
        },
      ],
    },
  };
}

function resetBitrixHandlersToDefaults(): void {
  bitrixHandlers = {
    "tasks.task.get": (body: { taskId: number }) => ({
      body: {
        result: {
          task: {
            ID: String(body.taskId),
            TITLE: globalThis.__testTaskTitle ?? "претензия тест",
            DESCRIPTION: "Текст задачи из Б24: петли скрипят после монтажа.",
            RESPONSIBLE_ID: String(globalThis.__testResponsible ?? COORD_B24_ID),
            CREATED_DATE: "2026-12-10T12:00:00+03:00",
            ...globalThis.__testParticipants,
            chatId: 1489,
          },
        },
      },
    }),
    "im.dialog.messages.get": (body: { CHAT_ID?: number }) => ({
      body: {
        result: {
          chat_id: body.CHAT_ID ?? 1489,
          messages: [
            {
              id: 5001,
              author_id: 77002,
              text: "Комментарий из чата задачи",
              date: "2026-12-10T12:05:00+03:00",
            },
          ],
          users: [{ id: 77002, name: "Менеджер" }],
        },
      },
    }),
    "task.commentitem.getlist": defaultCommentListHandler,
    "disk.attachedObject.get": () => ({
      body: { result: { OBJECT_ID: "file-obj-1" } },
    }),
    "disk.file.get": (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id === "file-obj-1" ? "5001" : body.id,
          NAME: "note.txt",
          SIZE: "12",
          CONTENT_TYPE: "text/plain",
          DOWNLOAD_URL: "https://example.bitrix24.ru/disk/download/1",
        },
      },
    }),
  };
  rebuildBitrixMock();
}

function webhookUrl(secret: string) {
  return `/api/ork/b24/events/${secret}`;
}

function b24Post(secret: string, body: Record<string, string>) {
  return request(app).post(webhookUrl(secret)).type("form").send(body);
}

async function flushAgentWebhook() {
  await deliverDueAgentEvents(db);
}

async function login(email: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  const setCookie = res.headers["set-cookie"];
  const cookie = Array.isArray(setCookie) ? setCookie[0]?.split(";")[0] : setCookie?.split(";")[0];
  cookies[email] = cookie!;
}

function rebuildBitrixMock() {
  const config = sampleWebhookConfig();
  const handlers: Record<string, unknown> = {};
  for (const [suffix, handler] of Object.entries(bitrixHandlers)) {
    const url = suffix.startsWith("http") ? suffix : `${config.webhookBaseUrl}${suffix}`;
    handlers[url] = (body: unknown) => {
      if (url.endsWith("tasks.task.get")) {
        const taskId = Number((body as { taskId?: number }).taskId);
        if (Number.isFinite(taskId)) {
          taskGetCalls.set(taskId, (taskGetCalls.get(taskId) ?? 0) + 1);
        }
        if (bitrixFailForTaskId !== null && taskId === bitrixFailForTaskId) {
          if (bitrixFailPermanent || bitrixFailRemaining > 0) {
            if (!bitrixFailPermanent) bitrixFailRemaining -= 1;
            return { status: 503, body: { error: "QUERY_LIMIT_EXCEEDED" } };
          }
        }
      }
      if (url.includes("disk.attachedObject.get")) {
        diskAttachedObjectGetCalls += 1;
      }
      if (typeof handler === "function") return (handler as (b: unknown) => unknown)(body);
      return handler;
    };
  }
  const mock = createBitrixMockPinnedRequest(handlers as never);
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

async function mergeClaimB24FileIds(taskId: number, fileIds: string[]): Promise<void> {
  const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
  const claimId = claim.rows[0]?.id;
  if (!claimId) return;
  const existingRow = await db.query<{ payload: { attachment_file_ids?: string[] } | null }>(
    `SELECT payload FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='b24_comment' LIMIT 1`,
    [claimId],
  );
  const existing = existingRow.rows[0]?.payload?.attachment_file_ids ?? [];
  const merged = [...new Set([...existing, ...fileIds])];
  await db.query(
    `UPDATE ork_claim_events
     SET payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{attachment_file_ids}', $2::jsonb, true)
     WHERE claim_id = $1::uuid AND kind = 'b24_comment'`,
    [claimId, JSON.stringify(merged)],
  );
}

async function getClaimFileBytes(taskId: number, fileId: string): Promise<{ status: number; body: Buffer }> {
  const res = await request(app)
    .get(`/api/ork/v1/claims/${taskId}/b24-files/${fileId}`)
    .set("Authorization", `Bearer ${AGENT_KEY}`)
    .buffer(true)
    .parse((response, cb) => {
      const chunks: Buffer[] = [];
      response.on("data", (c: Buffer) => chunks.push(c));
      response.on("end", () => cb(null, Buffer.concat(chunks)));
    });
  return { status: res.status, body: res.body as Buffer };
}

describe("ork b24 events integration", { concurrency: false }, () => {
  before(async () => {
    process.env.NODE_ENV = "test";
    process.env.PGSSLMODE = "disable";
    db = new Pool({ connectionString: getIntegrationDatabaseUrl(), max: 4 });
    await prepareDatabase(getIntegrationDatabaseUrl());
    setIntegrationEnv(getIntegrationDatabaseUrl(), ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.AGENT_WEBHOOK_URL = "http://127.0.0.1:9/hook";
    process.env.AGENT_WEBHOOK_TOKEN = AGENT_TOKEN;
    process.env.ORK_B24_EVENTS_SECRET = B24_EVENTS_SECRET;
    process.env.BITRIX24_ENABLED = "true";
    process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
    process.env.BITRIX24_PORTAL_PUBLIC_URL = "https://example.bitrix24.ru";
    resetPoolForTests();
    setOrkWebhookFetchForTests(async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: 200 });
    });

    const staffUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "ork-staff@test.local",
      password: PASSWORD,
      fullName: "ОРК Исполнитель",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 77001, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id=77001, active=TRUE`,
      [staffUser.id],
    );
    const orkUser = await createTestUser({
      databaseUrl: getIntegrationDatabaseUrl(),
      email: "ork-b24@test.local",
      password: PASSWORD,
      fullName: "Админ ОРК",
      role: "admin",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 77011, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id=77011, active=TRUE`,
      [orkUser.id],
    );
    await db.query(
      `UPDATE ork_settings SET agent_b24_user_id = $1, global_test_mode = TRUE, executor = 'agents' WHERE id = 1`,
      [COORD_B24_ID],
    );
    await ensureCoordinatorAgent(db, COORD_B24_ID);

    resetBitrixHandlersToDefaults();

    const { createApp } = await import("../../src/server");
    app = createApp();
    await login("ork-b24@test.local");
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    setOrkB24TransportForTests(undefined);
    setOrkB24ReadPinnedRequestForTests(undefined);
    resetPoolForTests();
    await db.end();
  });

  it("rejects wrong webhook secret with 404", async () => {
    const r = await b24Post("wrong-secret-value-xx", { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": "1" });
    assert.equal(r.status, 404);
  });

  it("rejects disallowed Bitrix write method", async () => {
    const config = sampleWebhookConfig();
    const { pinnedRequest } = createBitrixMockPinnedRequest({});
    const result = await callBitrix24Method(config, "task.commentitem.add" as "user.get", {}, {
      pinnedRequest,
      operation: { deadline: OperationDeadline.fromDuration(5000), resolvePortalAddresses: createSafePortalResolver() },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "METHOD_NOT_ALLOWED");
  });

  it("creates claim and claim.created when responsible is coordinator", async () => {
    hookBodies.length = 0;
    globalThis.__testTaskTitle = "задача координатора";
    globalThis.__testResponsible = COORD_B24_ID;
    const taskId = 910001;
    const r = await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKADD",
      "data[FIELDS_AFTER][ID]": String(taskId),
    });
    assert.equal(r.status, 200);
    const claim = await waitFor(async () => {
      const row = await db.query<{ id: string; stage: string; current_agent_code: string }>(
        `SELECT id::text, stage, current_agent_code FROM ork_claims WHERE b24_task_id=$1`,
        [taskId],
      );
      return row.rows[0] ?? null;
    });
    assert.equal(claim.stage, "P1");
    assert.equal(claim.current_agent_code, "coordinator");
    await flushAgentWebhook();
    const ev = hookBodies.find((b) => b.event === "claim.created");
    assert.ok(ev);
    assert.equal(ev!.source, "b24");
    assert.equal(ev!.test_mode, true);
    assert.equal(ev!.claim_b24_task_id, taskId);
    const card = await request(app)
      .get(`/api/ork/v1/claims/${taskId}`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(card.status, 200);
    assert.equal(card.body.b24_task_description, ev!.description);
    assert.ok(card.body.b24_task_description);
  });

  it("deduplicates repeated ONTASKADD", async () => {
    const taskId = 910001;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitFor(async () => {
      const cnt = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return cnt.rows[0]!.n === "1" ? true : null;
    });
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForInboundSettled(taskId);
    const cnt = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(cnt.rows[0]!.n, "1", "повторный ONTASKADD не создаёт вторую карточку");
    const dedup = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_b24_inbound_dedup WHERE b24_task_id=$1`,
      [taskId],
    );
    assert.equal(dedup.rows[0]!.n, "1");
  });

  it("ONTASKADD with staff претенз creates neither claim nor review nor admin task", async () => {
    hookBodies.length = 0;
    globalThis.__testTaskTitle = "претензия на дверь";
    globalThis.__testResponsible = 77001;
    const taskId = 910002;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId);
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(claim.rows.length, 0);
    const review = await db.query(`SELECT 1 FROM ork_b24_review_queue WHERE b24_task_id=$1`, [taskId]);
    assert.equal(review.rows.length, 0);
    const adminTask = await db.query(`SELECT 1 FROM admin_tasks WHERE kind='ork_review' AND dedupe_key=$1`, [String(taskId)]);
    assert.equal(adminTask.rows.length, 0);
    assert.equal(hookBodies.some((b) => b.event === "claim.created"), false);
  });

  it("ONTASKADD without coordinator binding is a no-op", async () => {
    await db.query(`UPDATE ork_agents SET b24_user_id = NULL WHERE code = 'coordinator'`);
    hookBodies.length = 0;
    globalThis.__testResponsible = COORD_B24_ID;
    const taskId = 910003;
    const r = await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    assert.equal(r.status, 200);
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(claim.rows.length, 0);
    await ensureCoordinatorAgent(db, COORD_B24_ID);
  });

  it("emits claim.b24_comment with attachments", async () => {
    hookBodies.length = 0;
    const taskId = 910001;
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "101",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
    });
    await waitFor(async () => {
      const row = await db.query(`SELECT 1 FROM ork_claim_events e
        JOIN ork_claims c ON c.id=e.claim_id WHERE c.b24_task_id=$1 AND e.kind='b24_comment'`, [taskId]);
      return row.rows[0] ? true : null;
    });
    await flushAgentWebhook();
    const ev = hookBodies.find((b) => b.event === "claim.b24_comment");
    assert.ok(ev);
    assert.equal(ev!.comment_id, 101);
    assert.ok(Array.isArray(ev!.attachments));
    assert.equal((ev!.attachments as unknown[]).length, 1);
    assert.equal(ev!.test_mode, true);
  });

  it("emits claim.b24_comment for new task card chat MESSAGE_ID", async () => {
    hookBodies.length = 0;
    const taskId = 910001;
    const messageId = 5001;
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "0",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
      "data[FIELDS_AFTER][MESSAGE_ID]": String(messageId),
    });
    await waitFor(async () => {
      const row = await db.query(
        `SELECT 1 FROM ork_claim_events e
         JOIN ork_claims c ON c.id=e.claim_id
         WHERE c.b24_task_id=$1 AND e.kind='b24_comment'
           AND COALESCE((e.payload->>'comment_id')::bigint, 0) = $2`,
        [taskId, messageId],
      );
      return row.rows[0] ? true : null;
    });
    await flushAgentWebhook();
    const ev = hookBodies.find((b) => b.event === "claim.b24_comment" && b.comment_id === messageId);
    assert.ok(ev);
    assert.equal(ev!.comment_id, messageId);
  });

  it("emits claim.b24_comment for chat message with single file attachment", async () => {
    hookBodies.length = 0;
    const taskId = 910001;
    const messageId = 5010;
    const fileId = "7001";
    bitrixHandlers["im.dialog.messages.get"] = () => ({
      body: {
        result: {
          messages: [
            {
              id: messageId,
              author_id: 77002,
              text: "PDF во вложении",
              date: "2026-12-10T12:06:00+03:00",
              params: { FILE_ID: [fileId] },
            },
          ],
          users: [{ id: 77002, name: "Менеджер" }],
          files: {
            [fileId]: {
              id: Number(fileId),
              name: "report.pdf",
              size: 239000,
              type: "application/pdf",
            },
          },
        },
      },
    });
    rebuildBitrixMock();
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "0",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
      "data[FIELDS_AFTER][MESSAGE_ID]": String(messageId),
    });
    const eventRow = await waitFor(async () => {
      const row = await db.query<{ payload: { attachment_count?: number; attachment_file_ids?: string[] }; text: string }>(
        `SELECT e.payload, e.text FROM ork_claim_events e
         JOIN ork_claims c ON c.id=e.claim_id
         WHERE c.b24_task_id=$1 AND e.kind='b24_comment' AND COALESCE((e.payload->>'comment_id')::bigint, 0)=$2`,
        [taskId, messageId],
      );
      return row.rows[0] ?? null;
    });
    assert.equal(eventRow!.payload.attachment_count, 1);
    assert.deepEqual(eventRow!.payload.attachment_file_ids, [fileId]);
    assert.match(eventRow!.text, /вложений: 1\)/);
    await flushAgentWebhook();
    const ev = hookBodies.find((b) => b.event === "claim.b24_comment" && b.comment_id === messageId);
    assert.ok(ev);
    assert.equal((ev!.attachments as unknown[]).length, 1);
    assert.equal((ev!.attachments as { file_id: string }[])[0]!.file_id, fileId);
    resetBitrixHandlersToDefaults();
  });

  it("emits claim.b24_comment for chat message with multiple files", async () => {
    hookBodies.length = 0;
    const taskId = 910001;
    const messageId = 5011;
    bitrixHandlers["im.dialog.messages.get"] = () => ({
      body: {
        result: {
          messages: [
            {
              id: messageId,
              author_id: 77002,
              text: "Два файла",
              params: { FILE_ID: ["7002", "7003"] },
            },
          ],
          users: [{ id: 77002, name: "Менеджер" }],
          files: {
            "7002": { id: 7002, name: "a.png", size: 100, type: "image/png" },
            "7003": { id: 7003, name: "b.txt", size: 5, type: "text/plain" },
          },
        },
      },
    });
    rebuildBitrixMock();
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "0",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
      "data[FIELDS_AFTER][MESSAGE_ID]": String(messageId),
    });
    const eventRow = await waitFor(async () => {
      const row = await db.query<{ payload: { attachment_count?: number } }>(
        `SELECT e.payload FROM ork_claim_events e
         JOIN ork_claims c ON c.id=e.claim_id
         WHERE c.b24_task_id=$1 AND (e.payload->>'comment_id')::bigint=$2`,
        [taskId, messageId],
      );
      return row.rows[0] ?? null;
    });
    assert.equal(eventRow!.payload.attachment_count, 2);
    await flushAgentWebhook();
    const ev = hookBodies.find((b) => b.comment_id === messageId);
    assert.equal((ev!.attachments as unknown[]).length, 2);
    resetBitrixHandlersToDefaults();
  });

  it("records attachment_unresolved audit when chat file metadata is missing", async () => {
    const taskId = 910001;
    const messageId = 5012;
    bitrixHandlers["im.dialog.messages.get"] = () => ({
      body: {
        result: {
          messages: [{ id: messageId, author_id: 77002, text: "Сломанное вложение", params: { FILE_ID: "7999" } }],
          users: [{ id: 77002, name: "Менеджер" }],
          files: {},
        },
      },
    });
    bitrixHandlers["disk.file.get"] = () => ({ body: { error: "NOT_FOUND" }, status: 404 });
    rebuildBitrixMock();
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "0",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
      "data[FIELDS_AFTER][MESSAGE_ID]": String(messageId),
    });
    const eventRow = await waitFor(async () => {
      const row = await db.query<{ text: string }>(
        `SELECT e.text FROM ork_claim_events e
         JOIN ork_claims c ON c.id=e.claim_id
         WHERE c.b24_task_id=$1 AND (e.payload->>'comment_id')::bigint=$2`,
        [taskId, messageId],
      );
      return row.rows[0] ?? null;
    });
    assert.match(eventRow!.text, /не удалось прочитать/);
    const audit = await db.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM ork_audit_log
       WHERE action='b24.events.attachment_unresolved' AND target=$1
       ORDER BY created_at DESC LIMIT 1`,
      [String(taskId)],
    );
    assert.ok(audit.rows[0]);
    assert.equal(audit.rows[0]!.details.code, "file_not_in_envelope");
    const detailsJson = JSON.stringify(audit.rows[0]!.details);
    assert.equal(detailsJson.includes(sampleWebhookConfig().webhookBaseUrl), false);
    assert.equal(detailsJson.includes("report.pdf"), false);
    assert.equal(detailsJson.includes("Сломанное"), false);
    resetBitrixHandlersToDefaults();
  });

  it("downloads chat attachment when file id stored on claim events", async () => {
    const taskId = 910001;
    const foreignTaskId = 910003;
    const fileId = "7100";
    const downloadUrl = "https://example.bitrix24.ru/disk/download/chat-pdf";
    hookBodies.length = 0;
    bitrixHandlers["im.dialog.messages.get"] = () => ({
      body: {
        result: {
          messages: [
            { id: 5020, author_id: 77002, text: "скачать", params: { FILE_ID: fileId } },
          ],
          users: [{ id: 77002, name: "Менеджер" }],
          files: { [fileId]: { id: Number(fileId), name: "x.pdf", size: PDF_BYTES.length, type: "application/pdf" } },
        },
      },
    });
    bitrixHandlers["disk.file.get"] = (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id,
          NAME: "x.pdf",
          SIZE: String(PDF_BYTES.length),
          CONTENT_TYPE: "application/pdf",
          DOWNLOAD_URL: downloadUrl,
        },
      },
    });
    bitrixHandlers[downloadUrl] = { bodyBuffer: PDF_BYTES };
    rebuildBitrixMock();
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "0",
      "data[FIELDS_AFTER][TASK_ID]": String(taskId),
      "data[FIELDS_AFTER][MESSAGE_ID]": "5020",
    });
    await waitFor(async () => {
      const row = await db.query(
        `SELECT 1 FROM ork_claim_events e
         JOIN ork_claims c ON c.id=e.claim_id
         WHERE c.b24_task_id=$1 AND e.payload @> $2::jsonb`,
        [taskId, JSON.stringify({ attachment_file_ids: [fileId] })],
      );
      return row.rows[0] ? true : null;
    });
    const own = await getClaimFileBytes(taskId, fileId);
    assert.equal(own.status, 200);
    assert.deepEqual([...own.body], [...PDF_BYTES]);
    const foreign = await getClaimFileBytes(foreignTaskId, fileId);
    assert.equal(foreign.status, 404);
    resetBitrixHandlersToDefaults();
  });

  it("ignores agent-authored comment", async () => {
    hookBodies.length = 0;
    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: {
        result: [{ ID: "102", AUTHOR_ID: "88000", POST_MESSAGE: "от агента", MESSAGE_TYPE: "1" }],
      },
    });
    rebuildBitrixMock();
    await b24Post(B24_EVENTS_SECRET, {
      event: "ONTASKCOMMENTADD",
      "data[FIELDS_AFTER][ID]": "102",
      "data[FIELDS_AFTER][TASK_ID]": "910001",
    });
    await waitForB24InboundDone(910001, { expectTaskGet: false });
    assert.equal(hookBodies.some((b) => b.event === "claim.b24_comment"), false);
    bitrixHandlers["task.commentitem.getlist"] = defaultCommentListHandler;
    rebuildBitrixMock();
  });

  it(
    "records B24 failure after retries and notifies admin",
    { timeout: 30_000 },
    async () => {
    resetBitrixFailState();

    globalThis.__testTaskTitle = "задача координатора fail";
    globalThis.__testResponsible = COORD_B24_ID;
    const taskId = 910099;
    taskGetCalls.delete(taskId);

    bitrixFailForTaskId = taskId;
    bitrixFailRemaining = 30;

    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });

    await waitFor(async () => {
      const audit = await db.query(
        `SELECT 1 FROM ork_audit_log WHERE action='b24.read_failed' AND target=$1`,
        [String(taskId)],
      );
      return audit.rows[0] ? true : null;
    }, 20_000);

    assert.ok((taskGetCalls.get(taskId) ?? 0) >= 3, "ожидалось не менее 3 попыток tasks.task.get");

    const claimOnFail = await db.query(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    if (claimOnFail.rows[0]) {
      const feed = await db.query(
        `SELECT 1 FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='b24_read_failed'`,
        [claimOnFail.rows[0]!.id],
      );
      assert.ok(feed.rows[0]);
    }

    const dedupAfterFail = await db.query(`SELECT 1 FROM ork_b24_inbound_dedup WHERE b24_task_id=$1`, [taskId]);
    assert.equal(dedupAfterFail.rows.length, 0);

    resetBitrixFailState();
    rebuildBitrixMock();
    globalThis.__testTaskTitle = "задача координатора fail retry";

    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });

    const claimId = await waitFor(async () => {
      const row = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return row.rows[0]?.id ?? null;
    });

    const added = await db.query(
      `SELECT 1 FROM ork_claim_events WHERE claim_id=$1::uuid AND kind='b24_task_added'`,
      [claimId],
    );
    assert.ok(added.rows[0]);

    const dedupAfterOk = await db.query(`SELECT 1 FROM ork_b24_inbound_dedup WHERE b24_task_id=$1`, [taskId]);
    assert.equal(dedupAfterOk.rows.length, 1);
  });

  it("GET claim includes test_mode; file endpoint enforces linkage and limits", async () => {
    const taskId = 910001;
    await mergeClaimB24FileIds(taskId, ["5001", "5002", "5003", "5099"]);
    const get = await request(app)
      .get(`/api/ork/v1/claims/${taskId}`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(get.status, 200);
    assert.equal(get.body.test_mode, true);

    const foreign = await request(app)
      .get(`/api/ork/v1/claims/${taskId}/b24-files/9999`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(foreign.status, 404);

    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: { result: [{ ID: "101", UF_FORUM_MESSAGE_DOC: ["att-1"], AUTHOR_ID: "77002" }] },
    });
    rebuildBitrixMock();

    bitrixHandlers["disk.file.get"] = () => ({
      body: {
        result: {
          ID: "5001",
          NAME: "big.png",
          SIZE: String(21 * 1024 * 1024),
          CONTENT_TYPE: "image/png",
          DOWNLOAD_URL: "https://example.bitrix24.ru/disk/download/big",
        },
      },
    });
    rebuildBitrixMock();
    const big = await request(app)
      .get(`/api/ork/v1/claims/${taskId}/b24-files/5001`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(big.status, 413);

    bitrixHandlers["disk.file.get"] = () => ({
      body: {
        result: {
          ID: "5001",
          NAME: "blob.bin",
          SIZE: "100",
          CONTENT_TYPE: "application/octet-stream",
          DOWNLOAD_URL: "https://example.bitrix24.ru/disk/download/octet",
        },
      },
    });
    rebuildBitrixMock();
    const octet = await request(app)
      .get(`/api/ork/v1/claims/${taskId}/b24-files/5001`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(octet.status, 415);

    bitrixHandlers["disk.file.get"] = (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id === "file-svg-obj" ? "5099" : body.id,
          NAME: "vector.svg",
          SIZE: "50",
          CONTENT_TYPE: "image/svg+xml",
          DOWNLOAD_URL: "https://example.bitrix24.ru/disk/download/svg",
        },
      },
    });
    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: { result: [{ ID: "301", UF_FORUM_MESSAGE_DOC: ["att-svg"], AUTHOR_ID: "77002" }] },
    });
    bitrixHandlers["disk.attachedObject.get"] = () => ({
      body: { result: { OBJECT_ID: "file-svg-obj" } },
    });
    rebuildBitrixMock();
    const svg = await request(app)
      .get(`/api/ork/v1/claims/${taskId}/b24-files/5099`)
      .set("Authorization", `Bearer ${AGENT_KEY}`);
    assert.equal(svg.status, 415);

    const pngDownloadUrl = "https://example.bitrix24.ru/disk/download/bin-png";
    bitrixHandlers["disk.file.get"] = (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id === "file-png-obj" ? "5002" : body.id,
          NAME: "x.png",
          SIZE: String(PNG_BYTES.length),
          CONTENT_TYPE: "image/png",
          DOWNLOAD_URL: pngDownloadUrl,
        },
      },
    });
    bitrixHandlers[pngDownloadUrl] = { bodyBuffer: PNG_BYTES };
    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: {
        result: [{ ID: "201", POST_MESSAGE: "file", UF_FORUM_MESSAGE_DOC: ["att-png"], AUTHOR_ID: "77002" }],
      },
    });
    bitrixHandlers["disk.attachedObject.get"] = () => ({
      body: { result: { OBJECT_ID: "file-png-obj" } },
    });
    rebuildBitrixMock();
    const png = await getClaimFileBytes(taskId, "5002");
    assert.equal(png.status, 200);
    assert.deepEqual([...png.body], [...PNG_BYTES]);

    const pdfDownloadUrl = "https://example.bitrix24.ru/disk/download/bin-pdf";
    bitrixHandlers["disk.file.get"] = (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id === "file-pdf-obj" ? "5003" : body.id,
          NAME: "doc.pdf",
          SIZE: String(PDF_BYTES.length),
          CONTENT_TYPE: "application/pdf",
          DOWNLOAD_URL: pdfDownloadUrl,
        },
      },
    });
    bitrixHandlers[pdfDownloadUrl] = { bodyBuffer: PDF_BYTES };
    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: {
        result: [{ ID: "202", POST_MESSAGE: "pdf", UF_FORUM_MESSAGE_DOC: ["att-pdf"], AUTHOR_ID: "77002" }],
      },
    });
    bitrixHandlers["disk.attachedObject.get"] = () => ({
      body: { result: { OBJECT_ID: "file-pdf-obj" } },
    });
    rebuildBitrixMock();
    const pdf = await getClaimFileBytes(taskId, "5003");
    assert.equal(pdf.status, 200);
    assert.deepEqual([...pdf.body], [...PDF_BYTES]);

    const pdfNoCtUrl = "https://example.bitrix24.ru/disk/download/bin-pdf-no-ct";
    bitrixHandlers["disk.file.get"] = (body: { id: string }) => ({
      body: {
        result: {
          ID: body.id === "file-pdf-no-ct-obj" ? "5004" : body.id,
          NAME: "scan.pdf",
          SIZE: String(PDF_BYTES.length),
          DOWNLOAD_URL: pdfNoCtUrl,
        },
      },
    });
    bitrixHandlers[pdfNoCtUrl] = { bodyBuffer: PDF_BYTES };
    bitrixHandlers["task.commentitem.getlist"] = () => ({
      body: {
        result: [{ ID: "203", POST_MESSAGE: "pdf2", UF_FORUM_MESSAGE_DOC: ["att-pdf2"], AUTHOR_ID: "77002" }],
      },
    });
    bitrixHandlers["disk.attachedObject.get"] = () => ({
      body: { result: { OBJECT_ID: "file-pdf-no-ct-obj" } },
    });
    rebuildBitrixMock();
    await mergeClaimB24FileIds(taskId, ["5004"]);
    const pdfNoCt = await getClaimFileBytes(taskId, "5004");
    assert.equal(pdfNoCt.status, 200);
    assert.deepEqual([...pdfNoCt.body], [...PDF_BYTES]);

    resetBitrixHandlersToDefaults();
  });

  it("ONTASKADD staff then two UPDATEs creates claim on coordinator responsible", async () => {
    hookBodies.length = 0;
    const taskId = 910200;
    globalThis.__testTaskTitle = "смена на координатора";
    globalThis.__testResponsible = 77001;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId);
    assert.equal((await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows.length, 0);

    globalThis.__testResponsible = 77001;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId);
    assert.equal((await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows.length, 0);

    globalThis.__testResponsible = COORD_B24_ID;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    const claim = await waitFor(async () => {
      const row = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return row.rows[0] ?? null;
    });
    assert.ok(claim.id);
    await flushAgentWebhook();
    assert.equal(hookBodies.filter((b) => b.event === "claim.created").length, 1);

    const updateDedup = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_b24_inbound_dedup WHERE event_kind = 'ONTASKUPDATE' AND b24_task_id = $1`,
      [taskId],
    );
    assert.equal(updateDedup.rows[0]!.n, "0");
  });

  it("ONTASKUPDATE creates claim after coordinator bound on later edit", async () => {
    await db.query(`UPDATE ork_agents SET b24_user_id = NULL WHERE code = 'coordinator'`);
    const taskId = 910204;
    globalThis.__testResponsible = 77001;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });

    await ensureCoordinatorAgent(db, COORD_B24_ID);
    hookBodies.length = 0;
    globalThis.__testResponsible = COORD_B24_ID;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitFor(async () => {
      const row = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return row.rows[0] ? true : null;
    });
    await flushAgentWebhook();
    assert.equal(hookBodies.filter((b) => b.event === "claim.created").length, 1);
  });

  it("ONTASKUPDATE after read failure creates claim on next edit", async () => {
    resetBitrixFailState();
    const taskId = 910205;
    taskGetCalls.delete(taskId);
    globalThis.__testResponsible = COORD_B24_ID;
    armTaskGetFailure(taskId, "permanent");
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId);
    assert.equal(taskGetCalls.get(taskId) ?? 0, 1);
    await assertReadFailedCount(taskId, 1);
    assert.equal((await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows.length, 0);

    resetBitrixFailState();
    rebuildBitrixMock();
    hookBodies.length = 0;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitFor(async () => {
      const row = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return row.rows[0] ? true : null;
    });
    await flushAgentWebhook();
    assert.equal(hookBodies.filter((b) => b.event === "claim.created").length, 1);
  });

  for (const [role, taskId, field] of [
    ["co-executor", 910240, "accomplices"],
    ["observer", 910241, "auditors"],
  ] as const) {
    it(`creates claim when coordinator is ${role}`, async () => {
      globalThis.__testResponsible = 77001;
      globalThis.__testParticipants = { [field]: ["77001", String(COORD_B24_ID)] };
      try {
        await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(taskId) });
        await waitFor(async () => {
          const row = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
          return row.rows[0] ? true : null;
        });
      } finally {
        globalThis.__testParticipants = undefined;
      }
    });
  }

  it("never recreates a claim the owner purged, without reading Bitrix", async () => {
    const taskId = 1058571;
    globalThis.__testResponsible = COORD_B24_ID;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    assert.equal(taskGetCalls.get(taskId) ?? 0, 0);
    assert.equal((await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows.length, 0);
  });

  it("E3.10: legacy intake paths do not open review queue or ork_review admin tasks", async () => {
    const staffTaskId = 910220;
    globalThis.__testTaskTitle = "претензия на дверь";
    globalThis.__testResponsible = 77001;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKADD", "data[FIELDS_AFTER][ID]": String(staffTaskId) });
    await waitForB24InboundDone(staffTaskId);

    resetBitrixFailState();
    const failTaskId = 910221;
    taskGetCalls.delete(failTaskId);
    globalThis.__testResponsible = COORD_B24_ID;
    armTaskGetFailure(failTaskId, "permanent");
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(failTaskId) });
    await waitForB24InboundDone(failTaskId);
    assert.equal(taskGetCalls.get(failTaskId) ?? 0, 1);
    await assertReadFailedCount(failTaskId, 1);
    resetBitrixFailState();
    rebuildBitrixMock();

    for (const taskId of [staffTaskId, failTaskId]) {
      const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      assert.equal(claim.rows.length, 0, `task ${taskId}: no claim`);
      const review = await db.query(`SELECT 1 FROM ork_b24_review_queue WHERE b24_task_id=$1`, [taskId]);
      assert.equal(review.rows.length, 0, `task ${taskId}: no review queue row`);
      const adminTask = await db.query(
        `SELECT 1 FROM admin_tasks WHERE kind='ork_review' AND dedupe_key=$1`,
        [String(taskId)],
      );
      assert.equal(adminTask.rows.length, 0, `task ${taskId}: no ork_review admin task`);
    }
  });

  it("parallel ONTASKUPDATE creates single claim and single claim.created", async () => {
    hookBodies.length = 0;
    const taskId = 910206;
    globalThis.__testResponsible = COORD_B24_ID;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) }),
      ),
    );
    await waitFor(async () => {
      const row = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
      return row.rows[0] ? true : null;
    });
    await flushAgentWebhook();
    const cnt = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(cnt.rows[0]!.n, "1");
    assert.equal(hookBodies.filter((b) => b.event === "claim.created").length, 1);
    const failed = await db.query(
      `SELECT 1 FROM ork_audit_log WHERE action = 'b24.events.failed' AND target = $1`,
      [String(taskId)],
    );
    assert.equal(failed.rows.length, 0);
  });

  it("ONTASKUPDATE skips Bitrix read when claim already exists", async () => {
    const taskId = 910001;
    taskGetCalls.delete(taskId);
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    assert.equal(taskGetCalls.get(taskId) ?? 0, 0);
  });

  it("ONTASKUPDATE archived claim blocks second claim without Bitrix read", async () => {
    const taskId = 910201;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, archived_at, archive_reason)
       VALUES ($1, $2, 'Клиент', NOW(), 'test')`,
      [taskId, String(taskId)],
    );
    taskGetCalls.delete(taskId);
    globalThis.__testResponsible = COORD_B24_ID;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    assert.equal(taskGetCalls.get(taskId) ?? 0, 0);
    const cnt = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(cnt.rows[0]!.n, "1");
  });

  it("ONTASKUPDATE deleted claim blocks second claim without Bitrix read", async () => {
    const taskId = 910207;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, deleted_at, delete_reason)
       VALUES ($1, $2, 'Клиент', NOW(), 'test')`,
      [taskId, String(taskId)],
    );
    taskGetCalls.delete(taskId);
    globalThis.__testResponsible = COORD_B24_ID;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId, { expectTaskGet: false });
    assert.equal(taskGetCalls.get(taskId) ?? 0, 0);
    const cnt = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(cnt.rows[0]!.n, "1");
  });

  it("ONTASKUPDATE with non-coordinator responsible is ignored", async () => {
    const taskId = 910202;
    globalThis.__testResponsible = 77001;
    diskAttachedObjectGetCalls = 0;
    await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    await waitForB24InboundDone(taskId);
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id=$1`, [taskId]);
    assert.equal(claim.rows.length, 0);
    assert.equal(taskGetCalls.get(taskId) ?? 0, 1);
    assert.equal(diskAttachedObjectGetCalls, 0);
  });

  it("ONTASKUPDATE Bitrix read failure returns 200 and audit only", async () => {
    resetBitrixFailState();
    const taskId = 910203;
    taskGetCalls.delete(taskId);
    armTaskGetFailure(taskId, "permanent");
    globalThis.__testResponsible = COORD_B24_ID;
    const r = await b24Post(B24_EVENTS_SECRET, { event: "ONTASKUPDATE", "data[FIELDS_AFTER][ID]": String(taskId) });
    assert.equal(r.status, 200);
    await waitForB24InboundDone(taskId);
    assert.equal(taskGetCalls.get(taskId), 1);
    await assertReadFailedCount(taskId, 1);
    const adminOpen = await db.query(
      `SELECT 1 FROM admin_tasks WHERE kind='ork_review' AND dedupe_key=$1 AND status='open'`,
      [String(taskId)],
    );
    assert.equal(adminOpen.rows.length, 0);
    resetBitrixFailState();
    rebuildBitrixMock();
  });

  it("comment read no_comment_ref notifies once without review queue", async () => {
    const taskId = 910209;
    await db.query(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage, current_agent_code, test_mode)
       VALUES ($1, $2, 'Клиент', 'P1', 'coordinator', TRUE)
       ON CONFLICT (b24_task_id) DO NOTHING`,
      [taskId, String(taskId)],
    );
    const beforeAudit = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action='b24.read_failed' AND target=$1`,
      [String(taskId)],
    );
    await processB24CommentAdded(db, {
      kind: "ONTASKCOMMENTADD",
      taskId,
      commentId: 888001,
      commentItemId: null,
      messageId: null,
      viaTaskChat: false,
    });
    const feed = await db.query(
      `SELECT 1 FROM ork_claim_events e JOIN ork_claims c ON c.id=e.claim_id
       WHERE c.b24_task_id=$1 AND e.kind='b24_read_failed'`,
      [taskId],
    );
    assert.ok(feed.rows[0]);
    const review = await db.query(`SELECT 1 FROM ork_b24_review_queue WHERE b24_task_id=$1`, [taskId]);
    assert.equal(review.rows.length, 0);
    const afterAudit = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action='b24.read_failed' AND target=$1`,
      [String(taskId)],
    );
    assert.equal(Number(afterAudit.rows[0]!.n) - Number(beforeAudit.rows[0]!.n), 1);
  });
});

declare global {
  // eslint-disable-next-line no-var
  var __testTaskTitle: string | undefined;
  // eslint-disable-next-line no-var
  var __testResponsible: number | undefined;
  var __testParticipants: Record<string, string[]> | undefined;
}