import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { resolveMigrationsDir } from "../../src/db/migrate-runner";
import { resetClaimChatSchemaCacheForTests } from "../../src/ork/claim-chat-schema";
import { deliverDueAgentEvents, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { ORK_DM_AGENT_BODY_PREFIX } from "../../src/ork/claim-lk-event-types";
import { listStoredFreshAndEarlier } from "../../src/notifications/sources/stored";
import { loadOrkActor } from "../../src/ork/access";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";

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

function lk(method: "get" | "post", p: string, who: string, qs = "") {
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

describe("ork claim chat dm (4a)", { concurrency: false }, () => {
  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
    });
    resetClaimChatSchemaCacheForTests();
    await resetPoolForTests();
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);

    const admin = await createTestUser({
      databaseUrl,
      email: "ork-dm-admin@test.local",
      password: PASSWORD,
      fullName: "Админ ЛК",
      role: "admin",
    });
    adminId = admin.id;
    const owner = await createTestUser({
      databaseUrl,
      email: "ork-dm-owner@test.local",
      password: PASSWORD,
      fullName: "Владелец ЛС",
      role: "manager",
    });
    ownerId = owner.id;
    const other = await createTestUser({
      databaseUrl,
      email: "ork-dm-other@test.local",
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
              ('intake_bot', 'ork', 'Приём', '', 2, FALSE)
       ON CONFLICT (code) DO UPDATE SET active = EXCLUDED.active, title = EXCLUDED.title, section = 'ork'`,
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [key, email] of [
      ["admin", "ork-dm-admin@test.local"],
      ["owner", "ork-dm-owner@test.local"],
      ["other", "ork-dm-other@test.local"],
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

  it("rights: foreign dm 404 by agent and thread_id; admin read-only; no foreign_dms for others", async () => {
    const taskId = 8802001;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    const post = await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "Личное A" });
    assert.ok(post.status === 200 || post.status === 201);
    const thread = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`,
      [claimId],
    );
    const threadId = thread.rows[0]!.id;
    const r1 = await lk("get", `/claims/${claimId}/chat`, "other", "?agent=coordinator");
    assert.equal(r1.status, 200);
    assert.equal(r1.body.thread?.id, null);
    assert.equal(r1.body.messages?.length, 0);
    const r2 = await lk("post", `/claims/${claimId}/chat`, "other", "?agent=coordinator").send({ text: "своё B" });
    assert.ok(r2.status === 200 || r2.status === 201);
    const r3 = await lk("get", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`);
    assert.equal(r3.status, 404);
    const r4 = await lk("post", `/claims/${claimId}/chat`, "other", `?thread_id=${threadId}`).send({ text: "x" });
    assert.equal(r4.status, 404);
    const adminRead = await lk("get", `/claims/${claimId}/chat`, "admin", `?thread_id=${threadId}`);
    assert.equal(adminRead.status, 200);
    assert.equal(adminRead.body.thread?.read_only, true);
    assert.equal(adminRead.body.messages?.length, 1);
    const adminWrite = await lk("post", `/claims/${claimId}/chat`, "admin", `?thread_id=${threadId}`).send({ text: "nope" });
    assert.equal(adminWrite.status, 403);
    const threadsOther = await lk("get", `/claims/${claimId}/chat/threads`, "other");
    assert.equal(threadsOther.status, 200);
    assert.equal(threadsOther.body.foreign_dms, undefined);
    const threadsAdmin = await lk("get", `/claims/${claimId}/chat/threads`, "admin");
    assert.ok(Array.isArray(threadsAdmin.body.foreign_dms));
    assert.ok(threadsAdmin.body.foreign_dms.some((d: { thread_id: number }) => Number(d.thread_id) === Number(threadId)));
    const coordRow = threadsAdmin.body.agents?.find((a: { code: string }) => a.code === "coordinator");
    assert.ok(coordRow);
    assert.notEqual(Number(coordRow.thread_id), Number(threadId));
  });

  it("two employees same agent: separate threads, isolation, events", async () => {
    const taskId = 8802010;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    hookBodies.length = 0;
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "A1" });
    await lk("post", `/claims/${claimId}/chat`, "other", "?agent=coordinator").send({ text: "B1" });
    await deliverDueAgentEvents(db, 20);
    const evA = hookBodies.find((b) => (b.message as { text: string })?.text === "A1");
    const evB = hookBodies.find((b) => (b.message as { text: string })?.text === "B1");
    assert.notEqual((evA?.thread as { id: number })?.id, (evB?.thread as { id: number })?.id);
    const ownerView = await lk("get", `/claims/${claimId}/chat`, "owner", "?agent=coordinator");
    assert.equal(ownerView.body.messages?.length, 1);
    assert.equal(ownerView.body.messages[0]?.text, "A1");
    const otherView = await lk("get", `/claims/${claimId}/chat`, "other", "?agent=coordinator");
    assert.equal(otherView.body.messages[0]?.text, "B1");
    const n = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND dm_agent_code = 'coordinator'`,
      [claimId],
    );
    assert.equal(n.rows[0]?.n, "2");
  });

  it("LK: invalid agent/thread_id query → 422, common thread unchanged", async () => {
    const taskId = 8802009;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая база" });
    const countCommon = async () => {
      const r = await db.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages m
           JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
          WHERE m.claim_id = $1::uuid`,
        [claimId],
      );
      return r.rows[0]?.n;
    };
    assert.equal(await countCommon(), "1");
    const badQs = ["?thread_id=abc", "?thread_id=0", "?thread_id=-1", "?agent="];
    for (const qs of badQs) {
      const g = await lk("get", `/claims/${claimId}/chat`, "owner", qs);
      assert.equal(g.status, 422, `GET ${qs}`);
      assert.equal(await countCommon(), "1", `GET ${qs} common count`);
      const p = await lk("post", `/claims/${claimId}/chat`, "owner", qs).send({ text: `лс не должно: ${qs}` });
      assert.equal(p.status, 422, `POST ${qs}`);
      assert.equal(await countCommon(), "1", `POST ${qs} common count`);
    }
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [claimId]);
  });

  it("POST thread_id without agent writes to dm not common", async () => {
    const taskId = 8802011;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая до" });
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "личная" });
    const threadId = (
      await db.query<{ id: string }>(
        `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND dm_human_user_id = $2::uuid`,
        [claimId, ownerId],
      )
    ).rows[0]!.id;
    const post = await lk("post", `/claims/${claimId}/chat`, "owner", `?thread_id=${threadId}`).send({ text: "ещё личное" });
    assert.ok(post.status === 200 || post.status === 201);
    const common = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.equal(common.body.messages?.length, 1);
    assert.equal(common.body.messages[0]?.text, "общая до");
    const dm = await lk("get", `/claims/${claimId}/chat`, "owner", "?agent=coordinator");
    assert.equal(dm.body.messages?.length, 2);
  });

  it("inactive agent: existing dm readable, write rejected", async () => {
    const taskId = 8802012;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "до деактивации" });
    await db.query(`UPDATE ork_agents SET active = FALSE WHERE code = 'coordinator' AND section = 'ork'`);
    const threadId = (
      await db.query<{ id: string }>(
        `SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm' AND dm_human_user_id = $2::uuid`,
        [claimId, ownerId],
      )
    ).rows[0]!.id;
    try {
      const read = await lk("get", `/claims/${claimId}/chat`, "owner", "?agent=coordinator");
      assert.equal(read.status, 200);
      assert.equal(read.body.messages?.length, 1);
      assert.equal(read.body.can_write, false);
      const adminRead = await lk("get", `/claims/${claimId}/chat`, "admin", `?thread_id=${threadId}`);
      assert.equal(adminRead.status, 200);
      const threads = await lk("get", `/claims/${claimId}/chat/threads`, "owner");
      assert.ok(threads.body.agents.some((a: { code: string }) => a.code === "coordinator"));
      const post = await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "после" });
      assert.equal(post.status, 403);
    } finally {
      await db.query(`UPDATE ork_agents SET active = TRUE WHERE code = 'coordinator' AND section = 'ork'`);
    }
  });

  it("agent API: thread_id+reply_to validation and GET requires agent_code", async () => {
    const taskId = 8802013;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общее" });
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "личное" });
    const threadId = Number(
      (await db.query<{ id: string }>(`SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`, [claimId]))
        .rows[0]!.id,
    );
    const commonMsgId = Number(
      (
        await db.query<{ id: string }>(
          `SELECT m.id::text FROM ork_claim_chat_messages m
            JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'common'
           WHERE m.claim_id = $1::uuid LIMIT 1`,
          [claimId],
        )
      ).rows[0]!.id,
    );
    const bad = await agent("post", `/claims/${taskId}/chat`).send({
      text: "x",
      agent_code: "coordinator",
      thread_id: threadId,
      reply_to: commonMsgId,
    });
    assert.equal(bad.status, 422);
    const wrongAgent = await agent("post", `/claims/${taskId}/chat`).send({
      text: "x",
      agent_code: "coordinator",
      thread_id: 999999999,
    });
    assert.equal(wrongAgent.status, 404);
    const mismatch = await agent("post", `/claims/${taskId}/chat`).send({
      text: "x",
      agent_code: "intake_bot",
      thread_id: threadId,
    });
    assert.equal(mismatch.status, 422);
    const getNoAgent = await agent("get", `/claims/${taskId}/chat?thread_id=${threadId}`);
    assert.equal(getNoAgent.status, 422);
  });

  it("dm agent line hidden in notifications API", async () => {
    const taskId = 8802014;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "q" });
    const threadId = Number(
      (await db.query<{ id: string }>(`SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`, [claimId]))
        .rows[0]!.id,
    );
    await agent("post", `/claims/${taskId}/chat`).send({ text: "a", agent_code: "coordinator", thread_id: threadId });
    const feed = await request(app).get("/api/notifications").set({ Origin: ORIGIN, Cookie: cookies.owner! });
    assert.equal(feed.status, 200);
    const json = JSON.stringify(feed.body);
    assert.ok(!json.includes(ORK_DM_AGENT_BODY_PREFIX));
    const all = [
      ...((feed.body.fresh as Array<{ subtitle: string; title: string }>) ?? []),
      ...((feed.body.earlier as Array<{ subtitle: string; title: string }>) ?? []),
    ];
    const item = all.find((x) => x.title.includes("Агент ответил"));
    assert.ok(item);
    assert.ok(!item.subtitle.includes(ORK_DM_AGENT_BODY_PREFIX));
    assert.ok(!item.subtitle.includes("#ork_dm"));
  });

  it("isolation: dm not in common chat, chats list, or agent common GET", async () => {
    const taskId = 8802002;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "Общее" });
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "Секрет ЛС" });
    const common = await lk("get", `/claims/${claimId}/chat`, "owner");
    assert.equal(common.body.messages?.length, 1);
    assert.equal(common.body.messages[0]?.text, "Общее");
    const list = await request(app)
      .get("/api/ork/chats")
      .set({ Origin: ORIGIN, Cookie: cookies.owner! });
    assert.equal(list.status, 200);
    const row = list.body.items?.find((i: { id: string }) => i.id === claimId);
    assert.ok(row);
    assert.equal(row.last_message_text, "Общее");
    const agentCommon = await agent("get", `/claims/${taskId}/chat`);
    assert.equal(agentCommon.body.messages?.length, 1);
    assert.equal(agentCommon.body.messages[0]?.text, "Общее");
  });

  it("event claim.chat_message: dm vs common thread payload", async () => {
    const taskId = 8802003;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    hookBodies.length = 0;
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "общая" });
    await deliverDueAgentEvents(db, 20);
    const commonEv = hookBodies.find((b) => b.event === "claim.chat_message");
    assert.equal((commonEv?.thread as { kind: string })?.kind, "common");
    hookBodies.length = 0;
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "личное" });
    await deliverDueAgentEvents(db, 20);
    const dmEv = hookBodies.find((b) => b.event === "claim.chat_message" && (b.message as { text: string })?.text === "личное");
    assert.equal(dmEv?.agent_code, "coordinator");
    assert.equal((dmEv?.thread as { kind: string })?.kind, "dm");
    const hist = (dmEv?.history as unknown[]) ?? [];
    assert.ok(hist.every((h) => typeof h === "object"));
    assert.ok(hist.length <= 10);
  });

  it("agent reply: thread_id, reply_to, validation, bell link", async () => {
    const taskId = 8802004;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "вопрос" });
    const threadId = Number(
      (await db.query<{ id: string }>(`SELECT id::text FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`, [claimId]))
        .rows[0]!.id,
    );
    const withThread = await agent("post", `/claims/${taskId}/chat`).send({
      text: "ответ 1",
      agent_code: "coordinator",
      thread_id: threadId,
    });
    assert.ok(withThread.status === 200 || withThread.status === 201);
    const dmNote = await db.query<{ event_type: string; body: string }>(
      `SELECT event_type, body FROM tt_lk_notifications
        WHERE claim_id = $1::uuid AND user_id = $2::uuid AND event_type = 'ork.claim.chat_agent_dm'
        ORDER BY id DESC LIMIT 1`,
      [claimId, ownerId],
    );
    assert.equal(dmNote.rows[0]?.event_type, "ork.claim.chat_agent_dm");
    assert.ok(dmNote.rows[0]?.body.includes(ORK_DM_AGENT_BODY_PREFIX + "coordinator"));
    const humanMsgId = (
      await db.query<{ id: string }>(
        `SELECT id::text FROM ork_claim_chat_messages WHERE thread_id = $1 AND author_kind = 'human' ORDER BY id DESC LIMIT 1`,
        [threadId],
      )
    ).rows[0]!.id;
    const withReply = await agent("post", `/claims/${taskId}/chat`).send({
      text: "ответ 2",
      agent_code: "coordinator",
      reply_to: Number(humanMsgId),
    });
    assert.ok(withReply.status === 200 || withReply.status === 201);
    const badAgent = await agent("post", `/claims/${taskId}/chat`).send({
      text: "x",
      agent_code: "intake_bot",
      reply_to: Number(humanMsgId),
    });
    assert.equal(badAgent.status, 422);
    const actor = await loadOrkActor(db, ownerId);
    assert.ok(actor);
    const inbox = await listStoredFreshAndEarlier(db, actor, null);
    const fresh = [...inbox.fresh, ...inbox.earlier];
    const n = fresh.find((x) => x.href?.includes("/ork/chats?") && x.title.includes("Агент ответил"));
    assert.ok(n?.href?.includes(`/ork/chats?claim=${encodeURIComponent(claimId)}`));
    assert.ok(n?.href?.includes("agent=coordinator"));
    await lk("post", `/claims/${claimId}/chat`, "owner").send({ text: "в общую" });
    const commonOnly = await agent("post", `/claims/${taskId}/chat`).send({ text: "в общую от агента", agent_code: "coordinator" });
    assert.ok(commonOnly.status === 200 || commonOnly.status === 201);
  });

  it("threads list: leads_stage, inactive agent omitted, read does not insert, closed claim", async () => {
    const taskId = 8802005;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { current_agent_code: "coordinator" }));
    const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, agent_code, actor_label)
       VALUES ($1::uuid, 'agent_log', 'работал', 'intake_bot', 'ИИ')`,
      [claimId],
    );
    const before = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid`, [claimId]);
    const threads = await lk("get", `/claims/${claimId}/chat/threads`, "owner");
    assert.equal(threads.status, 200);
    assert.ok(threads.body.agents.some((a: { code: string; leads_stage: boolean }) => a.code === "coordinator" && a.leads_stage));
    assert.ok(!threads.body.agents.some((a: { code: string }) => a.code === "intake_bot"));
    const after = await db.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ork_claim_chat_threads WHERE claim_id = $1::uuid AND kind = 'dm'`, [claimId]);
    assert.equal(before.rows[0]?.n, after.rows[0]?.n);
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [claimId]);
    const closedChat = await lk("get", `/claims/${claimId}/chat`, "owner", "?agent=coordinator");
    assert.equal(closedChat.body.can_write, false);
    const closedPost = await lk("post", `/claims/${claimId}/chat`, "owner", "?agent=coordinator").send({ text: "поздно" });
    assert.ok(closedPost.status === 403 || closedPost.status === 409);
    const closedThreads = await lk("get", `/claims/${claimId}/chat/threads`, "owner");
    assert.equal(closedThreads.status, 200);
    assert.equal(closedThreads.body.agents.length, 0);
  });

  it("threads list read-only: only agents with existing dm", async () => {
    const taskOpen = 8802006;
    const taskDm = 8802007;
    await agent("put", `/claims/${taskOpen}`).send(claimBody(taskOpen));
    await agent("put", `/claims/${taskDm}`).send(claimBody(taskDm, { current_agent_code: "coordinator" }));
    const openId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskOpen])).rows[0]!
      .id;
    const dmId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskDm])).rows[0]!
      .id;
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = ANY($2::uuid[])`, [ownerId, [openId, dmId]]);
    const openThreads = await lk("get", `/claims/${openId}/chat/threads`, "owner");
    assert.ok(openThreads.body.agents.some((a: { code: string }) => a.code === "coordinator"));
    await lk("post", `/claims/${dmId}/chat`, "owner", "?agent=coordinator").send({ text: "личное до закрытия" });
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [dmId]);
    const closedWithDm = await lk("get", `/claims/${dmId}/chat/threads`, "owner");
    assert.equal(closedWithDm.body.agents.length, 1);
    assert.equal(closedWithDm.body.agents[0]?.code, "coordinator");
    await db.query(`UPDATE ork_claims SET closed_at = NOW() WHERE id = $1::uuid`, [openId]);
    const closedNoDm = await lk("get", `/claims/${openId}/chat/threads`, "owner");
    assert.equal(closedNoDm.body.agents.length, 0);
  });

  it("migration 117 rollback and re-apply preserves interleaved dm across claims", async () => {
    await db.query(`UPDATE ork_agents SET active = TRUE WHERE code IN ('coordinator', 'intake_bot') AND section = 'ork'`);
    const taskIds = [8802101, 8802102, 8802103, 8802104, 8802105];
    const claimIds: string[] = [];
    for (const taskId of taskIds) {
      await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
      const claimId = (await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
        .id;
      await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [ownerId, claimId]);
      claimIds.push(claimId);
    }
    const [c1, c2, c3, c4, c5] = claimIds;
    await lk("post", `/claims/${c1}/chat`, "owner").send({ text: "c1 общая" });
    await lk("post", `/claims/${c1}/chat`, "owner", "?agent=coordinator").send({ text: "личное от владельца" });
    await lk("post", `/claims/${c2}/chat`, "other", "?agent=coordinator").send({ text: "личное от другого" });
    await lk("post", `/claims/${c2}/chat`, "owner").send({ text: "c2 общая" });
    await lk("post", `/claims/${c3}/chat`, "owner", "?agent=coordinator").send({ text: "c3 владелец" });
    await lk("post", `/claims/${c3}/chat`, "other", "?agent=coordinator").send({ text: "c3 другой" });
    await lk("post", `/claims/${c3}/chat`, "owner").send({ text: "c3 общая" });
    await lk("post", `/claims/${c4}/chat`, "owner").send({ text: "c4 общая" });
    await lk("post", `/claims/${c4}/chat`, "owner", "?agent=coordinator").send({ text: "c4 вопрос" });
    const human4 = (
      await db.query<{ id: string }>(
        `SELECT m.id::text FROM ork_claim_chat_messages m
          JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'dm'
         WHERE m.claim_id = $1::uuid AND m.text = 'c4 вопрос'`,
        [c4],
      )
    ).rows[0]!.id;
    await agent("post", `/claims/${8802104}/chat`).send({
      text: "c4 ответ агента",
      agent_code: "coordinator",
      reply_to: Number(human4),
    });
    await lk("post", `/claims/${c5}/chat`, "other", "?agent=coordinator").send({ text: "c5 личное" });
    await lk("post", `/claims/${c5}/chat`, "owner").send({ text: "c5 общая" });
    const grpRes = await lk("post", `/claims/${c1}/chat/groups`, "owner").send({
      title: "Гр откат",
      agent_codes: ["intake_bot"],
      user_ids: [otherId],
    });
    assert.equal(grpRes.status, 201);
    const groupThreadId = Number(grpRes.body.thread_id);
    await lk("post", `/claims/${c1}/chat`, "owner", `?thread_id=${groupThreadId}`).send({ text: "в группе до отката" });

    await db.query(`ALTER TABLE ork_claim_chat_messages ADD COLUMN IF NOT EXISTS rollback_test_msg_extra TEXT`);
    await db.query(`ALTER TABLE ork_claim_chat_threads ADD COLUMN IF NOT EXISTS rollback_test_thr_extra TEXT`);
    await db.query(`UPDATE ork_claim_chat_messages SET rollback_test_msg_extra = 'x'`);
    await db.query(`UPDATE ork_claim_chat_threads SET rollback_test_thr_extra = 'y'`);

    type SnapThread = {
      id: string;
      claim_id: string;
      dm_human_user_id: string;
      dm_agent_code: string;
      member_n: string;
    };
    type SnapMsg = { id: string; text: string; claim_id: string; thread_id: string; reply_to_id: string | null };
    const snapThreads = await db.query<SnapThread>(
      `SELECT t.id::text, t.claim_id::text, t.dm_human_user_id::text, t.dm_agent_code,
              (SELECT COUNT(*)::text FROM ork_claim_chat_thread_members m WHERE m.thread_id = t.id AND m.removed_at IS NULL) AS member_n
         FROM ork_claim_chat_threads t WHERE t.kind = 'dm' ORDER BY t.id`,
    );
    const snapMsgs = await db.query<SnapMsg>(
      `SELECT m.id::text, m.text, m.claim_id::text, m.thread_id::text, m.reply_to_id::text
         FROM ork_claim_chat_messages m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'dm'
        ORDER BY m.id`,
    );
    type SnapGroup = { id: string; claim_id: string; title: string; deleted_at: string | null };
    type SnapGroupMsg = { id: string; text: string; thread_id: string; message_kind: string };
    const snapGroups = await db.query<SnapGroup>(
      `SELECT id::text, claim_id::text, title, deleted_at::text FROM ork_claim_chat_threads WHERE kind = 'group' ORDER BY id`,
    );
    const snapGroupMsgs = await db.query<SnapGroupMsg>(
      `SELECT m.id::text, m.text, m.thread_id::text, m.message_kind
         FROM ork_claim_chat_messages m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'group'
        ORDER BY m.id`,
    );
    assert.ok(snapThreads.rows.length >= 5);
    assert.ok(snapMsgs.rows.length >= 6);
    assert.equal(snapGroups.rows.length, 1);
    assert.ok(snapGroupMsgs.rows.some((r) => r.text === "в группе до отката"));

    const dir = resolveMigrationsDir();
    const down = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.down.sql"), "utf8");
    const up = fs.readFileSync(path.join(dir, "117_ork_claim_chat_threads.sql"), "utf8");

    await db.query(down);
    resetClaimChatSchemaCacheForTests();
    const during = await lk("post", `/claims/${c1}/chat`, "owner").send({ text: "во время отката" });
    assert.ok(during.status === 200 || during.status === 201);
    const duringCard = await lk("get", `/claims/${c1}/chat`, "owner");
    assert.equal(duringCard.status, 200);
    assert.ok(duringCard.body.messages.some((x: { text: string }) => x.text === "во время отката"));
    assert.equal(
      (await lk("get", `/claims/${c1}/chat`, "owner", "?agent=coordinator")).body.messages?.length ?? 0,
      0,
    );
    assert.ok(
      !(await lk("get", `/claims/${c1}/chat`, "owner")).body.messages.some((x: { text: string }) => x.text === "в группе до отката"),
    );
    await db.query(down);
    resetClaimChatSchemaCacheForTests();

    await db.query(up);
    resetClaimChatSchemaCacheForTests();

    const arch = await db.query<{ reg: string | null }>(
      `SELECT to_regclass('public.rollback_117_ork_claim_chat_threads')::text AS reg`,
    );
    assert.equal(arch.rows[0]?.reg, null);

    const afterThreads = await db.query<SnapThread>(
      `SELECT t.id::text, t.claim_id::text, t.dm_human_user_id::text, t.dm_agent_code,
              (SELECT COUNT(*)::text FROM ork_claim_chat_thread_members m WHERE m.thread_id = t.id AND m.removed_at IS NULL) AS member_n
         FROM ork_claim_chat_threads t WHERE t.kind = 'dm' ORDER BY t.id`,
    );
    const afterMsgs = await db.query<SnapMsg>(
      `SELECT m.id::text, m.text, m.claim_id::text, m.thread_id::text, m.reply_to_id::text
         FROM ork_claim_chat_messages m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'dm'
        ORDER BY m.id`,
    );
    assert.deepEqual(afterThreads.rows, snapThreads.rows);
    assert.deepEqual(afterMsgs.rows, snapMsgs.rows);
    const afterGroups = await db.query<SnapGroup>(
      `SELECT id::text, claim_id::text, title, deleted_at::text FROM ork_claim_chat_threads WHERE kind = 'group' ORDER BY id`,
    );
    const afterGroupMsgs = await db.query<SnapGroupMsg>(
      `SELECT m.id::text, m.text, m.thread_id::text, m.message_kind
         FROM ork_claim_chat_messages m
         JOIN ork_claim_chat_threads t ON t.id = m.thread_id AND t.kind = 'group'
        ORDER BY m.id`,
    );
    assert.deepEqual(afterGroups.rows, snapGroups.rows);
    assert.deepEqual(afterGroupMsgs.rows, snapGroupMsgs.rows);

    const dmMsgIds = snapMsgs.rows.map((r) => Number(r.id));
    const badJoin = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ork_claim_chat_messages m
        JOIN ork_claim_chat_threads t ON t.id = m.thread_id
       WHERE m.id = ANY($1::bigint[])
         AND (t.kind <> 'dm' OR t.claim_id <> m.claim_id)`,
      [dmMsgIds],
    );
    assert.equal(badJoin.rows[0]?.n, "0");

    const ownerGroup = await lk("get", `/claims/${c1}/chat`, "owner", `?thread_id=${groupThreadId}`);
    assert.equal(ownerGroup.status, 200);
    assert.ok(ownerGroup.body.messages.some((m: { text: string }) => m.text === "в группе до отката"));
    const ownerDm = await lk("get", `/claims/${c1}/chat`, "owner", "?agent=coordinator");
    assert.equal(ownerDm.body.messages?.find((m: { text: string }) => m.text === "личное от владельца")?.text, "личное от владельца");
    const otherDm = await lk("get", `/claims/${c2}/chat`, "other", "?agent=coordinator");
    assert.equal(otherDm.body.messages?.[0]?.text, "личное от другого");

    assert.ok(
      (await lk("get", `/claims/${c1}/chat`, "owner")).body.messages.some((x: { text: string }) => x.text === "во время отката"),
    );

    const newDm = await lk("post", `/claims/${c5}/chat`, "owner", "?agent=coordinator").send({ text: "после restore" });
    assert.ok(newDm.status === 200 || newDm.status === 201);
    const newCommon = await lk("post", `/claims/${c5}/chat`, "owner").send({ text: "после restore общая" });
    assert.ok(newCommon.status === 200 || newCommon.status === 201);

    await db.query(`ALTER TABLE ork_claim_chat_messages DROP COLUMN IF EXISTS rollback_test_msg_extra`);
    await db.query(`ALTER TABLE ork_claim_chat_threads DROP COLUMN IF EXISTS rollback_test_thr_extra`);
    for (const id of claimIds) {
      await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [id]);
    }
  });
});