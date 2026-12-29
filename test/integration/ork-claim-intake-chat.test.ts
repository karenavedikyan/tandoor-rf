import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { loadBitrix24Config } from "../../src/bitrix24/config";
import { OperationDeadline } from "../../src/bitrix24/deadline";
import { callBitrix24Method } from "../../src/bitrix24/transport";
import type { Bitrix24AllowedMethod, Bitrix24TransportResult } from "../../src/bitrix24/types";
import { resetPoolForTests } from "../../src/db/pool";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { computeClaimIntake } from "../../src/ork/claim-intake";
import { loadClaimIntakeSource } from "../../src/ork/claim-intake-load";
import { putOrkB24Agent, getOrkB24Agents } from "../../src/ork/agents-b24-admin";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  resetDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";
import { setOrkB24ReadPinnedRequestForTests, setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { createBitrixMockPinnedRequest, createSafePortalResolver, sampleWebhookConfig } from "../helpers/bitrix24-mock-fetch";
import { createAutoClaimFromB24Task, processB24CommentAdded, processB24TaskAdded } from "../../src/ork/b24-events/process";
import type { FetchedB24Task } from "../../src/ork/b24-events/task-fetch";
import { insertB24ClaimAttachments } from "../../src/ork/claim-attachments";
import { OrkError } from "../../src/ork/errors";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe]);

let db: Pool;
let dbClosedForSuite = false;
let app: express.Application;
let databaseUrl: string;
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];
let bitrixHandlers: Record<string, unknown> = {};

function rebuildBitrixMock(): void {
  const config = sampleWebhookConfig();
  const handlers: Record<string, unknown> = {};
  for (const [suffix, handler] of Object.entries(bitrixHandlers)) {
    handlers[`${config.webhookBaseUrl}${suffix}`] = handler;
  }
  const mock = createBitrixMockPinnedRequest(handlers as never);
  setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
  setOrkB24TransportForTests(
    async (method: Bitrix24AllowedMethod, body: Record<string, unknown>): Promise<Bitrix24TransportResult> => {
      const loaded = loadBitrix24Config();
      if (!loaded.ok) {
        return { ok: false, code: "API_ERROR", message: loaded.message, retryable: false };
      }
      return callBitrix24Method(loaded.config, method, body, {
        pinnedRequest: mock.pinnedRequest,
        operation: {
          deadline: OperationDeadline.fromDuration(loaded.config.requestTimeoutMs),
          resolvePortalAddresses: createSafePortalResolver(),
        },
      });
    },
  );
}

async function prepareDatabaseThroughMigration(lastFilename: string): Promise<void> {
  await resetDatabase(databaseUrl);
  const dir = resolveMigrationsDir();
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".sql") && !name.endsWith(".down.sql"))
    .sort();
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const filename of files) {
      const sql = fs.readFileSync(path.join(dir, filename), "utf8");
      await pool.query(sql);
      await pool.query(`INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT DO NOTHING`, [filename]);
      if (filename === lastFilename) break;
    }
  } finally {
    await pool.end();
  }
  resetClaimChatSchemaCacheForTests();
  await resetPoolForTests();
}

function agent(method: "put" | "post" | "get", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "patch" | "put", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function lkAdmin(method: "get" | "put", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-6),
    client: { name: `Клиент ${taskId}`, phone: "+79990001122" },
    manager: { name: "Менеджер", b24_id: 501101 },
    fields: { product: "Дверь" },
    category: "VH",
    type: "defect",
    stage: "P1",
    test_mode: true,
    current_agent_code: "coordinator",
    ...over,
  };
}

function resetBitrixHandlers(): void {
  bitrixHandlers = {
    "user.get": (body: { ID?: number }) => {
      const id = Number(body.ID);
      if (id === 404404) return { body: { result: [] } };
      if (id === 888001) return { status: 503, body: { error: "QUERY_LIMIT_EXCEEDED" } };
      return { body: { result: [{ ID: id, NAME: "Иван", LAST_NAME: "Агентов" }] } };
    },
    "tasks.task.get": (body: { taskId: number }) => ({
      body: {
        result: {
          task: {
            ID: String(body.taskId),
            TITLE: globalThis.__intakeTaskTitle ?? "претензия тест",
            RESPONSIBLE_ID: String(globalThis.__intakeResponsible ?? 77001),
            CREATED_DATE: "2026-12-10T12:00:00+03:00",
            DESCRIPTION: "Описание задачи",
          },
        },
      },
    }),
  };
  rebuildBitrixMock();
}

