import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool, type PoolClient } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { notifyClaimLkFeedEvent } from "../../src/ork/claim-lk-notify";
import { enqueueClaimFeedMessenger } from "../../src/ork/messenger/claim-feed-delivery";
import { ORK_CLAIM_CLOSED_EVENT, ORK_CLAIM_STAGE_EVENT } from "../../src/ork/claim-lk-event-types";
import { ORK_CLAIM_FEED_OUTBOX_EVENT } from "../../src/ork/messenger/claim-feed-outbox-presentation";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const AGENT_TOKEN = "agent-webhook-token-123";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};
const userIds: Record<string, string> = {};

function authed(path: string, who: string) {
  return request(app).get(path).set({ Origin: ORIGIN, Cookie: cookies[who]! });
}

async function login(email: string, key: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  assert.equal(res.status, 200, `login ${email}`);
  cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

async function assertSummaryMatchesFeed(who: string) {
  const summary = await authed("/api/notifications?summary=1", who);
  const feed = await authed("/api/notifications", who);
  assert.equal(summary.status, 200, `${who} summary status`);
  assert.equal(feed.status, 200, `${who} feed status`);
  assert.equal(
    summary.body.counts.act,
    feed.body.act.length,
    `${who} act count (${summary.body.counts.act} vs ${feed.body.act.length})`,
  );
  assert.equal(
    summary.body.counts.fresh,
    feed.body.fresh.length,
    `${who} fresh count (${summary.body.counts.fresh} vs ${feed.body.fresh.length})`,
  );
}

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lkOrk(method: "get" | "post", path: string, who: string) {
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
    current_agent_code: "coordinator",
  };
}

function questionBody(taskId: number, addresseeB24: number) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    kind: "decision",
    question: "Bell flow?",
    options: [
      { key: "o1", label: "Да" },
      { key: "o2", label: "Нет" },
    ],
    addressee_b24_id: addresseeB24,
  };
}

async function seedTelegramAccounts(userId: string, messengerIds: number[]) {
  await db.query(`DELETE FROM tanbot_telegram_additional_accounts WHERE user_id = $1::uuid`, [userId]);
  await db.query(`DELETE FROM tanbot_telegram_accounts WHERE user_id = $1::uuid`, [userId]);
  if (!messengerIds.length) return;
  await db.query(
    `INSERT INTO tanbot_telegram_accounts
      (user_id, telegram_user_id, telegram_chat_id, notifications_enabled, linked_at)
     VALUES ($1::uuid, $2, $2, TRUE, NOW())`,
    [userId, messengerIds[0]],
  );
  for (const extraId of messengerIds.slice(1)) {
    await db.query(
      `INSERT INTO tanbot_telegram_additional_accounts
        (user_id, telegram_user_id, telegram_chat_id, notifications_enabled, linked_at)
       VALUES ($1::uuid, $2, $2, TRUE, NOW())`,
      [userId, extraId],
    );
  }
}

