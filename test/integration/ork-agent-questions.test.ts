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
import { addWorkMinutes } from "../../src/ork/agent-questions-work-deadline";
import { handleOrkTelegramQuestionPendingAttachment } from "../../src/ork/messenger/question-handlers";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];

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
    await resetPoolForTests();
    await prepareDatabase(url);
    await resetPoolForTests();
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
       VALUES ($1::uuid, 'ork_executor', 501102, TRUE), ($2::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role=EXCLUDED.ork_role, b24_user_id=EXCLUDED.b24_user_id, active=TRUE`,
      [addresseeId, coordinatorId],
    );
    await db.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO NOTHING`,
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

  it("open question without agent_blocks row appears in agent_work", async () => {
    const taskId = 1096111;
    await agent("put", `/claims/${taskId}`).send({
      ...claimBody(taskId),
      current_agent_code: "coordinator",
      agent_blocks: [],
    });
    await agent("post", "/questions").send(questionBody(taskId, { question: "Без блока агента?" }));
    const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    const claimId = claim.rows[0]!.id;
    const card = await lk("get", `/claims/${claimId}`, "coord");
    assert.equal(card.status, 200);
    assert.equal(card.body.agent_work.rows.length, 1);
    const row = card.body.agent_work.rows[0];
    assert.equal(row.agent_code, "coordinator");
    assert.equal(row.status, "waiting");
    assert.equal(row.text_label, "question");
    assert.match(row.text, /Без блока/);
    assert.equal(row.task, null);
    assert.equal(card.body.agent_work.summary.waiting, 1);
  });

  it("open question is reflected in claim agent_work rows", async () => {
    const taskId = 1096110;
    await agent("put", `/claims/${taskId}`).send({
      ...claimBody(taskId),
      current_agent_code: "coordinator",
      agent_blocks: [
        {
          agent: "coordinator",
          title: "Координатор",
          text: "Ведём претензию",
          updated_at: "2026-12-10T12:00:00+03:00",
          status: "working",
        },
      ],
    });
    const created = await agent("post", "/questions").send(questionBody(taskId, { question: "Уточните срок поставки?" }));
    assert.equal(created.status, 201, created.text);
    const qid = created.body.question_id as string;
    const claim = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    const claimId = claim.rows[0]!.id;
    const card = await lk("get", `/claims/${claimId}`, "coord");
    assert.equal(card.status, 200);
    const row = card.body.agent_work.rows.find((r: { agent_code: string }) => r.agent_code === "coordinator");
    assert.ok(row);
    assert.equal(row.status, "waiting");
    assert.equal(row.text_label, "question");
    assert.match(row.text, /Уточните срок/);
    assert.equal(row.needs.length, 1);
    assert.equal(row.needs[0].what, "ответить на вопрос агента");
    assert.equal(row.needs[0].mine, false);
    const cardAddr = await lk("get", `/claims/${claimId}`, "addr");
    const rowAddr = cardAddr.body.agent_work.rows.find((r: { agent_code: string }) => r.agent_code === "coordinator");
    assert.equal(rowAddr.needs[0].mine, true);
    await lk("post", `/agent-questions/${qid}/answer`, "addr").send({ option_key: "o1", remember: false });
    const after = await lk("get", `/claims/${claimId}`, "coord");
    const rowAfter = after.body.agent_work.rows.find((r: { agent_code: string }) => r.agent_code === "coordinator");
    assert.notEqual(rowAfter.text_label, "question");
    assert.ok(!rowAfter.needs.some((n: { what: string }) => n.what === "ответить на вопрос агента"));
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

  it("P1 question goes to ORK head even if agent names someone else", async () => {
    const task = 880190;
    await agent("put", `/claims/${task}`).send({ ...claimBody(task), stage: "P1" }).expect(201);
    const p1 = await agent("post", "/questions").send(questionBody(task, { stage: "P1" })).expect(201);
    assert.equal(p1.body.addressee.name, "Координатор ОРК");
    const row = await db.query<{ addressee_user_id: string; addressee_source: string }>(
      `SELECT addressee_user_id::text, addressee_source FROM ork_agent_questions WHERE id = $1`,
      [p1.body.question_id],
    );
    assert.deepEqual(row.rows[0], { addressee_user_id: coordinatorId, addressee_source: "stage_role" });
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

    const second = await agent("post", "/questions").send({
      ...questionBody(taskId),
      question: "Уточните срок поставки",
    });
    assert.equal(second.status, 201, second.text);
    const qid2 = second.body.question_id as string;

    const cardOpen = await lk("get", `/claims/${claimId}`, "addr");
    assert.equal(cardOpen.body.agent_question?.status, "open");
    assert.equal(cardOpen.body.agent_question?.id, qid2);

    await lk("post", "/claims/archive", "coord").send({ claim_ids: [claimId], reason: "тест" });
    const statuses = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM ork_agent_questions WHERE id = ANY($1::text[]) ORDER BY created_at`,
      [[qid, qid2]],
    );
    assert.deepEqual(
      statuses.rows.map((r) => r.status),
      ["answered", "cancelled"],
    );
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
    const workStart = "09:00";
    const workEnd = "18:00";
    const createdAt = new Date("2026-06-15T07:00:00.000Z");
    await db.query(`UPDATE ork_agent_questions SET created_at = $2, test_mode = FALSE WHERE id = $1`, [qid, createdAt]);
    const remindAt = addWorkMinutes(createdAt, ORK_QUESTION_REMIND_MINUTES, workStart, workEnd);
    setOrkReminderClockForTests(() => new Date(remindAt.getTime() + 60_000));
    await runOrkAgentQuestionRemindersOnce(db);
    const afterRemind = await db.query<{ reminded_at: Date | null }>(
      `SELECT reminded_at FROM ork_agent_questions WHERE id = $1`,
      [qid],
    );
    assert.ok(afterRemind.rows[0]?.reminded_at, "expected reminded_at on question");
    const remindedOnce = afterRemind.rows[0]!.reminded_at!;
    setOrkReminderClockForTests(() => new Date(remindAt.getTime() + 120_000));
    await runOrkAgentQuestionRemindersOnce(db);
    const afterSecond = await db.query<{ reminded_at: Date }>(
      `SELECT reminded_at FROM ork_agent_questions WHERE id = $1`,
      [qid],
    );
    assert.equal(afterSecond.rows[0]?.reminded_at?.getTime(), remindedOnce.getTime());
    const escalateAt = addWorkMinutes(createdAt, ORK_QUESTION_ESCALATE_MINUTES, workStart, workEnd);
    setOrkReminderClockForTests(() => new Date(escalateAt.getTime() + 60_000));
    hookBodies.length = 0;
    await runOrkAgentQuestionRemindersOnce(db);
    const afterEsc = await db.query<{ escalated_at: Date | null }>(
      `SELECT escalated_at FROM ork_agent_questions WHERE id = $1`,
      [qid],
    );
    assert.ok(afterEsc.rows[0]?.escalated_at, "expected escalated_at on question");
    const pool = (await import("../../src/db/pool")).getPool()!;
    await deliverDueAgentEvents(pool);
    assert.ok(hookBodies.some((h) => h.event === "question.escalated" && h.question_id === qid));
    setOrkReminderClockForTests(undefined);
  });

  it("Telegram pending attachment answers with file", async () => {
    const taskId = 1096105;
    const prevFetch = globalThis.fetch;
    const tgUser = "884422";
    process.env.TANBOT_TELEGRAM_ENABLED = "true";
    process.env.TANBOT_TELEGRAM_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
    process.env.TANBOT_TELEGRAM_LINK_TOKEN_PEPPER = "test-link-pepper-16b";
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    const qid = created.body.question_id as string;
    const expires = new Date(Date.now() + 60 * 60_000);
    await db.query(
      `INSERT INTO ork_agent_question_pending_replies
        (channel, messenger_user_id, question_id, lk_user_id, addressee_user_id, expires_at)
       VALUES ('telegram', $1, $2, $3::uuid, $3::uuid, $4)`,
      [tgUser, qid, addresseeId, expires],
    );
    let fetchCalls = 0;
    globalThis.fetch = async (input) => {
      fetchCalls += 1;
      const url = String(input);
      if (url.includes("getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/answer.pdf" } }), { status: 200 });
      }
      if (url.includes("documents/answer.pdf")) {
        return new Response(Buffer.from("%PDF-1.4 test"), { status: 200 });
      }
      return new Response("", { status: 404 });
    };
    try {
      const reply = await handleOrkTelegramQuestionPendingAttachment(db, {
        telegramUserId: tgUser,
        lkUserId: addresseeId,
        lkUserName: "Адресат вопроса",
        fileId: "AgACAgIAAxk",
        fileName: "answer.pdf",
        kind: "file",
        ownText: "Комментарий к файлу",
      });
      assert.equal(reply, "Ответ принят.");
      assert.ok(fetchCalls >= 2);
      const row = await db.query<{ status: string; answered_channel: string | null; answer_text: string }>(
        `SELECT status, answered_channel, answer_text FROM ork_agent_questions WHERE id = $1`,
        [qid],
      );
      assert.equal(row.rows[0]?.status, "answered");
      assert.equal(row.rows[0]?.answered_channel, "telegram");
      assert.equal(row.rows[0]?.answer_text, "Комментарий к файлу");
      const files = await db.query(`SELECT 1 FROM ork_agent_question_files WHERE question_id = $1`, [qid]);
      assert.ok(files.rowCount && files.rowCount > 0);
    } finally {
      globalThis.fetch = prevFetch;
      delete process.env.TANBOT_TELEGRAM_BOT_TOKEN;
      delete process.env.TANBOT_TELEGRAM_ENABLED;
      delete process.env.TANBOT_TELEGRAM_LINK_TOKEN_PEPPER;
    }
  });

  it("Telegram pending attachment without caption uses default answer text", async () => {
    const taskId = 1096106;
    const prevFetch = globalThis.fetch;
    const tgUser = "884423";
    process.env.TANBOT_TELEGRAM_ENABLED = "true";
    process.env.TANBOT_TELEGRAM_BOT_TOKEN = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
    process.env.TANBOT_TELEGRAM_LINK_TOKEN_PEPPER = "test-link-pepper-16b";
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId));
    const qid = created.body.question_id as string;
    const expires = new Date(Date.now() + 60 * 60_000);
    await db.query(
      `INSERT INTO ork_agent_question_pending_replies
        (channel, messenger_user_id, question_id, lk_user_id, addressee_user_id, expires_at)
       VALUES ('telegram', $1, $2, $3::uuid, $3::uuid, $4)`,
      [tgUser, qid, addresseeId, expires],
    );
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("getFile")) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: "documents/plain.pdf" } }), { status: 200 });
      }
      if (url.includes("documents/plain.pdf")) {
        return new Response(Buffer.from("%PDF-1.4 nocap"), { status: 200 });
      }
      return new Response("", { status: 404 });
    };
    try {
      const reply = await handleOrkTelegramQuestionPendingAttachment(db, {
        telegramUserId: tgUser,
        lkUserId: addresseeId,
        lkUserName: "Адресат вопроса",
        fileId: "AgACAgIAAxdoc",
        fileName: "plain.pdf",
        kind: "file",
      });
      assert.equal(reply, "Ответ принят.");
      const row = await db.query<{ answer_text: string }>(`SELECT answer_text FROM ork_agent_questions WHERE id = $1`, [qid]);
      assert.equal(row.rows[0]?.answer_text, "См. вложение");
    } finally {
      globalThis.fetch = prevFetch;
      delete process.env.TANBOT_TELEGRAM_BOT_TOKEN;
      delete process.env.TANBOT_TELEGRAM_ENABLED;
      delete process.env.TANBOT_TELEGRAM_LINK_TOKEN_PEPPER;
    }
  });
});