import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { ensureCommonThread } from "../../src/ork/claim-chat-common-thread";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
let databaseUrl: string;
let executorId = "";
let expertId = "";
const cookies: Record<string, string> = {};

function lk(who: string, q = "") {
  return request(app)
    .get(`/api/ork/chats?q=${encodeURIComponent(q)}`)
    .set({ Origin: ORIGIN, Cookie: cookies[who]! });
}

describe("ork chats list API", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, { ORK_ENABLED: "true", ORK_AGENT_API_KEY: AGENT_KEY });
    resetClaimChatSchemaCacheForTests();
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    const exec = await createTestUser({
      databaseUrl,
      email: "ork-chats-list-exec@test.local",
      password: PASSWORD,
      fullName: "Исполнитель чатов",
      role: "manager",
    });
    executorId = exec.id;
    const expert = await createTestUser({
      databaseUrl,
      email: "ork-chats-list-expert@test.local",
      password: PASSWORD,
      fullName: "Эксперт МК",
      role: "manager",
    });
    expertId = expert.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       VALUES ($1::uuid, 'ork_executor', '{}'::text[], TRUE),
              ($2::uuid, 'project_expert', ARRAY['MK']::text[], TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, expert_categories = EXCLUDED.expert_categories, active = TRUE`,
      [executorId, expertId],
    );
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["exec", "ork-chats-list-exec@test.local"],
      ["expert", "ork-chats-list-expert@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
  });

  after(async () => {
    await db.end();
  });

  it("filters visibility, lifecycle, search, and preview scope", async () => {
    const visibleId = "00000000-0000-4000-8000-00000000c101";
    const expertOnlyId = "00000000-0000-4000-8000-00000000c102";
    const archId = "00000000-0000-4000-8000-00000000c103";
    const delId = "00000000-0000-4000-8000-00000000c104";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, category, test_mode, responsible_user_id)
       VALUES ($1::uuid, '101', 'Альфа клиент', 900101, 'P1', 'VH', true, $5::uuid),
              ($2::uuid, '102', 'МК для эксперта', 900102, 'P1', 'MK', true, $5::uuid),
              ($3::uuid, '103', 'Архивный', 900103, 'P1', 'VH', true, $5::uuid),
              ($4::uuid, '104', 'Удалённый', 900104, 'P1', 'VH', true, $5::uuid)`,
      [visibleId, expertOnlyId, archId, delId, executorId],
    );
    await db.query(`UPDATE ork_claims SET archived_at = NOW() WHERE id = $1::uuid`, [archId]);
    await db.query(`UPDATE ork_claims SET deleted_at = NOW() WHERE id = $1::uuid`, [delId]);

    const commonId = await ensureCommonThread(db, visibleId);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Исполнитель чатов', 'видимое сообщение', 'user')`,
      [visibleId, commonId],
    );
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Система', 'служебное', 'system')`,
      [visibleId, commonId],
    );
    const dm = await db.query<{ id: string }>(
      `INSERT INTO ork_claim_chat_threads (claim_id, kind, dm_human_user_id, dm_agent_code)
       VALUES ($1::uuid, 'dm', $2::uuid, 'coordinator') RETURNING id::text`,
      [visibleId, executorId],
    );
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', 'Исполнитель', 'личное', 'user')`,
      [visibleId, Number(dm.rows[0]!.id)],
    );

    const list = await lk("exec");
    assert.equal(list.status, 200);
    const ids = (list.body.items as Array<{ id: string }>).map((r) => r.id);
    assert.ok(ids.includes(visibleId));
    assert.ok(ids.includes(expertOnlyId));
    assert.ok(!ids.includes(archId));
    assert.ok(!ids.includes(delId));

    const row = (list.body.items as Array<{ id: string; last_message_text: string | null }>).find((r) => r.id === visibleId);
    assert.equal(row?.last_message_text, "видимое сообщение");

    const byNo = await lk("exec", "101");
    assert.equal(byNo.body.items.length, 1);
    assert.equal(byNo.body.items[0].claim_no, "101");

    const byClient = await lk("exec", "альфа");
    assert.equal(byClient.body.items.length, 1);
    assert.equal(byClient.body.items[0].client_name, "Альфа клиент");

    const foreign = await lk("expert");
    assert.equal(foreign.status, 200);
    const foreignIds = (foreign.body.items as Array<{ id: string }>).map((r) => r.id);
    assert.ok(!foreignIds.includes(visibleId));
    assert.ok(foreignIds.includes(expertOnlyId));
  });

  it("GET claim chat questions: statuses, can_answer, visibility", async () => {
    const claimId = "00000000-0000-4000-8000-00000000c201";
    const hiddenId = "00000000-0000-4000-8000-00000000c202";
    const admin = await createTestUser({
      databaseUrl,
      email: "ork-chats-q-admin@test.local",
      password: PASSWORD,
      fullName: "Админ вопросов",
      role: "admin",
    });
    const addressee = await createTestUser({
      databaseUrl,
      email: "ork-chats-q-addr@test.local",
      password: PASSWORD,
      fullName: "Адресат вопроса",
      role: "manager",
    });
    const deputy = await createTestUser({
      databaseUrl,
      email: "ork-chats-q-dep@test.local",
      password: PASSWORD,
      fullName: "Заместитель",
      role: "manager",
    });
    const bystander = await createTestUser({
      databaseUrl,
      email: "ork-chats-q-other@test.local",
      password: PASSWORD,
      fullName: "Посторонний",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, expert_categories, active)
       VALUES ($1::uuid, 'ork_executor', '{}'::text[], TRUE),
              ($2::uuid, 'ork_executor', '{}'::text[], TRUE),
              ($3::uuid, 'ork_executor', '{}'::text[], TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [addressee.id, bystander.id, deputy.id],
    );
    await db.query(
      `INSERT INTO user_work_settings (user_id, work_start, work_end, absent, deputy_user_id)
       VALUES ($1::uuid, '09:00', '18:00', TRUE, $2::uuid)
       ON CONFLICT (user_id) DO UPDATE SET absent = TRUE, deputy_user_id = EXCLUDED.deputy_user_id`,
      [addressee.id, deputy.id],
    );
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, category, test_mode, responsible_user_id)
       VALUES ($1::uuid, '201', 'Вопросы чат', 900201, 'P4', 'VH', true, $2::uuid),
              ($3::uuid, '202', 'Скрытая МК', 900202, 'P4', 'MK', true, $2::uuid)`,
      [claimId, executorId, hiddenId],
    );
    await db.query(
      `INSERT INTO ork_agent_questions
         (id, claim_id, stage, agent_code, kind, question, options, addressee_user_id, addressee_source, status,
          answer_text, answered_by_user_id, answered_actor_label, answered_at, test_mode)
       VALUES
         ('aq_open00001', $1::uuid, 'P4', 'coordinator', 'decision', 'Открытый?', '[{"key":"o1","label":"Да","text":null,"kb_entry_id":null}]'::jsonb,
          $2::uuid, 'stage_role', 'open', NULL, NULL, NULL, NULL, true),
         ('aq_answ00002', $1::uuid, 'P4', 'coordinator', 'decision', 'Отвеченный?', '[]'::jsonb,
          $2::uuid, 'stage_role', 'answered', 'Готово', $2::uuid, 'Адресат вопроса', NOW(), true),
         ('aq_canc00003', $1::uuid, 'P4', 'coordinator', 'decision', 'Отменён?', '[]'::jsonb,
          $2::uuid, 'stage_role', 'cancelled', NULL, NULL, NULL, NULL, true)`,
      [claimId, addressee.id],
    );
    const extraCookies: Record<string, string> = {};
    for (const [key, email] of [
      ["admin", "ork-chats-q-admin@test.local"],
      ["addr", "ork-chats-q-addr@test.local"],
      ["dep", "ork-chats-q-dep@test.local"],
      ["other", "ork-chats-q-other@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      extraCookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
    function chatGet(who: string, id: string) {
      return request(app)
        .get(`/api/ork/claims/${id}/chat`)
        .set({ Origin: ORIGIN, Cookie: extraCookies[who] || cookies[who]! });
    }
    const addrChat = await chatGet("addr", claimId);
    assert.equal(addrChat.status, 200);
    assert.equal(addrChat.body.questions.length, 2);
    const openQ = addrChat.body.questions.find((q: { id: string }) => q.id === "aq_open00001");
    assert.ok(openQ?.can_answer);
    const ansQ = addrChat.body.questions.find((q: { id: string }) => q.id === "aq_answ00002");
    assert.equal(ansQ?.status, "answered");
    assert.equal(ansQ?.can_answer, false);

    const depChat = await chatGet("dep", claimId);
    assert.equal(depChat.body.questions.find((q: { id: string }) => q.id === "aq_open00001")?.can_answer, true);

    const adminChat = await chatGet("admin", claimId);
    assert.equal(adminChat.body.questions.find((q: { id: string }) => q.id === "aq_open00001")?.can_answer, true);

    const otherChat = await chatGet("other", claimId);
    assert.equal(otherChat.body.questions.find((q: { id: string }) => q.id === "aq_open00001")?.can_answer, false);

    const hidden = await chatGet("exec", hiddenId);
    assert.equal(hidden.status, 200);
    const foreign = await chatGet("expert", claimId);
    assert.ok(foreign.status === 403 || foreign.status === 404);
  });

  it("GET claim chat adds mine on human messages", async () => {
    const claimId = "00000000-0000-4000-8000-00000000c105";
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, stage, test_mode, responsible_user_id)
       VALUES ($1::uuid, '105', 'Mine', 900105, 'P1', true, $2::uuid)`,
      [claimId, executorId],
    );
    const tid = await ensureCommonThread(db, claimId);
    await db.query(
      `INSERT INTO ork_claim_chat_messages (claim_id, thread_id, stage, author_kind, author_user_id, author_name, text, message_kind)
       VALUES ($1::uuid, $2, 'P1', 'human', $3::uuid, 'Исполнитель чатов', 'моё', 'user')`,
      [claimId, tid, executorId],
    );
    const chat = await request(app)
      .get(`/api/ork/claims/${claimId}/chat`)
      .set({ Origin: ORIGIN, Cookie: cookies.exec! });
    assert.equal(chat.status, 200);
    assert.equal(chat.body.messages[0].mine, true);
    assert.equal(chat.body.messages[0].author_user_id, undefined);
  });
});