describe("lk unified bell TZ integration", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      ORK_MESSENGER_DELIVERY_ENABLED: "true",
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
      AGENT_WEBHOOK_TOKEN: AGENT_TOKEN,
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 5 });
    await db.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    const roles: Array<{ key: string; email: string; role: string }> = [
      { key: "admin", email: "bell-tz-admin@test.local", role: "admin" },
      { key: "manager", email: "bell-tz-mgr@test.local", role: "manager" },
      { key: "coordinator", email: "bell-tz-coord@test.local", role: "coordinator" },
      { key: "director", email: "bell-tz-dir@test.local", role: "director" },
      { key: "rop", email: "bell-tz-rop@test.local", role: "rop" },
      { key: "assistant", email: "bell-tz-asst@test.local", role: "assistant" },
      { key: "ork", email: "bell-tz-ork@test.local", role: "manager" },
      { key: "orkHead", email: "bell-tz-head@test.local", role: "admin" },
      { key: "expert", email: "bell-tz-expert@test.local", role: "manager" },
    ];
    for (const r of roles) {
      const u = await createTestUser({
        databaseUrl: url,
        email: r.email,
        password: PASSWORD,
        fullName: r.key,
        role: r.role,
      });
      userIds[r.key] = u.id;
    }
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories) VALUES
        ($1::uuid, 'ork_executor', 770001, TRUE, '{}'::text[]),
        ($2::uuid, 'ork_head', 770002, TRUE, '{}'::text[]),
        ($3::uuid, 'project_expert', 770003, TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET
         ork_role = EXCLUDED.ork_role,
         active = TRUE,
         expert_categories = EXCLUDED.expert_categories,
         b24_user_id = EXCLUDED.b24_user_id`,
      [userIds.ork, userIds.orkHead, userIds.expert],
    );
    await db.query(`UPDATE users SET b24_user_id = 770001 WHERE id = $1::uuid`, [userIds.ork]);
    await db.query(`UPDATE users SET b24_user_id = 770002 WHERE id = $1::uuid`, [userIds.orkHead]);
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    setOrkWebhookFetchForTests((async () => new Response("{}", { status: 200 })) as typeof fetch);
    for (const r of roles) {
      await login(r.email, r.key);
    }
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    resetPoolForTests();
  });

  for (const who of [
    "admin",
    "manager",
    "coordinator",
    "director",
    "rop",
    "assistant",
    "ork",
    "orkHead",
    "expert",
  ]) {
    it(`summary counts match feed for role ${who}`, async () => {
      await assertSummaryMatchesFeed(who);
    });
  }

  it("claim LK events: recipient, idempotency, skip actor, closed once", async () => {
    const claimId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const recipient = userIds.manager;
    const actor = userIds.ork;
    await db.query(
      `INSERT INTO ork_claims (id, claim_no, client_name, b24_task_id, test_mode, stage, category, claim_type, fields, manager_b24_id)
       VALUES ($1::uuid, '9001', 'Bell TZ', 9001001, TRUE, 'P4', 'VH', 'defect', '{}'::jsonb, 1)
       ON CONFLICT (id) DO NOTHING`,
      [claimId],
    );
    await db.query(
      `UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`,
      [recipient, claimId],
    );
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: "9001",
        clientName: "Bell TZ",
        testMode: true,
        kind: "stage_passed",
        title: "Этап P4",
        actorUserId: actor,
        idempotencyKey: "ork:tz:stage:1",
        stageFeed: false,
        priorStage: "P3",
      });
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: "9001",
        clientName: "Bell TZ",
        testMode: true,
        kind: "stage_passed",
        title: "Этап P4",
        actorUserId: actor,
        idempotencyKey: "ork:tz:stage:1",
        stageFeed: false,
        priorStage: "P3",
      });
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: "9001",
        clientName: "Bell TZ",
        testMode: true,
        kind: "closed",
        title: "Рекламация закрыта",
        actorUserId: actor,
        idempotencyKey: "ork:tz:closed:1",
      });
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: "9001",
        clientName: "Bell TZ",
        testMode: true,
        kind: "closed",
        title: "Рекламация закрыта",
        actorUserId: actor,
        idempotencyKey: "ork:tz:closed:1",
      });
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: "9001",
        clientName: "Bell TZ",
        testMode: true,
        kind: "stage_passed",
        title: "Не должно дойти автору",
        actorUserId: recipient,
        idempotencyKey: "ork:tz:self",
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const rows = await db.query<{ event_type: string; c: string }>(
      `SELECT event_type, COUNT(*)::text AS c FROM tt_lk_notifications
        WHERE user_id = $1::uuid AND claim_id = $2::uuid GROUP BY event_type ORDER BY event_type`,
      [recipient, claimId],
    );
    const byType = Object.fromEntries(rows.rows.map((r) => [r.event_type, Number(r.c)]));
    assert.equal(byType[ORK_CLAIM_STAGE_EVENT], 1);
    assert.equal(byType[ORK_CLAIM_CLOSED_EVENT], 1);
    assert.equal(
      (
        await db.query(`SELECT COUNT(*)::int AS c FROM tt_lk_notifications WHERE user_id = $1 AND claim_id = $2`, [
          userIds.ork,
          claimId,
        ])
      ).rows[0]!.c,
      0,
    );
  });

  it("claim feed outbox: replaces pending stage and defers when outside work hours", async () => {
    const claimId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const notifyUser = userIds.manager;
    const { isWithinWorkHours, loadUserWorkSettings } = await import("../../src/ork/work-settings");
    await db.query(`DELETE FROM tanbot_notification_outbox WHERE user_id = $1::uuid`, [notifyUser]);
    await seedTelegramAccounts(notifyUser, [882_001_001]);
    await db.query(
      `INSERT INTO user_work_settings (user_id, work_start, work_end)
       VALUES ($1::uuid, '09:00', '18:00')
       ON CONFLICT (user_id) DO UPDATE SET work_start = '09:00', work_end = '18:00'`,
      [notifyUser],
    );
    const settings = await loadUserWorkSettings(db, notifyUser);
    const now = new Date();
    const outsideHours = !isWithinWorkHours(now, settings.workStart, settings.workEnd);

    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await enqueueClaimFeedMessenger(client, {
        claimId,
        claimNo: "9003",
        clientName: "Defer TZ",
        notifyUserId: notifyUser,
        title: "Первый этап",
        testMode: false,
        outboxEventKey: "stage:P4",
        replacePendingStage: true,
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    if (outsideHours) {
      const deferred = await db.query<{ delay: boolean }>(
        `SELECT (next_attempt_at > NOW()) AS delay FROM tanbot_notification_outbox
          WHERE user_id = $1::uuid AND event_type = $2 LIMIT 1`,
        [notifyUser, ORK_CLAIM_FEED_OUTBOX_EVENT],
      );
      assert.equal(deferred.rows[0]!.delay, true);
    }
    const client2 = await db.connect();
    try {
      await client2.query("BEGIN");
      await enqueueClaimFeedMessenger(client2, {
        claimId,
        claimNo: "9003",
        clientName: "Defer TZ",
        notifyUserId: notifyUser,
        title: "Второй этап",
        testMode: true,
        outboxEventKey: "stage:P5",
        replacePendingStage: true,
      });
      await client2.query("COMMIT");
    } finally {
      client2.release();
    }
    const cancelled = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox
        WHERE user_id = $1::uuid AND status = 'cancelled' AND last_error_code = 'REPLACED'`,
      [notifyUser],
    );
    assert.ok(Number(cancelled.rows[0]!.n) >= 1);
    const pending = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox
        WHERE user_id = $1::uuid AND event_type = $2 AND status = 'pending'`,
      [notifyUser, ORK_CLAIM_FEED_OUTBOX_EVENT],
    );
    assert.equal(Number(pending.rows[0]!.n), 1);
  });

  it("claim feed outbox: one pending row per messenger account (1 and 2 accounts)", async () => {
    const claimId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const notifyUser = userIds.manager;
    const run = async (accountCount: number) => {
      await db.query(`DELETE FROM tanbot_notification_outbox WHERE user_id = $1::uuid`, [notifyUser]);
      const ids = Array.from({ length: accountCount }, (_, i) => 883_000_000 + accountCount * 10 + i);
      await seedTelegramAccounts(notifyUser, ids);
      const client: PoolClient = await db.connect();
      try {
        await client.query("BEGIN");
        await enqueueClaimFeedMessenger(client, {
          claimId,
          claimNo: "9002",
          clientName: "Outbox TZ",
          notifyUserId: notifyUser,
          title: "Тест outbox",
          testMode: true,
          outboxEventKey: `tz-${accountCount}`,
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const c = (
        await db.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox
            WHERE user_id = $1::uuid AND event_type = $2 AND status = 'pending'`,
          [notifyUser, ORK_CLAIM_FEED_OUTBOX_EVENT],
        )
      ).rows[0]!.n;
      assert.equal(Number(c), accountCount, `telegram accounts=${accountCount}`);
    };
    await run(1);
    await run(2);
  });

  it("agent question → act +1, answer → earlier done, stage → fresh + one outbox", async () => {
    const taskId = 9090901;
    await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    const created = await agent("post", "/questions").send(questionBody(taskId, 770002));
    assert.equal(created.status, 201, created.text);

    await assertSummaryMatchesFeed("orkHead");
    const feedBefore = await authed("/api/notifications", "orkHead");
    const actBefore = feedBefore.body.act.length;
    assert.ok(actBefore >= 1);
    assert.ok(feedBefore.body.act.some((r: { title: string }) => /вопрос агента/i.test(r.title)));

    const claimRow = await db.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId]);
    const claimId = claimRow.rows[0]!.id;
    const questionId = created.body.question_id as string;
    const answer = await lkOrk("post", `/agent-questions/${questionId}/answer`, "orkHead").send({
      option_key: "o1",
      remember: false,
    });
    assert.equal(answer.status, 200);

    await assertSummaryMatchesFeed("orkHead");
    const feedAfter = await authed("/api/notifications", "orkHead");
    assert.ok(feedAfter.body.act.length < actBefore);
    assert.ok(
      feedAfter.body.earlier.some(
        (r: { done?: boolean; title: string }) => r.done && /Ответ на вопрос агента/.test(r.title),
      ),
    );

    await db.query(`DELETE FROM tanbot_notification_outbox WHERE user_id = $1::uuid`, [userIds.ork]);
    await db.query(`UPDATE ork_claims SET responsible_user_id = $1::uuid WHERE id = $2::uuid`, [
      userIds.ork,
      claimId,
    ]);
    await seedTelegramAccounts(userIds.ork, [884_000_001]);
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await notifyClaimLkFeedEvent(client, {
        claimId,
        claimNo: String(taskId).slice(-4),
        clientName: `Клиент ${taskId}`,
        testMode: true,
        kind: "stage_passed",
        title: "Новый этап P5",
        actorUserId: userIds.orkHead,
        idempotencyKey: "ork:tz:flow-stage",
        priorStage: "P4",
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const feedOrk = await authed("/api/notifications", "ork");
    assert.ok(feedOrk.body.fresh.some((r: { title: string }) => /этап/i.test(r.title)));
    const outbox = await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM tanbot_notification_outbox
        WHERE user_id = $1::uuid AND event_type = $2 AND status = 'pending'`,
      [userIds.ork, ORK_CLAIM_FEED_OUTBOX_EVENT],
    );
    assert.equal(Number(outbox.rows[0]!.n), 1);
    await assertSummaryMatchesFeed("ork");
  });
});