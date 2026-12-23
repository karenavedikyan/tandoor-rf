import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { ORK_GROUP_THREAD_BODY_PREFIX } from "../../src/ork/claim-lk-event-types";
import { buildAutoGroupTitle } from "../../src/ork/claim-chat-groups";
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
let adminId = "";
let ownerId = "";
let otherId = "";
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

describe("ork claim chat groups (5a)", { concurrency: false }, () => {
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

    const admin = await createTestUser({
      databaseUrl,
      email: "ork-grp-admin@test.local",
      password: PASSWORD,
      fullName: "Админ ЛК",
      role: "admin",
    });
    adminId = admin.id;
    const owner = await createTestUser({
      databaseUrl,
      email: "ork-grp-owner@test.local",
      password: PASSWORD,
      fullName: "Владелец Группы",
      role: "manager",
    });
    ownerId = owner.id;
    const other = await createTestUser({
      databaseUrl,
      email: "ork-grp-other@test.local",
      password: PASSWORD,
      fullName: "Другой ОРК",
      role: "manager",
    });
    otherId = other.id;
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       VALUES ($1::uuid, 'ork_head', TRUE), ($2::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ownerId, otherId],
    );
    await db.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', '', 1, TRUE),
              ('intake_bot', 'ork', 'Приёмщик', '', 2, TRUE)
       ON CONFLICT (code) DO UPDATE SET active = EXCLUDED.active, title = EXCLUDED.title, section = 'ork'`,
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["admin", "ork-grp-admin@test.local"],
      ["owner", "ork-grp-owner@test.local"],
      ["other", "ork-grp-other@test.local"],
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

  it("unit: auto title truncates at 40", () => {
    const long = buildAutoGroupTitle({
      agentTitles: ["Очень длинное имя агента номер один", "Второй"],
      userNames: ["Третий", "Четвёртый"],
    });
    assert.ok(long.length <= 40);
    assert.ok(long.endsWith("…"));
  });

  it("create, members, isolation, agent events", async () => {
    const taskId = 8803001;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая" });

    const empty = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({ title: "Тест", agent_codes: [], user_ids: [] });
    assert.equal(empty.status, 422);

    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      title: "Группа A",
      agent_codes: ["coordinator", "intake_bot"],
      user_ids: [otherId],
    });
    assert.equal(created.status, 201);
    const threadId = Number(created.body.thread_id);
    assert.ok(threadId > 0);

    const threads = await lk("get", `/claims/${claimId}/chat/threads`, "owner");
    assert.ok(threads.body.groups?.some((g: { thread_id: number }) => g.thread_id === threadId));

    const viewOwner = await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`);
    assert.equal(viewOwner.body.thread?.kind, "group");
    assert.ok(viewOwner.body.messages.some((m: { message_kind: string }) => m.message_kind === "system"));

    const viewOther = await lk("get", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`);
    assert.equal(viewOther.status, 200);
    assert.equal(viewOther.body.can_write, true);

    const stranger = await lk("get", `/claims/${claimId}/chat`, "admin", `?thread_id=${threadId}`);
    assert.equal(stranger.status, 200);
    assert.equal(stranger.body.thread?.read_only, true);

    const postOther = await lk("post", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`).send({ text: "из группы" });
    assert.ok(postOther.status === 200 || postOther.status === 201);

    await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "моё в списке" });
    const threadsAfter = await lk("get", `/claims/${claimId}/chat/threads`, "owner");
    const grow = threadsAfter.body.groups?.find((g: { thread_id: number }) => g.thread_id === threadId);
    assert.equal(grow?.last_message?.mine, true);
    const threadsOther = await lk("get", `/claims/${claimId}/chat/threads`, "other");
    const goth = threadsOther.body.groups?.find((g: { thread_id: number }) => g.thread_id === threadId);
    assert.equal(goth?.last_message?.mine, false);

    hookBodies.length = 0;
    await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "для агентов" });
    await deliverDueAgentEvents(db, 20);
    const evCoord = hookBodies.find((b) => b.agent_code === "coordinator");
    const evIntake = hookBodies.find((b) => b.agent_code === "intake_bot");
    assert.ok(evCoord);
    assert.ok(evIntake);
    assert.equal((evCoord?.thread as { kind: string })?.kind, "group");
    const deliveries = await db.query<{ delivery_id: string }>(
      `SELECT delivery_id FROM ork_agent_webhook_outbox WHERE event_type = 'claim.chat_message' ORDER BY id DESC LIMIT 5`,
    );
    assert.ok(deliveries.rows.length >= 2);
    assert.notEqual(deliveries.rows[0]!.delivery_id, deliveries.rows[1]!.delivery_id);

    const common = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.equal(common.body.messages?.length, 1);
    const list = await request(app).get("/api/ork/chats").set({ Origin: ORIGIN, Cookie: cookies.owner! });
    const row = list.body.items?.find((i: { id: string }) => i.id === claimId);
    assert.equal(row?.last_message_text, "общая");
  });

  it("remove member 404, dm convert, patch, delete", async () => {
    const taskId = 8803002;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "до" });
    const dmId = Number(
      (await db.query<{ id: string }>(`SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`, [claimId]))
        .rows[0]!.id,
    );
    const conv = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      from_agent: "coordinator",
      user_ids: [otherId],
    });
    assert.equal(conv.status, 201);
    assert.equal(Number(conv.body.thread_id), dmId);
    const afterKind = await db.query<{ kind: string }>(`SELECT kind FROM ork_claim_chat_threads WHERE id = $1`, [dmId]);
    assert.equal(afterKind.rows[0]?.kind, "group");
    const newDm = await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "новая лс" });
    assert.ok(newDm.status === 200 || newDm.status === 201);
    const dmCount = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND deleted_at IS NULL`,
      [claimId],
    );
    assert.equal(dmCount.rows[0]?.n, "1");

    const delForbidden = await lk("delete", `/claims/${claimId}/chat/groups/${dmId}`, "other");
    assert.equal(delForbidden.status, 403);

    await lk("patch", `/claims/${claimId}/chat/groups/${dmId}`, "owner").send({ remove_user_ids: [otherId] });
    const removedView = await lk("get", `/claims/${claimId}/chat`, "other", `?thread_id=${dmId}`);
    assert.equal(removedView.status, 404);

    await lk("patch", `/claims/${claimId}/chat/groups/${dmId}`, "owner").send({ title: "Новое имя" });
    const sysCount = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'system'`,
      [dmId],
    );
    const sysBefore = Number(sysCount.rows[0]?.n);
    await lk("patch", `/claims/${claimId}/chat/groups/${dmId}`, "owner").send({ title: "Новое имя" });
    const sysAfter = Number((await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages WHERE thread_id = $1 AND message_kind = 'system'`, [dmId])).rows[0]?.n);
    assert.equal(sysAfter, sysBefore);

    const del = await lk("delete", `/claims/${claimId}/chat/groups/${dmId}`, "owner");
    assert.equal(del.status, 200);
    const gone = await lk("get", `/claims/${claimId}/chat`, "owner", `?thread_id=${dmId}`);
    assert.equal(gone.status, 404);
  });

  it("agent group reply bell link", async () => {
    const taskId = 8803003;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    const created = await lk("post", `/claims/${claimId}/chat/groups`, "owner").send({
      agent_codes: ["coordinator"],
      user_ids: [otherId],
    });
    const threadId = Number(created.body.thread_id);
    await lk("post", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`).send({ text: "вопрос" });
    await agent("post", `/claims/${taskId}/chat`).send({
      text: "ответ",
      agent_code: "coordinator",
      thread_id: threadId,
    });
    const note = await db.query<{ body: string; user_id: string }>(
      `SELECT body, user_id::text FROM tt_lk_notifications WHERE claim_id = $1::uuid AND event_type = 'ork.claim.chat_agent_group' ORDER BY id DESC LIMIT 1`,
      [claimId],
    );
    assert.equal(note.rows[0]?.user_id, otherId);
    assert.ok(note.rows[0]?.body.includes(ORK_GROUP_THREAD_BODY_PREFIX + threadId));
  });
});