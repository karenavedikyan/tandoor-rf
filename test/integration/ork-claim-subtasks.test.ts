import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import type { Bitrix24AllowedMethod, Bitrix24TransportResult } from "../../src/bitrix24/types";
import { loadBitrix24Config } from "../../src/bitrix24/config";
import { OperationDeadline } from "../../src/bitrix24/deadline";
import { callBitrix24Method } from "../../src/bitrix24/transport";
import { hashAgentApiKey } from "../../src/agent-chat/keys";
import { resetPoolForTests } from "../../src/db/pool";
import { setOrkB24ReadPinnedRequestForTests, setOrkB24TransportForTests } from "../../src/ork/b24-events/b24-read";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { processB24CommentAdded, processB24TaskAdded, processB24TaskUpdated } from "../../src/ork/b24-events/process";
import { getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { createBitrixMockPinnedRequest, createSafePortalResolver, sampleWebhookConfig } from "../helpers/bitrix24-mock-fetch";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const COORD_B24_ID = 88100;
const EXPERT_B24_ID = 88102;
const B24_EVENTS_SECRET = "ork-b24-events-secret-test-01";

let db: Pool;
let app: express.Application;
const bitrixTaskAdds: Array<Record<string, unknown>> = [];
const bitrixTaskUpdates: Array<Record<string, unknown>> = [];
const bitrixCommentAdds: Array<Record<string, unknown>> = [];
let subtaskAddMode: "ok" | "timeout" | "error" | "http5xx" | "bad_envelope" = "ok";
let messageAddMode: "ok" | "timeout" | "error" | "http5xx" | "bad_envelope" = "ok";
let nextCommentId = 930001;
let claimTaskGetMode: "ok" | "fail" = "ok";
let claimTaskUpdateMode: "ok" | "fail" = "ok";
let claimTaskGetOmitFields: { auditors?: boolean; accomplices?: boolean } = {};
let claimTaskGetParticipantShape: "map" | "array" = "map";
let nextSubtaskId = 920001;

type ClaimTaskParticipantState = {
  createdBy: number;
  responsibleId: number;
  accomplices: number[];
  auditors: number[];
};

const claimTaskParticipantState = new Map<number, ClaimTaskParticipantState>();

function defaultClaimParticipants(_taskId: number): ClaimTaskParticipantState {
  return { createdBy: COORD_B24_ID, responsibleId: COORD_B24_ID, accomplices: [], auditors: [] };
}

function getClaimParticipants(taskId: number): ClaimTaskParticipantState {
  let st = claimTaskParticipantState.get(taskId);
  if (!st) {
    st = defaultClaimParticipants(taskId);
    claimTaskParticipantState.set(taskId, st);
  }
  return st;
}

function idsToB24Map(ids: number[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of ids) out[String(id)] = String(id);
  return out;
}

function buildClaimTaskGetResult(taskId: number, parentId: string | null = null) {
  const st = getClaimParticipants(taskId);
  const task: Record<string, unknown> = {
    ID: String(taskId),
    PARENT_ID: parentId ?? "0",
    TITLE: "тест",
    CREATED_BY: String(st.createdBy),
    RESPONSIBLE_ID: String(st.responsibleId),
    CREATED_DATE: "2026-12-10T12:00:00+03:00",
  };
  if (!claimTaskGetOmitFields.accomplices) {
    task.ACCOMPLICES =
      claimTaskGetParticipantShape === "array" ? st.accomplices.map(String) : idsToB24Map(st.accomplices);
  }
  if (!claimTaskGetOmitFields.auditors) {
    task.AUDITORS =
      claimTaskGetParticipantShape === "array" ? st.auditors.map(String) : idsToB24Map(st.auditors);
  }
  return { task };
}

async function ensureCoordinatorAgent(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active, b24_user_id, b24_user_name)
     VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE, $1, 'Координатор'),
            ('expert_vh', 'ork', 'Эксперт ВХ', 'зона', 2, TRUE, $2, 'Эксперт')
     ON CONFLICT (code) DO UPDATE SET b24_user_id = EXCLUDED.b24_user_id, active = TRUE`,
    [COORD_B24_ID, EXPERT_B24_ID],
  );
}

function rebuildBitrixTransport(): void {
  const config = sampleWebhookConfig();
  const handlers: Record<string, unknown> = {
    "tasks.task.get": (body: { taskId: number }) => ({
      body: {
        result: buildClaimTaskGetResult(body.taskId),
      },
    }),
    "tasks.task.update": (body: { taskId: number; fields?: { AUDITORS?: number[] } }) => {
      bitrixTaskUpdates.push(body as Record<string, unknown>);
      if (claimTaskUpdateMode === "fail") {
        return { body: { error: "ACCESS_DENIED", error_description: "denied" } };
      }
      const st = getClaimParticipants(body.taskId);
      const auditors = body.fields?.AUDITORS;
      if (Array.isArray(auditors)) {
        st.auditors = auditors.filter((id) => Number.isSafeInteger(id) && id > 0);
        claimTaskParticipantState.set(body.taskId, st);
      }
      return { body: { result: { task: { id: body.taskId } } } };
    },
  };
  const mock = createBitrixMockPinnedRequest(handlers as never);
  setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
  setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>) => {
    if (method === "tasks.task.get") {
      const taskId = Number((body as { taskId?: number }).taskId);
      if (claimTaskGetMode === "fail") {
        return { ok: false, code: "API_ERROR", message: "read denied", retryable: false };
      }
      const payload = buildClaimTaskGetResult(taskId);
      return { ok: true, result: payload, next: null, total: null };
    }
    if (method === "tasks.task.update") {
      const taskId = Number((body as { taskId?: number }).taskId);
      const fields = (body as { fields?: { AUDITORS?: number[] } }).fields;
      bitrixTaskUpdates.push(body);
      if (claimTaskUpdateMode === "fail") {
        return { ok: false, code: "API_ERROR", message: "update denied", retryable: false };
      }
      const st = getClaimParticipants(taskId);
      if (fields && Array.isArray(fields.AUDITORS)) {
        st.auditors = fields.AUDITORS.filter((id) => Number.isSafeInteger(id) && id > 0);
        claimTaskParticipantState.set(taskId, st);
      }
      return { ok: true, result: { task: { id: taskId } }, next: null, total: null };
    }
    if (method === "tasks.task.add") {
      bitrixTaskAdds.push(body);
      if (subtaskAddMode === "timeout") {
        return { ok: false, code: "TIMEOUT", message: "timeout", retryable: true };
      }
      if (subtaskAddMode === "error") {
        return { ok: false, code: "API_ERROR", message: "denied", retryable: false };
      }
      if (subtaskAddMode === "http5xx") {
        return { ok: false, code: "HTTP_ERROR", message: "upstream 503", retryable: true, httpStatus: 503 };
      }
      if (subtaskAddMode === "bad_envelope") {
        return { ok: true, result: { unexpected: true }, next: null, total: null };
      }
      const id = nextSubtaskId++;
      return { ok: true, result: { task: { id } }, next: null, total: null };
    }
    if (method === "task.commentitem.add") {
      bitrixCommentAdds.push(body);
      if (messageAddMode === "timeout") {
        return { ok: false, code: "TIMEOUT", message: "timeout", retryable: true };
      }
      if (messageAddMode === "error") {
        return { ok: false, code: "API_ERROR", message: "denied", retryable: false };
      }
      if (messageAddMode === "http5xx") {
        return { ok: false, code: "HTTP_ERROR", message: "upstream 503", retryable: true, httpStatus: 503 };
      }
      if (messageAddMode === "bad_envelope") {
        return { ok: true, result: { unexpected: true }, next: null, total: null };
      }
      const id = nextCommentId++;
      return { ok: true, result: id, next: null, total: null };
    }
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

function agent(method: "put" | "post" | "get", path: string, key = AGENT_KEY) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${key}`);
}

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 88101 },
    fields: { product: "Дверь" },
    category: "VH",
    stage: "P4",
    test_mode: false,
  };
}

