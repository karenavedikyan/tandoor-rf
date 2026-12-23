import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
let databaseUrl: string;
let ownerId = "";
let otherId = "";
let thirdId = "";
let noProfileId = "";
let lkAdminId = "";
let orkAdminId = "";
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];

function agent(method: "put" | "post" | "get", p: string) {
  return request(app)[method](`/api/ork/v1${p}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "patch" | "delete", p: string, who: string, qs = "") {
  return request(app)[method](`/api/ork${p}${qs}`).set({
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

async function newClaim(taskId: number, responsible: string | null = ownerId) {
  await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
  const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
    .id;
  if (responsible) {
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [responsible, claimId]);
  } else {
    await db.query(`UPDATE ork_claims SET responsible_user_id = NULL WHERE id = $1::uuid`, [claimId]);
  }
  return claimId;
}

describe("ork claim chat common members (5b)", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: "agent-webhook-token-123",
    });
    resetClaimChatSchemaCacheForTests();
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', '', 1, TRUE),
              ('intake_bot', 'ork', 'Приёмщик', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE, section = 'ork'`,
    );
    ownerId = (await createTestUser({ databaseUrl, email: "cm5b-owner@test.local", password: PASSWORD, fullName: "Владелец", role: "manager" })).id;
    otherId = (await createTestUser({ databaseUrl, email: "cm5b-other@test.local", password: PASSWORD, fullName: "Другой ОРК", role: "manager" })).id;
    thirdId = (await createTestUser({ databaseUrl, email: "cm5b-third@test.local", password: PASSWORD, fullName: "Третий", role: "manager" })).id;
    noProfileId = (await createTestUser({ databaseUrl, email: "cm5b-noprofile@test.local", password: PASSWORD, fullName: "Без ОРК", role: "manager" })).id;
    lkAdminId = (await createTestUser({ databaseUrl, email: "cm5b-lkadmin@test.local", password: PASSWORD, fullName: "Админ ЛК", role: "admin" })).id;
    orkAdminId = (await createTestUser({ databaseUrl, email: "cm5b-orkadmin@test.local", password: PASSWORD, fullName: "ОРК Админ", role: "manager" })).id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES
        ($1::uuid, 'ork_head', TRUE), ($2::uuid, 'ork_head', TRUE), ($3::uuid, 'ork_head', TRUE), ($4::uuid, 'ork_admin', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ownerId, otherId, thirdId, orkAdminId],
    );
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["owner", "cm5b-owner@test.local"],
      ["other", "cm5b-other@test.local"],
      ["third", "cm5b-third@test.local"],
      ["noprofile", "cm5b-noprofile@test.local"],
      ["lkadmin", "cm5b-lkadmin@test.local"],
      ["orkadmin", "cm5b-orkadmin@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN }).send({ email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
    setOrkWebhookFetchForTests((async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("computed leader, writer, responsible are listed and not removable", async () => {
    const claimId = await newClaim(8821001);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "в общую" });
    await lk("post", `/claims/${claimId}/chat`, "other").send({ text: "ответ other" });
    const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    assert.equal(mem.status, 200);
    const coord = mem.body.agents.find((a: { code: string }) => a.code === "coordinator");
    assert.ok(coord);
    assert.equal(coord.removable, false);
    const ownerUser = mem.body.users.find((u: { user_id: string }) => u.user_id === ownerId);
    const otherUser = mem.body.users.find((u: { user_id: string }) => u.user_id === otherId);
    assert.ok(ownerUser?.is_responsible);
    assert.equal(ownerUser?.removable, false);
    assert.ok(otherUser);
    assert.equal(otherUser?.removable, false);
    const rm = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      remove_user_ids: [otherId],
      remove_agent_codes: ["coordinator"],
    });
    assert.equal(rm.status, 422);
  });

  it("foreign group agent not in common members or agent list", async () => {
    const claimId = await newClaim(8821002);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["intake_bot"],
      user_ids: [],
    });
    const threadId = Number(created.body.thread_id);
    await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "в группе" });
    const mem = await lk("get", `/claims/${claimId}/chat/members`, "other");
    assert.ok(!mem.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
    const threads = await lk("get", `/claims/${claimId}/chat/threads`, "other");
    assert.ok(!threads.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
  });

  it("add and remove manual agent and employee; dedupe; re-add event", async () => {
    const claimId = await newClaim(8821003);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "старт" });
    hookBodies.length = 0;
    const add = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      add_agent_codes: ["intake_bot"],
      add_user_ids: [thirdId],
    });
    assert.equal(add.status, 200);
    const memDb = await db.query<{ code: string | null }>(
      `SELECT m.agent_code AS code FROM ork_claim_chat_thread_members m
        JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
       WHERE t.claim_id = $1::uuid AND m.manual_common AND m.removed_at IS NULL`,
      [claimId],
    );
    assert.ok(memDb.rows.some((r) => r.code === "intake_bot"));
    await deliverDueAgentEvents(db, 20);
    const joinedRow = await db.query<{ status: string; payload: { agent_code?: string; thread?: { kind: string } } }>(
      `SELECT status, payload FROM ork_agent_webhook_outbox
        WHERE event_type = 'claim.chat_joined' AND payload->>'claim_id' = $1 LIMIT 1`,
      [claimId],
    );
    assert.equal(joinedRow.rowCount, 1);
    assert.equal(joinedRow.rows[0]?.status, "delivered");
    assert.equal(joinedRow.rows[0]?.payload?.agent_code, "intake_bot");
    assert.equal(joinedRow.rows[0]?.payload?.thread?.kind, "common");
    const mem1 = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    assert.equal(mem1.body.agents.filter((a: { code: string }) => a.code === "intake_bot").length, 1);
    assert.ok(mem1.body.agents.find((a: { code: string }) => a.code === "intake_bot")?.removable);
    const dup = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      add_agent_codes: ["intake_bot"],
      add_user_ids: [thirdId],
    });
    assert.equal(dup.status, 200);
    const threads = await lk("get", `/claims/${claimId}/chat/threads`, "other");
    assert.ok(threads.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      remove_agent_codes: ["intake_bot"],
      remove_user_ids: [thirdId],
    });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] });
    await deliverDueAgentEvents(db, 20);
    const outbox = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox
        WHERE event_type = 'claim.chat_joined' AND payload->>'claim_id' = $1`,
      [claimId],
    );
    assert.ok(Number(outbox.rows[0]?.n) >= 2);
  });

  it("manual member who writes becomes non-removable once", async () => {
    const claimId = await newClaim(8821004);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_user_ids: [thirdId] });
    await lk("post", `/claims/${claimId}/chat`, "third").send({ text: "третий пишет" });
    const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    assert.equal(mem.body.users.filter((u: { user_id: string }) => u.user_id === thirdId).length, 1);
    assert.equal(mem.body.users.find((u: { user_id: string }) => u.user_id === thirdId)?.removable, false);
  });

  it("rights: read vs write; invalid uuid; employee without ork right", async () => {
    const claimId = await newClaim(8821005);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    const read = await lk("get", `/claims/${claimId}/chat/members`, "other");
    assert.equal(read.status, 200);
    const patchDenied = await lk("patch", `/claims/${claimId}/chat/members`, "noprofile").send({
      add_agent_codes: ["intake_bot"],
    });
    assert.equal(patchDenied.status, 403);
    const badUuid = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      add_user_ids: ["not-uuid"],
    });
    assert.equal(badUuid.status, 422);
    const noRight = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_user_ids: [noProfileId] });
    assert.equal(noRight.status, 422);
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    assert.equal((await lk("get", `/claims/${claimId}/chat/members`, "owner")).status, 200);
    assert.equal(
      (await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] })).status,
      409,
    );
  });

  it("system line in feed only; excluded from messages and chats list", async () => {
    const claimId = await newClaim(8821006);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "видимое" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] });
    const chat = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.ok(chat.body.show_work_feed);
    assert.ok(chat.body.feed?.some((f: { type: string; text: string }) => f.type === "system" && f.text.startsWith("Добавлены:")));
    assert.ok(!chat.body.messages.some((m: { text: string }) => m.text.startsWith("Добавлены:")));
    const list = await request(app).get("/api/ork/chats").set({ Origin: ORIGIN, Cookie: cookies.owner! });
    const row = list.body.items?.find((i: { id: string }) => i.id === claimId);
    assert.equal(row?.last_message_text, "видимое");
    const hist = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_events e
        JOIN ork_claim_chat_messages m ON FALSE
       WHERE e.claim_id = $1::uuid AND e.kind = 'agent_log'`,
      [claimId],
    );
    void hist;
    const agentMsgs = await agent("get", `/claims/8821006/chat`);
    assert.ok(!JSON.stringify(agentMsgs.body).includes("Добавлены:"));
  });

  it("exp5a re-adding member who lost rights does not block patch", async () => {
    const claimId = await newClaim(8821007);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_user_ids: [otherId] });
    await db.query(`UPDATE ork_profiles SET active = FALSE WHERE user_id = $1::uuid`, [otherId]);
    try {
      const patch = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
        add_user_ids: [otherId],
        add_agent_codes: ["intake_bot"],
      });
      assert.equal(patch.status, 200);
    } finally {
      await db.query(`UPDATE ork_profiles SET active = TRUE WHERE user_id = $1::uuid`, [otherId]);
    }
  });

  it("exp5a role_label ork role and is_responsible false", async () => {
    const claimId = await newClaim(8821008, null);
    const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    assert.ok(mem.body.users.every((u: { is_responsible: boolean | null }) => u.is_responsible === false));
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_user_ids: [orkAdminId] });
    const mem2 = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    const adm = mem2.body.users.find((u: { user_id: string }) => u.user_id === orkAdminId);
    assert.equal(adm?.role_label, "Администратор раздела");
    const claimId2 = await newClaim(8821009, noProfileId);
    await lk("post", `/claims/${claimId2}/chat`, "owner").send({ text: "x" });
    const cand = await lk("get", `/claims/${claimId2}/chat/candidates`, "owner");
    const lkAdm = cand.body.users.find((u: { user_id: string }) => u.user_id === lkAdminId);
    assert.equal(lkAdm?.role_label, "администратор");
  });

  it("exp5a concurrent patch merges additions", async () => {
    const claimId = await newClaim(8821010);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    const [p1, p2] = await Promise.all([
      lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] }),
      lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_user_ids: [thirdId] }),
    ]);
    assert.ok(p1.status === 200 && p2.status === 200);
    const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
    assert.ok(mem.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
    assert.ok(mem.body.users.some((u: { user_id: string }) => u.user_id === thirdId));
    const joined = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox
        WHERE event_type = 'claim.chat_joined' AND payload->>'claim_id' = $1`,
      [claimId],
    );
    assert.equal(joined.rows[0]?.n, "1");
  });

  it("exp5a agent reply_to common without thread_id stays in common", async () => {
    const claimId = await newClaim(8821011);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "цель" });
    const commonMsg = (
      await db.query<{ id: string }>(
        `SELECT m.id::text FROM ork_claim_chat_messages m
          JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
         WHERE m.claim_id = $1::uuid AND m.text = 'цель'`,
        [claimId],
      )
    ).rows[0]!.id;
    const r = await agent("post", `/claims/8821011/chat`).send({
      text: "ответ",
      agent_code: "coordinator",
      reply_to: Number(commonMsg),
    });
    assert.ok(r.status === 200 || r.status === 201);
    const chat = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.ok(chat.body.messages.some((m: { text: string }) => m.text === "ответ"));
  });

  type MemberSnap = {
    member_kind: string;
    agent_code: string | null;
    user_id: string | null;
    manual_common: boolean;
    added_by: string | null;
    added_at: string;
    removed_at: string | null;
  };

  async function loadCommonMemberSnap(claimId: string): Promise<MemberSnap[]> {
    const r = await db.query<{
      member_kind: string;
      agent_code: string | null;
      user_id: string | null;
      manual_common: boolean;
      added_by_user_id: string | null;
      added_at: Date;
      removed_at: Date | null;
    }>(
      `SELECT m.member_kind, m.agent_code, m.user_id::text, m.manual_common,
              m.added_by_user_id::text, m.added_at, m.removed_at
         FROM ork_claim_chat_thread_members m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
        WHERE t.claim_id = $1::uuid AND m.manual_common = TRUE
        ORDER BY m.member_kind, COALESCE(m.agent_code, ''), COALESCE(m.user_id::text, ''), m.added_at`,
      [claimId],
    );
    return r.rows.map((row) => ({
      member_kind: row.member_kind,
      agent_code: row.agent_code,
      user_id: row.user_id,
      manual_common: row.manual_common,
      added_by: row.added_by_user_id,
      added_at: row.added_at.toISOString(),
      removed_at: row.removed_at ? row.removed_at.toISOString() : null,
    }));
  }

  async function loadCommonSystemSnap(claimId: string) {
    const r = await db.query<{
      id: string;
      text: string;
      author_name: string;
      author_user_id: string | null;
      created_at: Date;
    }>(
      `SELECT m.id::text, m.text, m.author_name, m.author_user_id::text, m.created_at
         FROM ork_claim_chat_messages m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
        WHERE m.claim_id = $1::uuid AND m.message_kind = 'system'
        ORDER BY m.id`,
      [claimId],
    );
    return r.rows.map((row) => ({
      id: row.id,
      text: row.text,
      author_name: row.author_name,
      author_user_id: row.author_user_id,
      created_at: row.created_at.toISOString(),
    }));
  }

  it("rollback 117 common members restore after group shifts member ids", async () => {
    const claimId = await newClaim(8821020);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая до группы" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      add_agent_codes: ["intake_bot"],
      add_user_ids: [thirdId],
    });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ remove_user_ids: [thirdId] });
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "личная" });
    const group = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    assert.equal(group.status, 201);
    const snapMembers = await loadCommonMemberSnap(claimId);
    assert.ok(snapMembers.some((m) => m.agent_code === "intake_bot" && m.removed_at === null));
    assert.ok(snapMembers.some((m) => m.user_id === thirdId && m.removed_at !== null));
    const snapSys = await loadCommonSystemSnap(claimId);
    const snapDm = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND deleted_at IS NULL`,
      [claimId],
    );
    const snapGroup = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'group' AND deleted_at IS NULL`,
      [claimId],
    );

    const dir = resolveMigrationsDir();
    const down = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.down.sql"), "utf8");
    const up = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.sql"), "utf8");
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    await db.query(up);
    resetClaimChatSchemaCacheForTests();

    assert.deepEqual(await loadCommonMemberSnap(claimId), snapMembers);
    assert.deepEqual(await loadCommonSystemSnap(claimId), snapSys);
    assert.deepEqual(
      (
        await db.query<{ id: string }>(
          `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND deleted_at IS NULL`,
          [claimId],
        )
      ).rows,
      snapDm.rows,
    );
    assert.deepEqual(
      (
        await db.query<{ id: string }>(
          `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'group' AND deleted_at IS NULL`,
          [claimId],
        )
      ).rows,
      snapGroup.rows,
    );
  });

  it("patch add_user_ids skips computed writer who lost ork right", async () => {
    const claimId = await newClaim(8821021);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "старт" });
    await lk("post", `/claims/${claimId}/chat`, "other").send({ text: "писал другой" });
    await db.query(`UPDATE ork_profiles SET active = FALSE WHERE user_id = $1::uuid`, [otherId]);
    try {
      const patch = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
        add_user_ids: [otherId, thirdId],
      });
      assert.equal(patch.status, 200);
      const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
      assert.ok(mem.body.users.some((u: { user_id: string }) => u.user_id === thirdId));
      assert.equal(
        (
          await db.query<{ n: string }>(
            `SELECT COUNT(*)::text AS n FROM ork_claim_chat_thread_members m
              JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
             WHERE t.claim_id = $1::uuid AND m.member_kind = 'human' AND m.user_id = $2::uuid
               AND m.manual_common AND m.removed_at IS NULL`,
            [claimId, thirdId],
          )
        ).rows[0]?.n,
        "1",
      );
    } finally {
      await db.query(`UPDATE ork_profiles SET active = TRUE WHERE user_id = $1::uuid`, [otherId]);
    }
  });

  it("patch add_agent_codes skips inactive agent already manual member", async () => {
    const claimId = await newClaim(8821022);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] });
    await db.query(`UPDATE ork_agents SET active = FALSE WHERE code = 'intake_bot'`);
    try {
      const patch = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
        add_agent_codes: ["intake_bot"],
        add_user_ids: [thirdId],
      });
      assert.equal(patch.status, 200);
      const mem = await lk("get", `/claims/${claimId}/chat/members`, "owner");
      assert.ok(mem.body.users.some((u: { user_id: string }) => u.user_id === thirdId));
    } finally {
      await db.query(`UPDATE ork_agents SET active = TRUE WHERE code = 'intake_bot'`);
    }
  });

  it("patch rejects add and remove same agent in one request", async () => {
    const claimId = await newClaim(8821023);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "x" });
    await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({ add_agent_codes: ["intake_bot"] });
    const sysBefore = Number(
      (
        await db.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages m
            JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
           WHERE m.claim_id = $1::uuid AND m.message_kind = 'system'`,
          [claimId],
        )
      ).rows[0]?.n,
    );
    const outBefore = Number(
      (
        await db.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE event_type = 'claim.chat_joined'`,
        )
      ).rows[0]?.n,
    );
    const patch = await lk("patch", `/claims/${claimId}/chat/members`, "owner").send({
      add_agent_codes: ["intake_bot"],
      remove_agent_codes: ["intake_bot"],
    });
    assert.equal(patch.status, 422);
    const sysAfter = Number(
      (
        await db.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages m
            JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
           WHERE m.claim_id = $1::uuid AND m.message_kind = 'system'`,
          [claimId],
        )
      ).rows[0]?.n,
    );
    const outAfter = Number(
      (
        await db.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM ork_agent_webhook_outbox WHERE event_type = 'claim.chat_joined'`,
        )
      ).rows[0]?.n,
    );
    assert.equal(sysAfter, sysBefore);
    assert.equal(outAfter, outBefore);
    assert.ok(
      (
        await db.query<{ ok: string }>(
          `SELECT 1::text AS ok FROM ork_claim_chat_thread_members m
            JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
           WHERE t.claim_id = $1::uuid AND m.agent_code = 'intake_bot' AND m.removed_at IS NULL`,
          [claimId],
        )
      ).rows[0],
    );
  });
});