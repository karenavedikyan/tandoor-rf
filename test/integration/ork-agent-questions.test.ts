import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests, deliverDueAgentEvents } from "../../src/ork/agent-webhook";
import {
  runOrkAgentQuestionRemindersOnce,
  setOrkReminderClockForTests,
} from "../../src/ork/reminder-scheduler";
import { ORK_QUESTION_ESCALATE_MINUTES, ORK_QUESTION_REMIND_MINUTES } from "../../src/ork/agent-questions/constants";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = {};

function agent(method: "put" | "post" | "get", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 501101 },
    fields: { product: "Дверь" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
  };
}

function questionBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    kind: "decision",
    question: "Как поступить с браком?",
    options: [
      { key: "o1", label: "Замена" },
      { key: "o2", label: "Отказ" },
    ],
    addressee_b24_id: 501102,
    ...over,
  };
}

describe("ORK agent questions", { concurrency: false }, () => {
  let addresseeId = "";
  let coordinatorId = "";

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 3 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    const addr = await createTestUser({
      databaseUrl: url,
      email: "ork-aq-addr@test.local",
      password: PASSWORD,
      fullName: "Адресат вопроса",
      role: "manager",
    });
    addresseeId = addr.id;
    const coord = await createTestUser({
      databaseUrl: url,
      email: "ork-aq-coord@test.local",
      password: PASSWORD,
      fullName: "Координатор ОРК",
      role: "admin",
    });
    coordinatorId = coord.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 501102, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', b24_user_id=501102, active=TRUE`,
      [addresseeId],
    );
    await db.query(`UPDATE users SET b24_user_id = 501102 WHERE id = $1::uuid`, [addresseeId]);
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["addr", "ork-aq-addr@test.local"],
      ["coord", "ork-aq-coord@test.local"],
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
    setOrkReminderClockForTests(undefined);
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("POST /questions creates open question (SQL addressee profile join)", async () => {
    const taskId = 1096101;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    assert.equal(created.status, 201, created.text);
    assert.match(created.body.question_id, /^aq_/);
    assert.equal(created.body.status, "open");
    assert.equal(created.body.addressee.name, "Адресат вопроса");
    assert.equal(created.body.addressee.b24_user_id, 501102);
  });

  it("end-to-end: create, LK answer, cancel on archive", async () => {
    const taskId = 1096102;
    hookBodies.length = 0;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    const qid = created.body.question_id as string;
    const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    const claimId = claim.rows[0]!.id;

    const answer = await lk("post", `/agent-questions/${qid}/answer`, "addr").send({
      option_key: "o1",
      remember: false,
    });
    assert.equal(answer.status, 200, answer.text);

    const second = await agent("post", "/questions").send(questionBody(taskId));
    assert.equal(second.status, 409);

    const card = await lk("get", `/claims/${claimId}`, "addr");
    assert.equal(card.body.agent_question?.status, "answered");

    await lk("post", "/claims/archive", "coord").send({ claim_ids: [claimId], reason: "тест" });
    const open = await db.query(`SELECT status FROM ork_agent_questions WHERE id = $1`, [qid]);
    assert.equal(open.rows[0]?.status, "answered");
  });

  it("manual remind and reassignment", async () => {
    const taskId = 1096103;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    const qid = created.body.question_id as string;
    const remind = await lk("post", `/agent-questions/${qid}/remind`, "coord").send({});
    assert.equal(remind.status, 200, remind.text);
    const reassign = await lk("post", `/agent-questions/${qid}/reassign`, "coord").send({ user_id: coordinatorId });
    assert.equal(reassign.status, 200, reassign.text);
    const row = await db.query<{ addressee_user_id: string }>(
      `SELECT addressee_user_id::text FROM ork_agent_questions WHERE id = $1`,
      [qid],
    );
    assert.equal(row.rows[0]?.addressee_user_id, coordinatorId);
  });

  it("scheduler remind and escalate respect work settings", async () => {
    const taskId = 1096104;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    const qid = created.body.question_id as string;
    await db.query(
      `INSERT INTO user_work_settings (user_id, work_start, work_end)
       VALUES ($1::uuid, '09:00', '18:00')
       ON CONFLICT (user_id) DO UPDATE SET work_start='09:00', work_end='18:00'`,
      [addresseeId],
    );
    const qRow = await db.query<{ created_at: Date }>(`SELECT created_at FROM ork_agent_questions WHERE id = $1`, [qid]);
    const createdAt = qRow.rows[0]!.created_at;
    const remindAt = new Date(createdAt.getTime() + ORK_QUESTION_REMIND_MINUTES * 60_000 + 60_000);
    setOrkReminderClockForTests(() => remindAt);
    const s1 = await runOrkAgentQuestionRemindersOnce(db);
    assert.equal(s1.reminded, 1);
    const s2 = await runOrkAgentQuestionRemindersOnce(db);
    assert.equal(s2.reminded, 0);
    const escAt = new Date(createdAt.getTime() + ORK_QUESTION_ESCALATE_MINUTES * 60_000 + 60_000);
    setOrkReminderClockForTests(() => escAt);
    hookBodies.length = 0;
    const s3 = await runOrkAgentQuestionRemindersOnce(db);
    assert.equal(s3.escalated, 1);
    const pool = (await import("../../src/db/pool")).getPool()!;
    await deliverDueAgentEvents(pool);
    assert.ok(hookBodies.some((h) => h.event === "question.escalated" && h.question_id === qid));
    setOrkReminderClockForTests(undefined);
  });
});