async function seedClaim(taskId: number): Promise<string> {
  const put = await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
  assert.ok(put.status === 200 || put.status === 201);
  return put.body.claim_id as string;
}

async function seedAttachment(claimId: string, b24FileId: number | null): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO ork_claim_attachments (claim_id, source, b24_file_id, name, mime_type, byte_size, kind)
     VALUES ($1::uuid, 'b24_task', $2, 'f.pdf', 'application/pdf', 10, 'doc')
     RETURNING id::text`,
    [claimId, b24FileId],
  );
  return r.rows[0]!.id;
}

function subtaskBody(assignee: Record<string, unknown>, attachmentIds: string[] = []) {
  return {
    assignee,
    title: "Подзадача тест",
    description: "Описание подзадачи",
    deadline: "2027-01-15T12:00:00+03:00",
    attachment_ids: attachmentIds,
  };
}

describe("ORK claim Bitrix24 subtasks", { concurrency: false }, () => {
  before(async () => {
    process.env.NODE_ENV = "test";
    process.env.PGSSLMODE = "disable";
    const url = getIntegrationDatabaseUrl();
    db = new Pool({ connectionString: url, max: 4 });
    await prepareDatabase(url);
    setIntegrationEnv(url, ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.ORK_B24_SUBTASKS_ENABLED = "true";
    process.env.BITRIX24_ENABLED = "true";
    process.env.BITRIX24_WEBHOOK_URL = sampleWebhookConfig().webhookBaseUrl;
    process.env.BITRIX24_PORTAL_PUBLIC_URL = "https://example.bitrix24.ru";
    resetPoolForTests();
    await db.query(`UPDATE ork_settings SET global_test_mode = FALSE, executor = 'agents' WHERE id = 1`);
    await ensureCoordinatorAgent(db);
    rebuildBitrixTransport();
    const { createApp } = await import("../../src/server");
    app = createApp();
  });

  after(async () => {
    setOrkB24TransportForTests(undefined);
    setOrkB24ReadPinnedRequestForTests(undefined);
    resetPoolForTests();
    await db.end();
  });

  it("creates subtask in B24 with disk file ids on UF_TASK_WEBDAV_FILES", async () => {
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    claimTaskGetMode = "ok";
    claimTaskUpdateMode = "ok";
    subtaskAddMode = "ok";
    const taskId = 9110101;
    const claimId = await seedClaim(taskId);
    const attId = await seedAttachment(claimId, 70001);
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-1")
      .send(subtaskBody({ agent_code: "expert_vh" }, [attId]));
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "created");
    assert.ok(res.body.b24_task_id);
    assert.equal(bitrixTaskAdds.length, 1);
    const fields = (bitrixTaskAdds[0]!.fields ?? {}) as Record<string, unknown>;
    assert.deepEqual(fields.UF_TASK_WEBDAV_FILES, ["n70001"]);
    assert.equal(fields.PARENT_ID, taskId);
    assert.equal(fields.RESPONSIBLE_ID, EXPERT_B24_ID);
    assert.equal(fields.CREATED_BY, COORD_B24_ID);
    const desc = String(fields.DESCRIPTION ?? "");
    assert.match(desc, /Описание подзадачи/);
    assert.match(desc, /Все материалы: https:\/\/example\.bitrix24\.ru\/company\/personal\/user\/88102\/tasks\/task\/view\/9110101\//);
    assert.equal(res.body.claim_task_access, "granted");
    assert.equal(bitrixTaskUpdates.length, 1);
    assert.deepEqual(getClaimParticipants(taskId).auditors, [EXPERT_B24_ID]);
    const ev = await db.query<{ kind: string }>(
      `SELECT kind FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_subtask_created'`,
      [claimId],
    );
    assert.equal(ev.rows.length, 1);
  });

  it("returns 409 IDEMPOTENCY_CONFLICT when same key is reused with different body", async () => {
    const taskId = 9110155;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const key = "sub-idem-conflict";
    const first = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", key)
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Первая версия" });
    assert.equal(first.status, 201);
    const conflict = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", key)
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Другая версия" });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error?.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("does not call tasks.task.update when task.get omits auditors field", async () => {
    const taskId = 9110156;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    claimTaskGetOmitFields = { auditors: true };
    try {
      const res = await agent("post", `/claims/${taskId}/subtasks`)
        .set("Idempotency-Key", "sub-missing-auditors")
        .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Без поля AUDITORS" });
      assert.equal(res.status, 201);
      assert.equal(res.body.claim_task_access, "failed");
      assert.equal(bitrixTaskUpdates.length, 0);
    } finally {
      claimTaskGetOmitFields = {};
    }
  });

  it("preserves prior auditors when tasks.task.get returns auditor arrays", async () => {
    const taskId = 9110157;
    await seedClaim(taskId);
    getClaimParticipants(taskId).auditors = [88001, 88002];
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    claimTaskGetParticipantShape = "array";
    try {
      const res = await agent("post", `/claims/${taskId}/subtasks`)
        .set("Idempotency-Key", "sub-auditor-array")
        .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Массив наблюдателей" });
      assert.equal(res.status, 201);
      assert.equal(res.body.claim_task_access, "granted");
      assert.equal(bitrixTaskUpdates.length, 1);
      const fields = (bitrixTaskUpdates[0]!.fields ?? {}) as { AUDITORS?: number[] };
      assert.deepEqual(fields.AUDITORS?.sort((a, b) => a - b), [88001, 88002, EXPERT_B24_ID].sort((a, b) => a - b));
    } finally {
      claimTaskGetParticipantShape = "map";
    }
  });

  it("does not call tasks.task.update when assignee is already participant", async () => {
    const taskId = 9110150;
    await seedClaim(taskId);
    getClaimParticipants(taskId).auditors = [EXPERT_B24_ID];
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-already-auditor")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 201);
    assert.equal(res.body.claim_task_access, "already");
    assert.equal(bitrixTaskUpdates.length, 0);
  });

  it("records failure when claim task read fails and retries access on same key", async () => {
    const taskId = 9110151;
    const claimId = await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    claimTaskGetMode = "fail";
    const first = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-access-retry")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Доступ повтор" });
    assert.equal(first.status, 201);
    assert.equal(first.body.claim_task_access, "failed");
    assert.equal(bitrixTaskUpdates.length, 0);
    const ev = await db.query<{ text: string }>(
      `SELECT text FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'agent_log' ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.match(ev.rows[0]!.text, /Не удалось дать доступ к задаче рекламации/);

    claimTaskGetMode = "ok";
    bitrixTaskUpdates.length = 0;
    const second = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-access-retry")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Доступ повтор" });
    assert.ok(second.status === 200 || second.status === 201);
    assert.equal(second.body.claim_task_access, "granted");
    assert.equal(bitrixTaskAdds.length, 1);
    assert.equal(bitrixTaskUpdates.length, 1);
  });

  it("records failure on tasks.task.update without failing subtask create", async () => {
    const taskId = 9110152;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    claimTaskGetMode = "ok";
    claimTaskUpdateMode = "fail";
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-access-update-fail")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Ошибка update" });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, "created");
    assert.equal(res.body.claim_task_access, "failed");
    claimTaskUpdateMode = "ok";
  });

  it("parallel subtasks merge auditors on claim task", async () => {
    const taskId = 9110153;
    const employeeId = "c3333333-3333-4333-8333-333333333333";
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [employeeId]);
    await db.query(`DELETE FROM users WHERE id = $1::uuid`, [employeeId]);
    await db.query(
      `INSERT INTO users (id, email, password_hash, full_name, role, status, b24_user_id)
       VALUES ($1::uuid, 'par@test.local', 'x', 'Параллельный', 'manager', 'active', 88167)`,
      [employeeId],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, b24_user_id) VALUES ($1::uuid, 'ork_executor', TRUE, NULL)`,
      [employeeId],
    );
    await seedClaim(taskId);
    claimTaskParticipantState.set(taskId, defaultClaimParticipants(taskId));
    bitrixTaskAdds.length = 0;
    bitrixTaskUpdates.length = 0;
    const titleA = "Параллель A";
    const titleB = "Параллель B";
    const [a, b] = await Promise.all([
      agent("post", `/claims/${taskId}/subtasks`)
        .set("Idempotency-Key", "par-access-a")
        .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: titleA }),
      agent("post", `/claims/${taskId}/subtasks`)
        .set("Idempotency-Key", "par-access-b")
        .send({ ...subtaskBody({ user_id: employeeId }), title: titleB }),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const auditors = getClaimParticipants(taskId).auditors.sort((x, y) => x - y);
    assert.deepEqual(auditors, [88167, EXPERT_B24_ID].sort((x, y) => x - y));
    assert.equal(bitrixTaskUpdates.length, 2);
  });

  it("ONTASKUPDATE on claim task after auditor change does not create duplicate claims", async () => {
    const taskId = 9110154;
    await seedClaim(taskId);
    getClaimParticipants(taskId).auditors = [EXPERT_B24_ID];
    const before = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id = $1`, [
      taskId,
    ]);
    await processB24TaskUpdated(db, taskId);
    const after = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claims WHERE b24_task_id = $1`, [
      taskId,
    ]);
    assert.equal(before.rows[0]!.n, after.rows[0]!.n);
    assert.equal(after.rows[0]!.n, "1");
  });

  it("replays same Idempotency-Key without second B24 call", async () => {
    const taskId = 9110101;
    bitrixTaskAdds.length = 0;
    const replayTitle = "Повтор idempotency replay";
    const a = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-replay")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: replayTitle });
    assert.equal(a.status, 201);
    const b = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-replay")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: replayTitle });
    assert.ok(b.status === 200 || b.status === 201);
    assert.equal(b.body.b24_task_id, a.body.b24_task_id);
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("concurrent same key yields one B24 task.add", async () => {
    const taskId = 9110102;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const body = subtaskBody({ agent_code: "expert_vh" });
    const [a, b] = await Promise.all([
      agent("post", `/claims/${taskId}/subtasks`).set("Idempotency-Key", "sub-conc").send(body),
      agent("post", `/claims/${taskId}/subtasks`).set("Idempotency-Key", "sub-conc").send(body),
    ]);
    assert.ok(a.status === 201 || a.status === 200);
    assert.ok(b.status === 201 || b.status === 200);
    assert.equal(a.body.b24_task_id, b.body.b24_task_id);
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("timeout leaves unknown and repeat does not call B24 again", async () => {
    const taskId = 9110103;
    await seedClaim(taskId);
    subtaskAddMode = "timeout";
    bitrixTaskAdds.length = 0;
    const first = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-timeout")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(first.status, 200);
    assert.equal(first.body.status, "unknown");
    assert.equal(bitrixTaskAdds.length, 1);
    const second = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-timeout")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(second.body.status, "unknown");
    assert.equal(bitrixTaskAdds.length, 1);
    subtaskAddMode = "ok";
  });

  it("rejects foreign attachment", async () => {
    const taskId = 9110104;
    const otherId = 9110105;
    await seedClaim(taskId);
    const claimB = await seedClaim(otherId);
    const foreign = await seedAttachment(claimB, 70002);
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-foreign")
      .send(subtaskBody({ agent_code: "expert_vh" }, [foreign]));
    assert.equal(res.status, 422);
  });

  it("rejects assignee without B24 binding", async () => {
    const taskId = 9110106;
    await seedClaim(taskId);
    await db.query(`UPDATE ork_agents SET b24_user_id = NULL WHERE code = 'expert_vh'`);
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-unlinked")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 422);
    await ensureCoordinatorAgent(db);
  });

  it("forbids non-coordinator agent", async () => {
    const key = "connected-agent-key-01234567890123456789012";
    await db.query(`DELETE FROM agent_chat_agents WHERE code = 'sub_non_coord'`);
    await db.query(
      `INSERT INTO agent_chat_agents (code, name, role_note, builtin, api_key_hash, ork_linked, perm_read_claims, perm_write_stage_chat, perm_give_conclusion)
       VALUES ('sub_non_coord', 'Не координатор', '', FALSE, $1, TRUE, TRUE, TRUE, TRUE)`,
      [hashAgentApiKey(key)],
    );
    const taskId = 9110107;
    await seedClaim(taskId);
    const res = await agent("post", `/claims/${taskId}/subtasks`, key)
      .set("Idempotency-Key", "sub-403")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 403);
  });

  it("stale pending row on retry becomes unknown without second tasks.task.add", async () => {
    const taskId = 9110109;
    const claimId = await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, assignee_b24_user_id, assignee_label, title, description, attachment_ids, status
       ) VALUES ($1::uuid, 'sub-stale', $2, 'Эксперт', 't', '', '[]'::jsonb, 'pending')`,
      [claimId, EXPERT_B24_ID],
    );
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-stale")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "unknown");
    assert.equal(res.body.error?.code, "STALE_PENDING");
    assert.equal(bitrixTaskAdds.length, 0);
  });

  it("HTTP 5xx from B24 is unknown not failed", async () => {
    const taskId = 9110111;
    await seedClaim(taskId);
    subtaskAddMode = "http5xx";
    bitrixTaskAdds.length = 0;
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-http5xx")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "unknown");
    assert.notEqual(res.body.status, "failed");
    subtaskAddMode = "ok";
  });

  it("unparseable success envelope is unknown not failed", async () => {
    const taskId = 9110112;
    await seedClaim(taskId);
    subtaskAddMode = "bad_envelope";
    bitrixTaskAdds.length = 0;
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-bad-env")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.status, "unknown");
    subtaskAddMode = "ok";
  });

  it("returns 503 when feature flag is off without subtask rows", async () => {
    const prev = process.env.ORK_B24_SUBTASKS_ENABLED;
    process.env.ORK_B24_SUBTASKS_ENABLED = "false";
    const taskId = 9110108;
    await seedClaim(taskId);
    const before = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claim_subtasks`);
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "sub-off")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 503);
    const after = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claim_subtasks`);
    assert.equal(before.rows[0]!.n, after.rows[0]!.n);
    process.env.ORK_B24_SUBTASKS_ENABLED = prev ?? "true";
  });

  it("ONTASKADD for child of claim task does not create claim", async () => {
    const parentTask = 9110200;
    const childTask = 9110201;
    await seedClaim(parentTask);
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>) => {
      if (method === "tasks.task.get") {
        const taskId = Number((body as { taskId?: number }).taskId);
        return {
          ok: true,
          result: {
            task: {
              ID: String(taskId),
              PARENT_ID: taskId === childTask ? String(parentTask) : "0",
              TITLE: "дочерняя",
              RESPONSIBLE_ID: String(COORD_B24_ID),
              CREATED_DATE: "2026-12-10T12:00:00+03:00",
            },
          },
          next: null,
          total: null,
        };
      }
      if (method === "tasks.task.add") {
        return { ok: true, result: { task: { id: 1 } }, next: null, total: null };
      }
      return { ok: false, code: "API_ERROR", message: "unexpected", retryable: false };
    });
    await processB24TaskAdded(db, childTask);
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [childTask]);
    assert.equal(claim.rows.length, 0);
    rebuildBitrixTransport();
  });

  it("lists subtasks with state", async () => {
    const taskId = 9110101;
    const list = await agent("get", `/claims/${taskId}/subtasks`);
    assert.equal(list.status, 200);
    assert.ok(list.body.items.length >= 1);
    assert.ok(list.body.items[0].status);
  });

  it("replays own Idempotency-Key even when another row has same assignee and title", async () => {
    const taskId = 9110300;
    const claimId = await seedClaim(taskId);
    const dedupTitle = "Своя запись при семантическом дубле";
    bitrixTaskAdds.length = 0;
    const body = { ...subtaskBody({ agent_code: "expert_vh" }), title: dedupTitle };
    const first = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "my-own-key")
      .send(body);
    assert.equal(first.status, 201);
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, assignee_b24_user_id, assignee_label, title, description, attachment_ids, status
       ) VALUES ($1::uuid, 'other-key', $2, 'Эксперт', $3, '', '[]'::jsonb, 'created')`,
      [claimId, EXPERT_B24_ID, dedupTitle],
    );
    const second = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "my-own-key")
      .send(body);
    assert.ok(second.status === 200 || second.status === 201);
    assert.equal(second.body.idempotency_key, "my-own-key");
    assert.equal(second.body.id, first.body.id);
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("returns 409 DUPLICATE_SUBTASK for same assignee and title with another Idempotency-Key", async () => {
    const taskId = 9110301;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const body = subtaskBody({ agent_code: "expert_vh" });
    const first = await agent("post", `/claims/${taskId}/subtasks`).set("Idempotency-Key", "dup-a").send(body);
    assert.equal(first.status, 201);
    const second = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "dup-b")
      .send({ ...body, title: "  ПОДЗАДАЧА   ТЕСТ  " });
    assert.equal(second.status, 409);
    assert.equal(second.body.error?.code, "DUPLICATE_SUBTASK");
    assert.equal(second.body.subtask?.idempotency_key, "dup-a");
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("treats titles with NBSP like ordinary spaces for dedup", async () => {
    const taskId = 9110305;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const plain = "Сводка\u00A0задачи";
    const first = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "nbsp-a")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: plain });
    assert.equal(first.status, 201);
    const second = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "nbsp-b")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title: "Сводка задачи" });
    assert.equal(second.status, 409);
    assert.equal(second.body.error?.code, "DUPLICATE_SUBTASK");
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("parallel different Idempotency-Keys for same subtask yield one B24 add", async () => {
    const taskId = 9110302;
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const body = subtaskBody({ agent_code: "expert_vh" });
    const [a, b] = await Promise.all([
      agent("post", `/claims/${taskId}/subtasks`).set("Idempotency-Key", "par-a").send(body),
      agent("post", `/claims/${taskId}/subtasks`).set("Idempotency-Key", "par-b").send(body),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("allows new key after failed subtask with same title", async () => {
    const taskId = 9110303;
    const claimId = await seedClaim(taskId);
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, assignee_b24_user_id, assignee_label, title, description, attachment_ids, status, error_code
       ) VALUES ($1::uuid, 'failed-old', $2, 'Эксперт', 'Подзадача тест', '', '[]'::jsonb, 'failed', 'API_ERROR')`,
      [claimId, EXPERT_B24_ID],
    );
    bitrixTaskAdds.length = 0;
    const res = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "after-failed")
      .send(subtaskBody({ agent_code: "expert_vh" }));
    assert.equal(res.status, 201);
    assert.equal(bitrixTaskAdds.length, 1);
  });

  it("allows duplicate title with different assignee", async () => {
    const taskId = 9110304;
    const employeeId = "b2222222-2222-4222-8222-222222222222";
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [employeeId]);
    await db.query(`DELETE FROM users WHERE id = $1::uuid`, [employeeId]);
    await db.query(
      `INSERT INTO users (id, email, password_hash, full_name, role, status, b24_user_id)
       VALUES ($1::uuid, 'sub-b@test.local', 'x', 'Второй исполнитель', 'manager', 'active', 88166)`,
      [employeeId],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, b24_user_id) VALUES ($1::uuid, 'ork_executor', TRUE, NULL)`,
      [employeeId],
    );
    await seedClaim(taskId);
    bitrixTaskAdds.length = 0;
    const title = "Общее название";
    const a = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "diff-asgn-1")
      .send({ ...subtaskBody({ agent_code: "expert_vh" }), title });
    assert.equal(a.status, 201);
    const b = await agent("post", `/claims/${taskId}/subtasks`)
      .set("Idempotency-Key", "diff-asgn-2")
      .send({ ...subtaskBody({ user_id: employeeId }), title });
    assert.equal(b.status, 201);
    assert.equal(bitrixTaskAdds.length, 2);
  });

  it("ONTASKADD without coordinator does not read parent tasks from B24", async () => {
    const parentTask = 9110410;
    const childTask = 9110411;
    await seedClaim(parentTask);
    let taskGetCalls = 0;
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>) => {
      if (method === "tasks.task.get") {
        taskGetCalls++;
        const taskId = Number((body as { taskId?: number }).taskId);
        return {
          ok: true,
          result: {
            task: {
              ID: String(taskId),
              PARENT_ID: taskId === childTask ? String(parentTask) : "0",
              TITLE: "без координатора",
              RESPONSIBLE_ID: "88199",
              CREATED_DATE: "2026-12-10T12:00:00+03:00",
            },
          },
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "API_ERROR", message: "unexpected", retryable: false };
    });
    await processB24TaskAdded(db, childTask);
    assert.equal(taskGetCalls, 1, "должно быть одно чтение только самой задачи");
    const claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [childTask]);
    assert.equal(claim.rows.length, 0);
    rebuildBitrixTransport();
  });

  it("deep task under subtask chain does not create claim; unrelated task still does", async () => {
    const parentTask = 9110400;
    const subtaskB24 = 9110401;
    const childTask = 9110402;
    const strangerTask = 9110403;
    const claimId = await seedClaim(parentTask);
    await db.query(
      `INSERT INTO ork_claim_subtasks (
         claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label, title, description, attachment_ids, status
       ) VALUES ($1::uuid, 'int-sub', $2, $3, 'Эксперт', 's', '', '[]'::jsonb, 'created')`,
      [claimId, subtaskB24, EXPERT_B24_ID],
    );
    setOrkB24TransportForTests(async (method: Bitrix24AllowedMethod, body: Record<string, unknown>) => {
      if (method === "tasks.task.get") {
        const taskId = Number((body as { taskId?: number }).taskId);
        const parents: Record<number, number | null> = {
          [childTask]: subtaskB24,
          [subtaskB24]: parentTask,
          [strangerTask]: null,
        };
        const parent = parents[taskId] ?? null;
        return {
          ok: true,
          result: {
            task: {
              ID: String(taskId),
              PARENT_ID: parent === null ? "0" : String(parent),
              TITLE: "тест",
              RESPONSIBLE_ID: String(COORD_B24_ID),
              CREATED_DATE: "2026-12-10T12:00:00+03:00",
            },
          },
          next: null,
          total: null,
        };
      }
      return { ok: false, code: "API_ERROR", message: "unexpected", retryable: false };
    });
    await processB24TaskAdded(db, childTask);
    let claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [childTask]);
    assert.equal(claim.rows.length, 0);
    await processB24TaskUpdated(db, childTask);
    claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [childTask]);
    assert.equal(claim.rows.length, 0);

    await processB24TaskAdded(db, strangerTask);
    claim = await db.query(`SELECT 1 FROM ork_claims WHERE b24_task_id = $1`, [strangerTask]);
    assert.equal(claim.rows.length, 1);
    rebuildBitrixTransport();
  });

  it("GET /assignees: coordinator only, no sensitive fields", async () => {
    const userId = "a1111111-1111-4111-8111-111111111111";
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [userId]);
    await db.query(`DELETE FROM users WHERE id = $1::uuid`, [userId]);
    await db.query(
      `INSERT INTO users (id, email, password_hash, full_name, role, status, b24_user_id)
       VALUES ($1::uuid, 'sub-a@test.local', 'x', 'Сотрудник подзадач', 'manager', 'active', 88155)`,
      [userId],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, b24_user_id)
       VALUES ($1::uuid, 'ork_executor', TRUE, NULL)`,
      [userId],
    );
    const ok = await agent("get", "/assignees");
    assert.equal(ok.status, 200);
    assert.ok(ok.body.agents.some((a: { agent_code: string }) => a.agent_code === "expert_vh"));
    assert.ok(!Object.prototype.hasOwnProperty.call(ok.body.agents[0], "b24_user_id"));
    const emp = ok.body.employees.find((e: { user_id: string }) => e.user_id === userId);
    assert.ok(emp);
    assert.equal(emp.name, "Сотрудник подзадач");
    assert.ok(emp.role);
    assert.ok(!Object.prototype.hasOwnProperty.call(emp, "email"));
    assert.ok(!Object.prototype.hasOwnProperty.call(emp, "b24_user_id"));
    await db.query(`UPDATE ork_agents SET active = FALSE WHERE code = 'expert_vh'`);
    const noExpert = await agent("get", "/assignees");
    assert.ok(!noExpert.body.agents.some((a: { agent_code: string }) => a.agent_code === "expert_vh"));
    await ensureCoordinatorAgent(db);

    const key = "connected-assignee-0123456789012345678901";
    await db.query(`DELETE FROM agent_chat_agents WHERE code = 'assignee_403'`);
    await db.query(
      `INSERT INTO agent_chat_agents (code, name, role_note, builtin, api_key_hash, ork_linked, perm_read_claims, perm_write_stage_chat, perm_give_conclusion)
       VALUES ('assignee_403', 'Read only', '', FALSE, $1, TRUE, TRUE, TRUE, FALSE)`,
      [hashAgentApiKey(key)],
    );
    const denied = await agent("get", "/assignees", key);
    assert.equal(denied.status, 403);
  });

  describe("claim task messages in Bitrix24", () => {
    const hookBodies: Record<string, unknown>[] = [];
    const envWebhook = { url: process.env.AGENT_WEBHOOK_URL, token: process.env.AGENT_WEBHOOK_TOKEN };

    before(() => {
      process.env.AGENT_WEBHOOK_URL = "http://127.0.0.1:9/hook";
      process.env.AGENT_WEBHOOK_TOKEN = "agent-webhook-token-messages-test";
      setOrkWebhookFetchForTests(async (_url, init) => {
        hookBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      });
    });

    after(() => {
      setOrkWebhookFetchForTests(undefined);
      if (envWebhook.url === undefined) delete process.env.AGENT_WEBHOOK_URL;
      else process.env.AGENT_WEBHOOK_URL = envWebhook.url;
      if (envWebhook.token === undefined) delete process.env.AGENT_WEBHOOK_TOKEN;
      else process.env.AGENT_WEBHOOK_TOKEN = envWebhook.token;
      rebuildBitrixTransport();
    });

    it("posts comment to claim task with coordinator AUTHOR_ID", async () => {
      hookBodies.length = 0;
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const taskId = 9130100;
      const claimId = await seedClaim(taskId);
      const res = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-1")
        .send({ text: "Статус для коллег в Б24" });
      assert.equal(res.status, 201);
      assert.equal(res.body.status, "posted");
      assert.ok(res.body.b24_comment_id);
      assert.equal(bitrixCommentAdds.length, 1);
      const fields = (bitrixCommentAdds[0] as { FIELDS?: { AUTHOR_ID?: number; POST_MESSAGE?: string } }).FIELDS;
      assert.equal(fields?.AUTHOR_ID, COORD_B24_ID);
      assert.equal(fields?.POST_MESSAGE, "Статус для коллег в Б24");
      const ev = await db.query<{ text: string }>(
        `SELECT text FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'agent_log' ORDER BY id DESC LIMIT 1`,
        [claimId],
      );
      assert.match(ev.rows[0]!.text, /^Сообщение в задачу Битрикс24:/);
    });

    it("replays same Idempotency-Key and text without second B24 add", async () => {
      const taskId = 9130101;
      await seedClaim(taskId);
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const body = { text: "Один и тот же текст" };
      const first = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-dup-a")
        .send(body);
      assert.equal(first.status, 201);
      const replay = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-dup-a")
        .send(body);
      assert.equal(replay.status, 201);
      assert.equal(replay.body.id, first.body.id);
      assert.equal(bitrixCommentAdds.length, 1);
    });

    it("returns 409 IDEMPOTENCY_CONFLICT for same key with different text", async () => {
      const taskId = 9130108;
      await seedClaim(taskId);
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const first = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-key-mix")
        .send({ text: "Первый текст" });
      assert.equal(first.status, 201);
      const conflict = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-key-mix")
        .send({ text: "Другой текст" });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error?.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(bitrixCommentAdds.length, 1);
    });

    it("returns 409 DUPLICATE_MESSAGE for same text with another Idempotency-Key", async () => {
      const taskId = 9130109;
      await seedClaim(taskId);
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const first = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-dup-a")
        .send({ text: "Один и тот же текст" });
      assert.equal(first.status, 201);
      const conflict = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-dup-b")
        .send({ text: "  один   и тот же   текст  " });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error?.code, "DUPLICATE_MESSAGE");
      assert.equal(bitrixCommentAdds.length, 1);
    });

    it("rejects foreign subtask_b24_task_id with 422", async () => {
      const taskId = 9130102;
      await seedClaim(taskId);
      const res = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-bad-sub")
        .send({ text: "x", subtask_b24_task_id: 9999999 });
      assert.equal(res.status, 422);
      assert.equal(res.body.error?.code, "SUBTASK_NOT_FOUND");
    });

    it("unknown outcome on timeout does not post twice", async () => {
      const taskId = 9130103;
      await seedClaim(taskId);
      bitrixCommentAdds.length = 0;
      messageAddMode = "timeout";
      const first = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-timeout")
        .send({ text: "неясный исход" });
      assert.equal(first.status, 200);
      assert.equal(first.body.status, "unknown");
      const second = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-timeout")
        .send({ text: "неясный исход" });
      assert.equal(second.body.status, "unknown");
      assert.equal(bitrixCommentAdds.length, 1);
      messageAddMode = "ok";
    });

    it("inbound ONTASKCOMMENTADD for own message does not create b24_comment on claim task", async () => {
      hookBodies.length = 0;
      const taskId = 9130104;
      const claimId = await seedClaim(taskId);
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const post = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-echo-claim")
        .send({ text: "Эхо тест задачи" });
      const commentId = post.body.b24_comment_id as number;
      const config = sampleWebhookConfig();
      const handlers: Record<string, unknown> = {
        [`${config.webhookBaseUrl}task.commentitem.getlist`]: () => ({
          body: {
            result: [
              {
                ID: String(commentId),
                AUTHOR_ID: String(COORD_B24_ID),
                POST_MESSAGE: "Эхо тест задачи",
                MESSAGE_TYPE: "1",
              },
            ],
          },
        }),
      };
      const mock = createBitrixMockPinnedRequest(handlers as never);
      setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
      setOrkB24TransportForTests(async (method, body) => {
        if (method === "task.commentitem.add") {
          bitrixCommentAdds.push(body);
          return { ok: true, result: commentId, next: null, total: null };
        }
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
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId,
        commentId,
        commentItemId: commentId,
        messageId: null,
        viaTaskChat: false,
      });
      const cnt = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_comment'`,
        [claimId],
      );
      assert.equal(cnt.rows[0]!.n, "0");
      await deliverDueAgentEvents(db);
      assert.equal(hookBodies.filter((b) => b.event === "claim.b24_comment").length, 0);
      rebuildBitrixTransport();
    });

    it("inbound event for own subtask message is skipped", async () => {
      hookBodies.length = 0;
      const parentTask = 9130105;
      const subtaskB24 = 9130106;
      const claimId = await seedClaim(parentTask);
      await db.query(
        `INSERT INTO ork_claim_subtasks (
           claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label,
           title, description, attachment_ids, status
         ) VALUES ($1::uuid, 'sub-echo', $2, $3, 'Эксперт', 'Эхо подзадача', '', '[]'::jsonb, 'created')`,
        [claimId, subtaskB24, EXPERT_B24_ID],
      );
      bitrixCommentAdds.length = 0;
      messageAddMode = "ok";
      const post = await agent("post", `/claims/${parentTask}/messages`)
        .set("Idempotency-Key", "msg-echo-sub")
        .send({ text: "В подзадачу", subtask_b24_task_id: subtaskB24 });
      const commentId = post.body.b24_comment_id as number;
      installB24HandlersForSubtaskEcho(subtaskB24, commentId, "В подзадачу");
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: subtaskB24,
        commentId,
        commentItemId: commentId,
        messageId: null,
        viaTaskChat: false,
      });
      const cnt = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_comment'`,
        [claimId],
      );
      assert.equal(cnt.rows[0]!.n, "0");
      rebuildBitrixTransport();
    });

    it("records refusal in audit with error code only", async () => {
      const taskId = 9130107;
      await seedClaim(taskId);
      await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE b24_task_id = $1`, [taskId]);
      const res = await agent("post", `/claims/${taskId}/messages`)
        .set("Idempotency-Key", "msg-closed")
        .send({ text: "поздно" });
      assert.equal(res.status, 409);
      assert.equal(res.body.error?.code, "CLAIM_CLOSED");
      const audit = await db.query<{ details: { code?: string }; action: string }>(
        `SELECT action, details FROM ork_audit_log WHERE channel = 'agent_api' AND action = 'claims.messages.create' ORDER BY id DESC LIMIT 1`,
      );
      assert.equal(audit.rows[0]!.details.code, "CLAIM_CLOSED");
      await db.query(`UPDATE ork_claims SET closed_at = NULL WHERE b24_task_id = $1`, [taskId]);
    });

    function installB24HandlersForSubtaskEcho(subtaskB24Id: number, commentId: number, text: string): void {
      const config = sampleWebhookConfig();
      const handlers: Record<string, unknown> = {
        [`${config.webhookBaseUrl}task.commentitem.getlist`]: () => ({
          body: {
            result: [
              {
                ID: String(commentId),
                AUTHOR_ID: String(COORD_B24_ID),
                POST_MESSAGE: text,
                MESSAGE_TYPE: "1",
              },
            ],
          },
        }),
      };
      const mock = createBitrixMockPinnedRequest(handlers as never);
      setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
      setOrkB24TransportForTests(async (method, body) => {
        if (method === "task.commentitem.add") {
          bitrixCommentAdds.push(body);
          return { ok: true, result: commentId, next: null, total: null };
        }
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
  });

  describe("subtask sync to parent claim", () => {
    const hookBodies: Record<string, unknown>[] = [];
    const subtaskTaskGetCalls = new Map<number, number>();
    const config = sampleWebhookConfig();
    const envWebhook = { url: process.env.AGENT_WEBHOOK_URL, token: process.env.AGENT_WEBHOOK_TOKEN };

    function bumpTaskGet(taskId: number): void {
      subtaskTaskGetCalls.set(taskId, (subtaskTaskGetCalls.get(taskId) ?? 0) + 1);
    }

    function installB24Handlers(
      subtaskB24Id: number,
      opts: {
        status?: number;
        webdav?: string[];
        commentList?: Record<string, unknown>[];
        chatMessage?: { id: number; text: string; author_id?: number; file_id?: string };
      } = {},
    ): void {
      const status = opts.status ?? 3;
      const webdav = opts.webdav ?? [];
      const handlers: Record<string, unknown> = {
        [`${config.webhookBaseUrl}tasks.task.get`]: (body: { taskId: number }) => {
          bumpTaskGet(body.taskId);
          return {
            body: {
              result: {
                task: {
                  ID: String(body.taskId),
                  TITLE: "Подзадача эксперт",
                  REAL_STATUS: String(status),
                  UF_TASK_WEBDAV_FILES: webdav,
                  chatId: 9001,
                },
              },
            },
          };
        },
        [`${config.webhookBaseUrl}task.commentitem.getlist`]: () => ({
          body: { result: opts.commentList ?? [] },
        }),
        [`${config.webhookBaseUrl}im.dialog.messages.get`]: () => ({
          body: {
            result: {
              chat_id: 9001,
              messages: opts.chatMessage
                ? [
                    {
                      id: opts.chatMessage.id,
                      author_id: opts.chatMessage.author_id ?? 88177,
                      text: opts.chatMessage.text,
                      date: "2026-12-10T13:00:00+03:00",
                      params: opts.chatMessage.file_id ? { FILE_ID: opts.chatMessage.file_id } : {},
                    },
                  ]
                : [],
              users: [{ id: 88177, name: "Исполнитель" }],
            },
          },
        }),
        [`${config.webhookBaseUrl}disk.attachedObject.get`]: () => ({
          body: { result: { OBJECT_ID: "obj-42" } },
        }),
        [`${config.webhookBaseUrl}disk.file.get`]: () => ({
          body: { result: { ID: "88042", NAME: "new.pdf", SIZE: "100", CONTENT_TYPE: "application/pdf" } },
        }),
      };
      const mock = createBitrixMockPinnedRequest(handlers as never);
      setOrkB24ReadPinnedRequestForTests(mock.pinnedRequest);
      setOrkB24TransportForTests(async (method, body) => {
        if (method === "tasks.task.add") {
          return { ok: true, result: { task: { id: subtaskB24Id } }, next: null, total: null };
        }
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

    async function seedSubtask(
      parentTaskId: number,
      subtaskB24Id: number,
      title = "Подзадача эксперт",
    ): Promise<{ claimId: string; subtaskId: string }> {
      const claimId = await seedClaim(parentTaskId);
      const ins = await db.query<{ id: string }>(
        `INSERT INTO ork_claim_subtasks (
           claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label,
           title, description, attachment_ids, status
         ) VALUES ($1::uuid, 'sync-test', $2, $3, 'Эксперт', $4, '', '[]'::jsonb, 'created')
         RETURNING id::text`,
        [claimId, subtaskB24Id, EXPERT_B24_ID, title],
      );
      return { claimId, subtaskId: ins.rows[0]!.id };
    }

    before(() => {
      hookBodies.length = 0;
      process.env.AGENT_WEBHOOK_URL = "http://127.0.0.1:9/hook";
      process.env.AGENT_WEBHOOK_TOKEN = "agent-webhook-token-subtasks-test";
      setOrkWebhookFetchForTests(async (_url, init) => {
        hookBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      });
    });

    after(() => {
      setOrkWebhookFetchForTests(undefined);
      if (envWebhook.url === undefined) delete process.env.AGENT_WEBHOOK_URL;
      else process.env.AGENT_WEBHOOK_URL = envWebhook.url;
      if (envWebhook.token === undefined) delete process.env.AGENT_WEBHOOK_TOKEN;
      else process.env.AGENT_WEBHOOK_TOKEN = envWebhook.token;
      rebuildBitrixTransport();
    });

    it("records subtask comment on parent claim with subtask webhook field", async () => {
      hookBodies.length = 0;
      subtaskTaskGetCalls.clear();
      const parentTask = 9120100;
      const subtaskB24 = 9120101;
      const { claimId } = await seedSubtask(parentTask, subtaskB24);
      installB24Handlers(subtaskB24, {
        commentList: [
          { ID: "501", AUTHOR_ID: "88177", POST_MESSAGE: "Ответ эксперта", UF_FORUM_MESSAGE_DOC: [] },
        ],
      });
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: subtaskB24,
        commentId: 501,
        commentItemId: 501,
        messageId: null,
        viaTaskChat: false,
      });
      assert.equal(subtaskTaskGetCalls.get(subtaskB24) ?? 0, 0, "backfill must not read subtask");
      const ev = await db.query<{ text: string; payload: { subtask_b24_task_id: number } }>(
        `SELECT text, payload FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_comment'`,
        [claimId],
      );
      assert.equal(ev.rows.length, 1);
      assert.match(ev.rows[0]!.text, /Подзадача «Подзадача эксперт»/);
      assert.equal(ev.rows[0]!.payload.subtask_b24_task_id, subtaskB24);
      await deliverDueAgentEvents(db);
      const hook = hookBodies.find((b) => b.event === "claim.b24_comment");
      assert.ok(hook);
      assert.equal(hook!.claim_b24_task_id, parentTask);
      assert.equal((hook!.subtask as { b24_task_id: number }).b24_task_id, subtaskB24);
    });

    it("records subtask chat message and comment with attachment without duplicate on dedup", async () => {
      hookBodies.length = 0;
      const parentTask = 9120102;
      const subtaskB24 = 9120103;
      await seedSubtask(parentTask, subtaskB24, "Чат подзадача");
      installB24Handlers(subtaskB24, {
        chatMessage: { id: 6001, text: "Из чата", file_id: "att-1" },
      });
      const parsed = {
        kind: "ONTASKCOMMENTADD" as const,
        taskId: subtaskB24,
        commentId: 6001,
        commentItemId: null,
        messageId: 6001,
        viaTaskChat: true,
      };
      await processB24CommentAdded(db, parsed);
      await processB24CommentAdded(db, parsed);
      const cnt = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events e
         JOIN ork_claims c ON c.id = e.claim_id
         WHERE c.b24_task_id = $1 AND e.kind = 'b24_comment'`,
        [parentTask],
      );
      assert.equal(cnt.rows[0]!.n, "1");
      const att = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_attachments a
         JOIN ork_claims c ON c.id = a.claim_id
         WHERE c.b24_task_id = $1 AND a.b24_file_id = 88042`,
        [parentTask],
      );
      assert.equal(att.rows[0]!.n, "1");
    });

    it("skips system and agent-authored subtask comments", async () => {
      const parentTask = 9120104;
      const subtaskB24 = 9120105;
      await seedSubtask(parentTask, subtaskB24);
      installB24Handlers(subtaskB24, {
        commentList: [{ ID: "601", AUTHOR_ID: "1", POST_MESSAGE: "system", MESSAGE_TYPE: "S" }],
      });
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: subtaskB24,
        commentId: 601,
        commentItemId: 601,
        messageId: null,
        viaTaskChat: false,
      });
      installB24Handlers(subtaskB24, {
        commentList: [{ ID: "602", AUTHOR_ID: String(COORD_B24_ID), POST_MESSAGE: "агент", MESSAGE_TYPE: "1" }],
      });
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: subtaskB24,
        commentId: 602,
        commentItemId: 602,
        messageId: null,
        viaTaskChat: false,
      });
      const cnt = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events e
         JOIN ork_claims c ON c.id = e.claim_id WHERE c.b24_task_id = $1 AND e.kind = 'b24_comment'`,
        [parentTask],
      );
      assert.equal(cnt.rows[0]!.n, "0");
    });

    it("completes subtask once, ignores duplicate update, reopens and completes again", async () => {
      hookBodies.length = 0;
      subtaskTaskGetCalls.clear();
      const parentTask = 9120200;
      const subtaskB24 = 9120201;
      const { claimId } = await seedSubtask(parentTask, subtaskB24);
      installB24Handlers(subtaskB24, { status: 5 });
      await processB24TaskUpdated(db, subtaskB24);
      await processB24TaskUpdated(db, subtaskB24);
      assert.ok((subtaskTaskGetCalls.get(subtaskB24) ?? 0) >= 1);
      let done = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_subtask_completed'`,
        [claimId],
      );
      assert.equal(done.rows[0]!.n, "1");
      installB24Handlers(subtaskB24, { status: 3 });
      await processB24TaskUpdated(db, subtaskB24);
      installB24Handlers(subtaskB24, { status: 5 });
      await processB24TaskUpdated(db, subtaskB24);
      done = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_subtask_completed'`,
        [claimId],
      );
      assert.equal(done.rows[0]!.n, "2");
      const list = await agent("get", `/claims/${parentTask}/subtasks`);
      assert.ok(list.body.items[0].completed_at);
      await deliverDueAgentEvents(db);
      assert.equal(hookBodies.filter((b) => b.event === "claim.b24_subtask_completed").length, 2);
    });

    it("ingests new subtask files once and skips lk initial attachments", async () => {
      const parentTask = 9120300;
      const subtaskB24 = 9120301;
      const claimId = await seedClaim(parentTask);
      const initialAtt = await seedAttachment(claimId, 70010);
      await db.query(
        `INSERT INTO ork_claim_subtasks (
           claim_id, idempotency_key, b24_task_id, assignee_b24_user_id, assignee_label,
           title, description, attachment_ids, status
         ) VALUES ($1::uuid, 'files', $2, $3, 'Эксперт', 'Файлы', '', $4::jsonb, 'created')`,
        [claimId, subtaskB24, EXPERT_B24_ID, JSON.stringify([initialAtt])],
      );
      installB24Handlers(subtaskB24, { status: 3, webdav: ["n70010", "n70011"] });
      await processB24TaskUpdated(db, subtaskB24);
      await processB24TaskUpdated(db, subtaskB24);
      const filesEv = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events WHERE claim_id = $1::uuid AND kind = 'b24_subtask_files'`,
        [claimId],
      );
      assert.equal(filesEv.rows[0]!.n, "1");
      const att = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_attachments WHERE claim_id = $1::uuid AND b24_file_id = 88042`,
        [claimId],
      );
      assert.equal(att.rows[0]!.n, "1");
    });

    it("ignores subtask events for archived claim and unrelated task comment", async () => {
      const parentTask = 9120400;
      const subtaskB24 = 9120401;
      const claimId = await seedSubtask(parentTask, subtaskB24).then((x) => x.claimId);
      await db.query(`UPDATE ork_claims SET archived_at = NOW(), archive_reason = 't' WHERE id = $1::uuid`, [claimId]);
      installB24Handlers(subtaskB24, {
        commentList: [{ ID: "701", AUTHOR_ID: "88177", POST_MESSAGE: "x" }],
      });
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: subtaskB24,
        commentId: 701,
        commentItemId: 701,
        messageId: null,
        viaTaskChat: false,
      });
      const stranger = 9120499;
      installB24Handlers(stranger, {
        commentList: [{ ID: "702", AUTHOR_ID: "88177", POST_MESSAGE: "чужая" }],
      });
      await processB24CommentAdded(db, {
        kind: "ONTASKCOMMENTADD",
        taskId: stranger,
        commentId: 702,
        commentItemId: 702,
        messageId: null,
        viaTaskChat: false,
      });
      const cnt = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_events
          WHERE claim_id = $1::uuid AND kind = 'b24_comment' AND payload->>'subtask_b24_task_id' IS NOT NULL`,
        [claimId],
      );
      assert.equal(cnt.rows[0]!.n, "0");
    });
  });
});