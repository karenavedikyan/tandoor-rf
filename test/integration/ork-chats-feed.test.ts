import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";

let db: Pool;
let app: express.Application;
let databaseUrl: string;
let executorId = "";
let expertId = "";
let managerUserId = "";
const cookies: Record<string, string> = {};

describe("ork chats work feed API", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, { ORK_ENABLED: "true" });
    resetClaimChatSchemaCacheForTests();
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    const exec = await createTestUser({
      databaseUrl,
      email: "ork-feed-exec@test.local",
      password: PASSWORD,
      fullName: "ОРК исполнитель",
      role: "manager",
    });
    executorId = exec.id;
    const mgr = await createTestUser({
      databaseUrl,
      email: "ork-feed-mgr@test.local",
      password: PASSWORD,
      fullName: "Менеджер без ОРК",
      role: "manager",
    });
    managerUserId = mgr.id;
    const expert = await createTestUser({
      databaseUrl,
      email: "ork-feed-expert@test.local",
      password: PASSWORD,
      fullName: "Эксперт ВХ",
      role: "manager",
    });
    expertId = expert.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       VALUES ($1::uuid, 'ork_executor', '{}'::text[], TRUE),
              ($2::uuid, 'project_expert', ARRAY['VH']::text[], TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, expert_categories = EXCLUDED.expert_categories, active = TRUE`,
      [executorId, expertId],
    );
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Агент ОРК', 'Вести претензию', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET title = 'Агент ОРК', section = 'ork', active = TRUE`,
    );
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["exec", "ork-feed-exec@test.local"],
      ["mgr", "ork-feed-mgr@test.local"],
      ["expert", "ork-feed-expert@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
  });

  after(async () => {
    await db.end();
  });

  it("feed/stages composition, manager isolation, contact masking", async () => {
    const claimId = "00000000-0000-4000-8000-00000000f301";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, category, test_mode, responsible_user_id)
       VALUES ($1::uuid, '301', 'Лента ОРК', 900301, 'P2', 'VH', true, $2::uuid)`,
      [claimId, executorId],
    );
    const t0 = new Date("2026-01-01T10:00:00.000Z");
    const t1 = new Date("2026-01-01T11:00:00.000Z");
    const t2 = new Date("2026-01-01T12:00:00.000Z");
    const t3 = new Date("2026-01-01T13:00:00.000Z");
    const appr = await db.query<{ id: number }>(
      `INSERT INTO ork_approvals (id, claim_id, stage, agent_code, question, status, test_mode)
       VALUES ('apr_feed301x', $1::uuid, 'P2', 'coordinator', 'Нужно решение?', 'pending', true)
       RETURNING id`,
      [claimId],
    );
    await db.query(
      `INSERT INTO ork_approval_approvers (approval_id, user_id, ork_role, reason)
       VALUES ($1, $2::uuid, 'manager', 'requested')`,
      [appr.rows[0]!.id, managerUserId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, agent_code, payload, created_at)
       VALUES ($1::uuid, 'claim_upsert', '', 'ИИ-агент ОРК', 'coordinator', '{"stage":"P1"}'::jsonb, $2),
              ($1::uuid, 'claim_upsert', '', 'ИИ-агент ОРК', 'coordinator', '{"stage":"P2"}'::jsonb, $3),
              ($1::uuid, 'agent_log', 'Шаг агента', 'ИИ-агент ОРК', 'coordinator', '{}'::jsonb, $4),
              ($1::uuid, 'approval_decision', 'Согласовано', 'ОРК исполнитель', NULL, '{}'::jsonb, $5),
              ($1::uuid, 'comment', 'Не в ленте', 'ОРК исполнитель', NULL, '{}'::jsonb, $5),
              ($1::uuid, 'agent_question_created', 'вопрос', 'ИИ-агент ОРК', NULL, '{}'::jsonb, $5),
              ($1::uuid, 'claim_intake_human', 'Поле «Контакт клиента»: заполнено: secret@corp.test', 'ОРК исполнитель', NULL, '{}'::jsonb, $5)`,
      [claimId, t0, t1, t2, t3],
    );

    const execChat = await request(app)
      .get(`/api/ork/claims/${claimId}/chat`)
      .set({ Origin: ORIGIN, Cookie: cookies.exec! });
    assert.equal(execChat.status, 200);
    assert.equal(execChat.body.show_work_feed, true);
    assert.equal(execChat.body.feed.length, 2);
    assert.ok(execChat.body.feed.some((r: { type: string }) => r.type === "work"));
    assert.ok(execChat.body.feed.some((r: { type: string; text: string }) => r.type === "system" && r.text === "Согласовано"));
    assert.ok(!execChat.body.feed.some((r: { text: string }) => r.text === "Не в ленте"));
    assert.equal(execChat.body.stages.length, 2);
    assert.match(execChat.body.stages[0].title, /^Принята из Битрикс24 · /);
    assert.match(execChat.body.stages[0].title, /Приём претензии/);
    assert.equal(execChat.body.stages[0].stage, "P1");
    assert.equal(execChat.body.feed[0].agent_title, "Агент ОРК");

    const mgrChat = await request(app)
      .get(`/api/ork/claims/${claimId}/chat`)
      .set({ Origin: ORIGIN, Cookie: cookies.mgr! });
    assert.equal(mgrChat.status, 200);
    assert.equal(mgrChat.body.show_work_feed, false);
    assert.deepEqual(mgrChat.body.feed, []);
    assert.deepEqual(mgrChat.body.stages, []);

    const maskedClaim = "00000000-0000-4000-8000-00000000f302";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, category, test_mode, responsible_user_id)
       VALUES ($1::uuid, '302', 'Маска', 900302, 'P1', 'VH', true, $2::uuid)`,
      [maskedClaim, executorId],
    );
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload, created_at)
       VALUES ($1::uuid, 'claim_stage_human', 'Этап вручную', 'Менеджер', '{}'::jsonb, NOW()),
              ($1::uuid, 'claim_intake_human', 'Поле «Контакт клиента»: заполнено: +79991112233', 'Менеджер', '{}'::jsonb, NOW())`,
      [maskedClaim],
    );
    const execMask = await request(app)
      .get(`/api/ork/claims/${maskedClaim}/chat`)
      .set({ Origin: ORIGIN, Cookie: cookies.exec! });
    assert.equal(execMask.body.feed.length, 1);
    assert.equal(execMask.body.feed[0].text, "Этап вручную");
    const expertClaim = await request(app)
      .get(`/api/ork/claims/${maskedClaim}`)
      .set({ Origin: ORIGIN, Cookie: cookies.expert! });
    assert.equal(expertClaim.status, 200);
    const intakeEv = expertClaim.body.events.find((e: { kind: string }) => e.kind === "claim_intake_human");
    assert.ok(intakeEv);
    assert.match(intakeEv.text, /заполнено\./);
    assert.ok(!intakeEv.text.includes("+7999"));
  });
});