describe("ORK block1 intake chat integration", { concurrency: false }, () => {
  let adminId = "";
  let executorId = "";
  let viewerId = "";

  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
      BITRIX24_ENABLED: "true",
      BITRIX24_WEBHOOK_URL: sampleWebhookConfig().webhookBaseUrl,
      BITRIX24_PORTAL_PUBLIC_URL: "https://example.bitrix24.ru",
    });
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    await resetPoolForTests();
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    resetBitrixHandlers();

    const admin = await createTestUser({
      databaseUrl,
      email: "ork-block1-admin@test.local",
      password: PASSWORD,
      fullName: "Админ",
      role: "admin",
    });
    adminId = admin.id;
    const exec = await createTestUser({
      databaseUrl,
      email: "ork-block1-exec@test.local",
      password: PASSWORD,
      fullName: "Исполнитель",
      role: "manager",
    });
    executorId = exec.id;
    const viewer = await createTestUser({
      databaseUrl,
      email: "ork-block1-viewer@test.local",
      password: PASSWORD,
      fullName: "Наблюдатель",
      role: "manager",
    });
    viewerId = viewer.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       VALUES ($1::uuid, 'ork_head', TRUE), ($2::uuid, 'client_manager', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [executorId, viewerId],
    );
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE),
              ('intake_bot', 'ork', 'Второй', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE, section = 'ork'`,
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["admin", "ork-block1-admin@test.local"],
      ["exec", "ork-block1-exec@test.local"],
      ["viewer", "ork-block1-viewer@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email,
        password: PASSWORD,
      });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }

    setOrkWebhookFetchForTests((async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    setOrkB24ReadPinnedRequestForTests(undefined);
    setOrkB24TransportForTests(undefined);
    if (!dbClosedForSuite) {
      await db?.end();
    }
    await resetPoolForTests();
  });

  it("migration 116: claim_intake_human event kind allowed", async () => {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage)
       VALUES (991001, '991001', 'Тест', 'P1') RETURNING id::text`,
    );
    const claimId = ins.rows[0]!.id;
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_intake_human', 'тест', $2::uuid, 'Тест')`,
      [claimId, executorId],
    );
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [claimId]);
  });

  it("migration 116: b24_user_id CHECK rejects legacy id above 999999999", async () => {
    await assert.rejects(
      () => db.query(`UPDATE ork_agents SET b24_user_id = 1000000000 WHERE code = 'coordinator'`),
      (err: { code?: string }) => err.code === "23514",
    );
  });

  it("migration 116: creates coordinator when missing and copies valid settings id", async () => {
    await db.query(`UPDATE ork_agents SET b24_user_id = NULL WHERE code = 'coordinator'`);
    await db.query(`DELETE FROM ork_agents WHERE code = 'coordinator'`);
    await db.query(`UPDATE ork_settings SET agent_b24_user_id = 424200 WHERE id = 1`);
    await db.query(`
      INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, b24_user_id, b24_user_name)
      SELECT 'coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE, s.agent_b24_user_id, 'Координатор'
        FROM ork_settings s
       WHERE s.id = 1 AND s.agent_b24_user_id BETWEEN 1 AND 999999999
         AND NOT EXISTS (SELECT 1 FROM ork_agents WHERE code = 'coordinator')
      ON CONFLICT (code) DO NOTHING`);
    const row = await db.query<{ b24_user_id: string }>(
      `SELECT b24_user_id::text FROM ork_agents WHERE code = 'coordinator'`,
    );
    assert.equal(row.rows[0]?.b24_user_id, "424200");
    await db.query(`UPDATE ork_settings SET agent_b24_user_id = NULL WHERE id = 1`);
  });

  it("b24 agents: PUT/GET link coordinator and audit", async () => {
    await putOrkB24Agent(db, "coordinator", { b24_user_id: 9001 }, adminId);
    const list = await getOrkB24Agents(db);
    const coord = list.find((a) => a.agent_code === "coordinator");
    assert.equal(coord?.b24_user_id, 9001);
    const httpList = await lkAdmin("get", "/admin/b24-agents", "admin");
    assert.equal(httpList.status, 200);
    const audit = await db.query<{ action: string }>(
      `SELECT action FROM ork_audit_log WHERE action = 'b24.agent_linked' ORDER BY id DESC LIMIT 1`,
    );
    assert.equal(audit.rows[0]?.action, "b24.agent_linked");
  });

  it("b24 agents: 409 when number taken by another agent (any section)", async () => {
    await db.query(
      `INSERT INTO ork_agents (code, section, title, active, b24_user_id, b24_user_name)
       VALUES ('classifier', 'ork', 'Классификатор', TRUE, 777001, 'Классификатор')
       ON CONFLICT (code) DO UPDATE SET b24_user_id = 777001, section = 'ork', active = TRUE`,
    );
    await assert.rejects(
      () => putOrkB24Agent(db, "intake_bot", { b24_user_id: 777001 }, adminId),
      (err: unknown) => err instanceof OrkError && err.code === "B24_USER_TAKEN",
    );
  });

  it("b24 agents: 403 for non-admin HTTP", async () => {
    const res = await lkAdmin("put", "/admin/b24-agents/coordinator", "exec").send({ b24_user_id: 9002 });
    assert.equal(res.status, 403);
  });

  it("b24 agents: 502 when Bitrix unavailable", async () => {
    await assert.rejects(
      () => putOrkB24Agent(db, "coordinator", { b24_user_id: 888001 }, adminId),
      (err: unknown) => err instanceof OrkError && err.code === "B24_UNAVAILABLE",
    );
  });

  it("auto claim when responsible is coordinator b24 id", async () => {
    await putOrkB24Agent(db, "coordinator", { b24_user_id: 88001 }, adminId);
    hookBodies.length = 0;
    globalThis.__intakeResponsible = 88001;
    globalThis.__intakeTaskTitle = "Задача координатора";
    const taskId = 881001;
    const task: FetchedB24Task = {
      taskId,
      parentId: null,
      title: "Задача координатора",
      description: "d",
      responsibleId: 88001,
      accompliceIds: [],
      auditorIds: [],
      createdAt: "2026-12-10T12:00:00+03:00",
      b24Url: null,
      createdById: 1,
      createdByName: "Создатель",
      attachments: [{ file_id: 1001, name: "a.png", mime: "image/png", size: 10, kind: "image" }],
      crm: [],
    };
    const created = await createAutoClaimFromB24Task(db, taskId, task);
    assert.ok(created?.claimId);
    if (created?.outboxId) await deliverDueAgentEvents(db);
    const claim = await db.query<{ stage: string; responsible_user_id: string | null }>(
      `SELECT stage, responsible_user_id::text FROM ork_claims WHERE id = $1::uuid`,
      [created!.claimId],
    );
    assert.equal(claim.rows[0]?.stage, "P1");
    assert.equal(claim.rows[0]?.responsible_user_id, null);
    const createdHook = hookBodies.find((b) => b.event === "claim.created");
    assert.ok(createdHook);
    assert.equal(createdHook.title, task.title);
    assert.ok(Array.isArray(createdHook.attachments));
    assert.ok(createdHook.intake);
  });

  it("task with non-coordinator responsible does not create claim or review queue", async () => {
    globalThis.__intakeResponsible = 999888;
    globalThis.__intakeTaskTitle = "претензия постороннему";
    await processB24TaskAdded(db, 882002);
    const q = await db.query(`SELECT 1 FROM ork_b24_review_queue WHERE b24_task_id = 882002 AND resolved_at IS NULL`);
    assert.equal(q.rows.length, 0);
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = 882002`);
    assert.equal(claim.rows.length, 0);
  });

  it("skips agent b24 comment for webhook", async () => {
    await putOrkB24Agent(db, "coordinator", { b24_user_id: 88003 }, adminId);
    const taskId = 884004;
    const created = await createAutoClaimFromB24Task(db, taskId, {
      taskId,
      title: "t",
      description: "",
      responsibleId: 88003,
      createdAt: null,
      b24Url: null,
      createdById: null,
      createdByName: "",
      attachments: [],
      crm: [],
    });
    assert.ok(created);
    hookBodies.length = 0;
    bitrixHandlers = {
      ...bitrixHandlers,
      "task.commentitem.get": () => ({
        body: {
          result: {
            POST_MESSAGE: "от агента",
            AUTHOR_ID: "88003",
            AUTHOR_NAME: "Агент",
          },
        },
      }),
      "disk.attachedObject.get": () => ({ body: { result: null } }),
    };
    rebuildBitrixMock();
    await processB24CommentAdded(db, {
      kind: "ONTASKCOMMENTADD",
      taskId,
      commentId: 50001,
      commentItemId: 50001,
      messageId: null,
      viaTaskChat: false,
    });
    assert.equal(hookBodies.filter((b) => b.event === "claim.b24_comment").length, 0);
    resetBitrixHandlers();
  });

  it("PATCH intake fill, no_data, rights, closed", async () => {
    const taskId = 885005;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { client: { name: "" } }));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const forbidden = await lk("patch", `/claims/${claimId}/intake`, "viewer").send({ key: "client", value: "X" });
    assert.equal(forbidden.status, 403);
  const fill = await lk("patch", `/claims/${claimId}/intake`, "exec").send({ key: "client", value: "ООО Тест" });
    assert.equal(fill.status, 200);
    assert.match(fill.body.message, /заполнено/);
    const nodata = await lk("patch", `/claims/${claimId}/intake`, "exec").send({
      key: "realization",
      no_data: true,
      reason: "номер реализации неизвестен",
    });
    assert.equal(nodata.status, 200, JSON.stringify(nodata.body));
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    const closed = await lk("patch", `/claims/${claimId}/intake`, "exec").send({ key: "product", value: "Y" });
    assert.equal(closed.status, 409);
  });

  it("INTAKE_INCOMPLETE blocks P1 to P2 until complete", async () => {
    const taskId = 886006;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { client: { name: "" }, fields: { product: "" } }));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const blocked = await lk("patch", `/claims/${claimId}`, "exec").send({ stage: "P2" });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error?.code, "INTAKE_INCOMPLETE");
    assert.ok(Array.isArray(blocked.body.error?.missing));
    await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, {
        client: { name: "Клиент полный", phone: "+79990001122" },
        manager: { name: "Менеджер", b24_id: 501 },
        category: "VH",
        fields: {
          product: "Дверь",
          qty: 1,
          realization_no: "Р-1",
          defect_reason: "скол",
          client_requirement: "замена",
          client_contact: "office@test.local",
          media: [{ name: "p.jpg", url: "https://example.com/p.jpg" }],
        },
      }),
    );
    const ok = await lk("patch", `/claims/${claimId}`, "exec").send({ stage: "P2" });
    assert.equal(ok.status, 200);
  });

  it("agent PUT with intake_flags does not wipe client", async () => {
    const taskId = 887007;
    await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, {
        client: { name: "Сохранить клиента", phone: "+7", inn: "7701234567" },
        manager: { name: "М", b24_id: 1 },
      }),
    );
    const before = await db.query<{ client_name: string; manager_name: string }>(
      `SELECT client_name, manager_name FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    const flagPut = await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      client: { name: "Сохранить клиента", phone: "+7", inn: "7701234567" },
      manager: { name: "М", b24_id: 1 },
      intake_flags: { photo: { note: "нужно фото" } },
    });
    assert.ok(flagPut.status === 200 || flagPut.status === 201, JSON.stringify(flagPut.body));
    const after = await db.query<{
      client_name: string;
      client_inn: string;
      manager_name: string;
      manager_b24_id: string | null;
    }>(`SELECT client_name, client_inn, manager_name, manager_b24_id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    assert.equal(after.rows[0]?.client_name, before.rows[0]?.client_name);
    assert.equal(after.rows[0]?.manager_name, before.rows[0]?.manager_name);
    assert.equal(after.rows[0]?.client_inn, "7701234567");
    assert.equal(after.rows[0]?.manager_b24_id, "1");
    const flagsOnly = await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      intake_flags: { photo: { note: "ещё флаг" } },
    });
    assert.ok(flagsOnly.status === 200 || flagsOnly.status === 201, JSON.stringify(flagsOnly.body));
    const afterFlagsOnly = await db.query<{ client_name: string; manager_name: string }>(
      `SELECT client_name, manager_name FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    assert.equal(afterFlagsOnly.rows[0]?.client_name, before.rows[0]?.client_name);
    assert.equal(afterFlagsOnly.rows[0]?.manager_name, before.rows[0]?.manager_name);
    const emptyNames = await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      client: { name: "", phone: "" },
      manager: { name: "", b24_id: null },
    });
    assert.ok(emptyNames.status === 200 || emptyNames.status === 201, JSON.stringify(emptyNames.body));
    const afterEmptyNames = await db.query<{ client_name: string; manager_name: string }>(
      `SELECT client_name, manager_name FROM ork_claims WHERE b24_task_id = $1`,
      [taskId],
    );
    assert.equal(afterEmptyNames.rows[0]?.client_name, before.rows[0]?.client_name);
    assert.equal(afterEmptyNames.rows[0]?.manager_name, before.rows[0]?.manager_name);
  });

  async function seedPhotoNoDataAfterAgentReflag(taskId: number) {
    const fullFields = {
      product: "Дверь",
      qty: 1,
      realization_no: "Р-1",
      defect_reason: "скол",
      client_requirement: "замена",
      client_contact: "office@test.local",
      media: [{ name: "p.jpg", url: "https://example.com/p.jpg" }],
    };
    await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, {
        fields: fullFields,
        intake_flags: { photo: { note: "нет фото этикетки" } },
      }),
    );
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const nodata = await lk("patch", `/claims/${claimId}/intake`, "exec").send({
      key: "photo",
      no_data: true,
      reason: "этикетки на снимке нет",
    });
    assert.equal(nodata.status, 200, JSON.stringify(nodata.body));
    await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      intake_flags: { photo: { note: "нет фото этикетки" } },
    });
    const card = await lk("get", `/claims/${claimId}`, "exec");
    assert.equal(card.status, 200);
    const photo = (card.body.intake?.items || []).find((i: { key: string }) => i.key === "photo");
    assert.equal(photo?.state, "no_data");
    assert.equal(photo?.no_data?.reason, "этикетки на снимке нет");
    return { claimId, fullFields };
  }

  it("photo no_data after agent re-flags: agent PUT P1 to P2", async () => {
    const taskId = 892013;
    const { fullFields } = await seedPhotoNoDataAfterAgentReflag(taskId);
    const before = await db.query<{ stage: string }>(`SELECT stage FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    assert.equal(before.rows[0]?.stage, "P1");
    const agentP2 = await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { fields: fullFields, stage: "P2" }));
    assert.ok(agentP2.status === 200 || agentP2.status === 201, JSON.stringify(agentP2.body));
    const stage = await db.query<{ stage: string }>(`SELECT stage FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    assert.equal(stage.rows[0]?.stage, "P2");
  });

  it("photo no_data after agent re-flags: LK PATCH P1 to P2", async () => {
    const taskId = 892014;
    const { claimId } = await seedPhotoNoDataAfterAgentReflag(taskId);
    const before = await db.query<{ stage: string }>(`SELECT stage FROM ork_claims WHERE id = $1::uuid`, [claimId]);
    assert.equal(before.rows[0]?.stage, "P1");
    const p2 = await lk("patch", `/claims/${claimId}`, "exec").send({ stage: "P2" });
    assert.equal(p2.status, 200, JSON.stringify(p2.body));
    const after = await db.query<{ stage: string }>(`SELECT stage FROM ork_claims WHERE id = $1::uuid`, [claimId]);
    assert.equal(after.rows[0]?.stage, "P2");
  });

  it("attachments: insert without duplicate b24 file id", async () => {
    const taskId = 888008;
    const created = await createAutoClaimFromB24Task(db, taskId, {
      taskId,
      title: "files",
      description: "",
      responsibleId: null,
      createdAt: null,
      b24Url: null,
      createdById: null,
      createdByName: "",
      attachments: [],
      crm: [],
    });
    assert.ok(created);
    const att = [{ file_id: 555, name: "f.pdf", mime: "application/pdf", size: 100, kind: "doc" as const }];
    await insertB24ClaimAttachments(db, created!.claimId, "b24_task", att);
    await insertB24ClaimAttachments(db, created!.claimId, "b24_task", att);
    const n = await db.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM ork_claim_attachments WHERE claim_id = $1::uuid AND b24_file_id = 555`,
      [created!.claimId],
    );
    assert.equal(n.rows[0]?.c, "1");
  });

  it("chat: human message enqueues claim.chat_message; agent reply bell only", async () => {
    const taskId = 889009;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    hookBodies.length = 0;
    const post = await lk("post", `/claims/${claimId}/chat`, "exec").send({ text: "Первое сообщение" });
    assert.ok(post.status === 200 || post.status === 201);
    await deliverDueAgentEvents(db, 50);
    assert.ok(hookBodies.some((b) => b.event === "claim.chat_message"));
    const agentPost = await agent("post", `/claims/${taskId}/chat`)
      .set("Idempotency-Key", "block1-chat-reply-1")
      .send({ text: "Ответ агента", agent_code: "coordinator" });
    assert.ok(agentPost.status === 200 || agentPost.status === 201);
    const bell = await db.query<{ event_type: string }>(
      `SELECT event_type FROM tt_lk_notifications WHERE claim_id = $1::uuid ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.equal(bell.rows[0]?.event_type, "ork.claim.chat_agent");
  });

  it("repeat intake fill after agent flag uses distinct webhook delivery_id", async () => {
    const taskId = 890011;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { client: { name: "" } }));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const fill1 = await lk("patch", `/claims/${claimId}/intake`, "exec").send({ key: "client", value: "ООО Альфа" });
    assert.equal(fill1.status, 200);
    const firstDelivery = await db.query<{ delivery_id: string }>(
      `SELECT delivery_id FROM ork_agent_webhook_outbox WHERE payload->>'claim_id' = $1 ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.ok(firstDelivery.rows[0]?.delivery_id);
    const flagPut = await agent("put", `/claims/${taskId}`).send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      intake_flags: { client: { note: "уточните юрлицо" } },
    });
    assert.ok(flagPut.status === 200 || flagPut.status === 201, JSON.stringify(flagPut.body));
    const fill2 = await lk("patch", `/claims/${claimId}/intake`, "exec").send({ key: "client", value: "ООО Бета" });
    assert.equal(fill2.status, 200, JSON.stringify(fill2.body));
    const secondDelivery = await db.query<{ delivery_id: string }>(
      `SELECT delivery_id FROM ork_agent_webhook_outbox WHERE payload->>'claim_id' = $1 ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.notEqual(firstDelivery.rows[0]?.delivery_id, secondDelivery.rows[0]?.delivery_id);
  });

  it("GET claim masks contact in intake human events for roles without contact access", async () => {
    const taskId = 891012;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { client: { name: "Клиент", phone: "" } }));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const contactPatch = await lk("patch", `/claims/${claimId}/intake`, "exec").send({
      key: "contact",
      value: "Пётр +7 900 000-00-00",
    });
    assert.equal(contactPatch.status, 200);
    await db.query(
      `UPDATE ork_profiles SET ork_role = 'project_expert', expert_categories = ARRAY['VH']::text[] WHERE user_id = $1::uuid`,
      [viewerId],
    );
    const card = await lk("get", `/claims/${claimId}`, "viewer");
    assert.equal(card.status, 200);
    const contactItem = (card.body.intake?.items || []).find((i: { key: string }) => i.key === "contact");
    assert.equal(contactItem?.value_text, "скрыт");
    const leaked = (card.body.events || []).find(
      (e: { kind: string; text: string }) => e.kind === "claim_intake_human" && e.text.includes("900"),
    );
    assert.equal(leaked, undefined);
    const contactLine = (card.body.events || []).find(
      (e: { kind: string; text: string }) => e.kind === "claim_intake_human" && /Контакт клиента/.test(e.text),
    );
    assert.ok(contactLine);
    assert.ok(/заполнено\.?\s*$/.test(contactLine.text));
    const adminCard = await lk("get", `/claims/${claimId}`, "admin");
    assert.equal(adminCard.status, 200);
    const adminContact = (adminCard.body.intake?.items || []).find((i: { key: string }) => i.key === "contact");
    assert.ok(String(adminContact?.value_text || "").includes("900"));
    await db.query(
      `UPDATE ork_profiles SET ork_role = 'client_manager', expert_categories = '{}'::text[] WHERE user_id = $1::uuid`,
      [viewerId],
    );
  });

  it("b24 agents: 404 when user missing in Bitrix", async () => {
    await assert.rejects(
      () => putOrkB24Agent(db, "intake_bot", { b24_user_id: 404404 }, adminId),
      (err: unknown) => err instanceof OrkError && err.code === "B24_USER_NOT_FOUND",
    );
  });

  it("b24 agents: repeated unlink does not duplicate audit", async () => {
    await putOrkB24Agent(db, "intake_bot", { b24_user_id: 90012 }, adminId);
    await putOrkB24Agent(db, "intake_bot", { b24_user_id: null }, adminId);
    const once = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action = 'b24.agent_unlinked' AND target = 'intake_bot'`,
    );
    assert.equal(once.rows[0]?.n, "1");
    await putOrkB24Agent(db, "intake_bot", { b24_user_id: null }, adminId);
    const twice = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_audit_log WHERE action = 'b24.agent_unlinked' AND target = 'intake_bot'`,
    );
    assert.equal(twice.rows[0]?.n, "1");
  });

  it("b24 agents: HTTP 409 B24_USER_LK_STAFF when id belongs to LK employee", async () => {
    const conflictId = 90077;
    await db.query(`UPDATE users SET b24_user_id = $1 WHERE id = $2::uuid`, [conflictId, executorId]);
    const res = await lkAdmin("put", "/admin/b24-agents/intake_bot", "admin").send({ b24_user_id: conflictId });
    assert.equal(res.status, 409);
    assert.equal(res.body.error?.code, "B24_USER_LK_STAFF");
    await db.query(`UPDATE users SET b24_user_id = NULL WHERE id = $1::uuid`, [executorId]);
  });

  it("intake flags affect computeClaimIntake", async () => {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage, intake_flags)
       VALUES (990010, '990010', 'Тест', 'P1', '{"photo":{"note":"нет этикетки"}}'::jsonb)
       RETURNING id::text`,
    );
    const intake = computeClaimIntake(await loadClaimIntakeSource(db, ins.rows[0]!.id));
    assert.ok(intake.missing.some((m) => m.key === "photo"));
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [ins.rows[0]!.id]);
  });

  it("migration 117: backfill keeps messages in common thread", async () => {
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage)
       VALUES (991117, '991117', 'Тест', 'P1') RETURNING id::text`,
    );
    const claimId = claim.rows[0]!.id;
    const dir = resolveMigrationsDir();
    const down = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.down.sql"), "utf8");
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, stage, author_kind, author_name, text)
       VALUES ($1::uuid, 'P1', 'human', 'Тестер', 'до миграции')`,
      [claimId],
    );
    const up = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.sql"), "utf8");
    await db.query(up);
    resetClaimChatSchemaCacheForTests();
    const rows = await db.query<{ n: string; thread_kind: string; thread_id: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (SELECT kind FROM ork_claim_chat_threads t WHERE t.id = m.thread_id) AS thread_kind,
              m.thread_id::text
         FROM ork_claim_chat_messages m WHERE claim_id = $1::uuid
        GROUP BY m.thread_id, thread_kind`,
      [claimId],
    );
    assert.equal(rows.rows[0]?.n, "1");
    assert.equal(rows.rows[0]?.thread_kind, "common");
    assert.ok(rows.rows[0]?.thread_id);
    const threadCount = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common'`,
      [claimId],
    );
    assert.equal(threadCount.rows[0]?.n, "1");
    await db.query(up);
    const again = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages WHERE claim_id = $1::uuid`,
      [claimId],
    );
    assert.equal(again.rows[0]?.n, "1");
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [claimId]);
  });

  it("migration 117: eight parallel first messages share one common thread", async () => {
    const taskId = 992117;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]))
      .rows[0]!.id;
    await db.query(`DELETE FROM ork_claim_chat_messages WHERE claim_id = $1::uuid`, [claimId]);
    await db.query(`DELETE FROM ork_claim_chat_threads WHERE claim_id = $1::uuid`, [claimId]);
    const posts = await Promise.all(
      Array.from({ length: 8 }, (_, i) => lk("post", `/claims/${claimId}/chat`, "exec").send({ text: `Параллель ${i + 1}` })),
    );
    for (const res of posts) assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.body));
    const msgs = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages WHERE claim_id = $1::uuid AND message_kind = 'user'`,
      [claimId],
    );
    assert.equal(msgs.rows[0]?.n, "8");
    const threads = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common'`,
      [claimId],
    );
    assert.equal(threads.rows[0]?.n, "1");
  });

  it("migration 117: system and non-common messages hidden from LK and agent", async () => {
    const taskId = 993117;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]))
      .rows[0]!.id;
    const human = await lk("post", `/claims/${claimId}/chat`, "exec").send({ text: "Видимое" });
    assert.ok(human.status === 200 || human.status === 201);
    const dmThread = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_threads (claim_id, kind, dm_human_user_id, dm_agent_code, created_by_user_id)
       VALUES ($1::uuid, 'dm', $2::uuid, 'coordinator', $2::uuid) RETURNING id::text`,
      [claimId, executorId],
    );
    const dmThreadId = Number(dmThread.rows[0]!.id);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Скрытое', 'личное', 'user')`,
      [claimId, dmThreadId],
    );
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, (SELECT id FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'common'), 'P1', 'human', 'Система', 'служебное', 'system')`,
      [claimId],
    );
    const lkChat = await lk("get", `/claims/${claimId}/chat`, "exec");
    assert.equal(lkChat.status, 200);
    assert.equal(lkChat.body.messages?.length, 1);
    assert.equal(lkChat.body.messages[0]?.text, "Видимое");
    const agentChat = await agent("get", `/claims/${taskId}/chat`);
    assert.equal(agentChat.status, 200);
    assert.equal(agentChat.body.messages?.length, 1);
  });

  it("migration 117: down twice with reply_to on removed message", async () => {
    const claim = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage)
       VALUES (994117, '994117', 'Тест', 'P1') RETURNING id::text`,
    );
    const claimId = claim.rows[0]!.id;
    const commonId = (
      await db.query<{ id: string }>(
        `INSERT INTO ork_claim_chat_threads (claim_id, kind) VALUES ($1::uuid, 'common') RETURNING id::text`,
        [claimId],
      )
    ).rows[0]!.id;
    const dmId = (
      await db.query<{ id: string }>(
        `INSERT INTO ork_claim_chat_threads (claim_id, kind, dm_human_user_id, dm_agent_code, created_by_user_id)
         VALUES ($1::uuid, 'dm', $2::uuid, 'coordinator', $2::uuid) RETURNING id::text`,
        [claimId, executorId],
      )
    ).rows[0]!.id;
    const hidden = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'ЛС', 'удалим', 'user') RETURNING id::text`,
      [claimId, dmId],
    );
    const visible = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_messages (
         claim_id, thread_id, stage, author_kind, author_name, text, message_kind, reply_to_id
       ) VALUES ($1::uuid, $2, 'P1', 'agent', 'Агент', 'ответ', 'user', $3) RETURNING id::text`,
      [claimId, commonId, hidden.rows[0]!.id],
    );
    assert.ok(visible.rows[0]?.id);
    const dir = resolveMigrationsDir();
    const down = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.down.sql"), "utf8");
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    const left = await db.query<{ n: string; text: string; reply_to: string | null }>(
      `SELECT COUNT(*)::text AS n,
              (SELECT text FROM ork_claim_chat_messages WHERE claim_id = $1::uuid ORDER BY id LIMIT 1) AS text,
              (SELECT reply_to_id::text FROM ork_claim_chat_messages WHERE claim_id = $1::uuid ORDER BY id LIMIT 1) AS reply_to
       FROM ork_claim_chat_messages WHERE claim_id = $1::uuid`,
      [claimId],
    );
    assert.equal(left.rows[0]?.n, "1");
    assert.equal(left.rows[0]?.text, "ответ");
    assert.equal(left.rows[0]?.reply_to, null);
    const reg = await db.query<{ reg: string | null }>(
      `SELECT to_regclass('public.ork_claim_chat_threads')::text AS reg`,
    );
    assert.equal(reg.rows[0]?.reg, null);
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [claimId]);
    const up = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.sql"), "utf8");
    await db.query(up);
    resetClaimChatSchemaCacheForTests();
  });

  it("schema 116: block-1 chat routes work without migration 117", async () => {
    await db.end();
    dbClosedForSuite = true;
    await prepareDatabaseThroughMigration("116_ork_claim_intake_chat.sql");
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    resetBitrixHandlers();
    const admin = await createTestUser({
      databaseUrl,
      email: "ork-s116-admin@test.local",
      password: PASSWORD,
      fullName: "Админ 116",
      role: "admin",
    });
    const exec = await createTestUser({
      databaseUrl,
      email: "ork-s116-exec@test.local",
      password: PASSWORD,
      fullName: "Исполнитель 116",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [exec.id],
    );
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE, section = 'ork'`,
    );
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    const loginRes = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
      email: "ork-s116-exec@test.local",
      password: PASSWORD,
    });
    const execCookie = loginRes.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    const taskId = 995116;
    await request(app)
      .put(`/api/ork/v1/claims/${taskId}`)
      .set("Content-Type", "application/json")
      .set("Authorization", `Bearer ${AGENT_KEY}`)
      .send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const post = await request(app)
      .post(`/api/ork/claims/${claimId}/chat`)
      .set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: execCookie })
      .send({ text: "116 схема" });
    assert.ok(post.status === 200 || post.status === 201, JSON.stringify(post.body));
    const list = await request(app)
      .get(`/api/ork/claims/${claimId}/chat`)
      .set({ Origin: ORIGIN, Cookie: execCookie });
    assert.equal(list.status, 200);
    assert.equal(list.body.messages?.length, 1);
    const threads = await db.query<{ reg: string | null }>(`SELECT to_regclass('public.ork_claim_chat_threads')::text AS reg`);
    assert.equal(threads.rows[0]?.reg, null);
    void admin;
  });
});