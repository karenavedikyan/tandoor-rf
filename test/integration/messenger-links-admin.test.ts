import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { closePool, getPool, resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { saveMessengerAccount } from "../../src/tanbot/messenger-accounts";
import {
  encodeMessengerLinkReleaseKey,
  releaseTokenLooksOpaque,
} from "../../src/tanbot/messenger-links-release-key";
import { enqueueNotificationOutbox } from "../../src/tanbot-telegram/outbox";
import { ensurePartyForUserOnWrite } from "../../src/tan-tracker/repository";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const pA = "+79000001001";
const pB = "+79000001002";

function headers(cookie?: string): Record<string, string> {
  const h: Record<string, string> = { Origin: ORIGIN, "Content-Type": "application/json" };
  if (cookie) h.Cookie = cookie;
  return h;
}

async function loadApp() {
  await resetPoolForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

async function login(email: string): Promise<string> {
  const app = await loadApp();
  const res = await request(app).post("/api/auth/login").set(headers()).send({ email, password: PASSWORD });
  assert.equal(res.status, 200);
  return res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

async function withClient<T>(fn: (c: import("pg").PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool()!.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

describe("admin messenger links search and release", { concurrency: false }, () => {
  let adminCookie = "";
  let managerCookie = "";
  let adminId = "";
  let userA = "";
  let userB = "";
  let app: Awaited<ReturnType<typeof loadApp>>;
  let maxReleaseKey = "";
  let tgPrimaryReleaseKey = "";
  let tgExtraReleaseKey = "";

  before(async () => {
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    await prepareDatabase(databaseUrl);
    adminId = (
      await createTestUser({
        databaseUrl,
        email: "ml-admin@test.local",
        password: PASSWORD,
        fullName: "Админ привязок",
        role: "admin",
      })
    ).id;
    await createTestUser({
      databaseUrl,
      email: "ml-manager@test.local",
      password: PASSWORD,
      fullName: "Менеджер",
      role: "manager",
    });
    userA = (
      await createTestUser({
        databaseUrl,
        email: "ml-a@test.local",
        password: PASSWORD,
        fullName: "Сотрудник А",
        role: "manager",
        phone: pA,
      })
    ).id;
    userB = (
      await createTestUser({
        databaseUrl,
        email: "ml-b@test.local",
        password: PASSWORD,
        fullName: "Сотрудник Б",
        role: "manager",
        phone: pB,
      })
    ).id;
    await getPool()!.query("UPDATE users SET additional_phone=$2 WHERE id=$1", [userA, pB]);

    await withClient(async (c) => {
      await c.query(
        `INSERT INTO tanbot_max_accounts
          (user_id, max_user_id, max_chat_id, max_username, phone_e164, notifications_enabled)
         VALUES ($1::uuid, 88001001, 88001001, 'HeldMax', $2, TRUE)`,
        [userB, pA],
      );
      await saveMessengerAccount(c, {
        channel: "telegram",
        userId: userA,
        messengerUserId: "88001002",
        messengerChatId: "88001002",
        username: "TgPrimary",
        phone: pA,
        enabled: true,
      });
      await saveMessengerAccount(c, {
        channel: "telegram",
        userId: userA,
        messengerUserId: "88001003",
        messengerChatId: "88001003",
        username: "TgExtra",
        phone: pB,
        enabled: false,
      });
      await saveMessengerAccount(c, {
        channel: "telegram",
        userId: userB,
        messengerUserId: "88001004",
        messengerChatId: "88001004",
        username: "StoppedTg",
        phone: pB,
        enabled: false,
      });
      await c.query(
        `UPDATE tanbot_telegram_accounts SET stopped_at=NOW(), notifications_enabled=false
         WHERE telegram_user_id='88001004'`,
      );
      await enqueueNotificationOutbox(c, {
        idempotencyKey: "ml-test-outbox-1",
        userId: userB,
        channel: "max",
        eventType: "test.ml",
        payload: { x: 1 },
      });
      const holder = await ensurePartyForUserOnWrite(c, userB, "Сотрудник Б", pB);
      const recipient = await ensurePartyForUserOnWrite(c, userA, "Сотрудник А", pA);
      await c.query(
        `INSERT INTO tt_transfers
          (id, public_code, item_title, status, creator_party_id, holder_party_id, pending_party_id,
           final_recipient_party_id, handoff_version, row_version)
         VALUES ('ML-TR-1', 'MLTR1', 'Тест', 'waiting', $1, $1, $2, $2, 1, 1)`,
        [holder.id, recipient.id],
      );
      const jobId = (
        await c.query<{ id: string }>(
          `INSERT INTO tt_automatic_receipt_codes
            (id, transfer_id, handoff_version, pending_party_id, channel, messenger_user_id, messenger_chat_id, generation)
           VALUES (gen_random_uuid(), 'ML-TR-1', 1, $1::uuid, 'max', '88001001', '88001001', 1)
           RETURNING id::text`,
          [recipient.id],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO tt_automatic_receipt_account_deliveries
          (job_id, delivery_epoch, generation, channel, messenger_user_id, messenger_chat_id, status)
         VALUES ($1::uuid, gen_random_uuid(), 1, 'max', '88001001', '88001001', 'pending')`,
        [jobId],
      );
    });

    maxReleaseKey = encodeMessengerLinkReleaseKey({ channel: "max", messengerUserId: "88001001" });
    tgPrimaryReleaseKey = encodeMessengerLinkReleaseKey({ channel: "telegram", messengerUserId: "88001002" });
    tgExtraReleaseKey = encodeMessengerLinkReleaseKey({ channel: "telegram", messengerUserId: "88001003" });
    assert.ok(releaseTokenLooksOpaque(maxReleaseKey));

    adminCookie = await login("ml-admin@test.local");
    managerCookie = await login("ml-manager@test.local");
    app = await loadApp();
  });

  after(closePool);

  it("rejects non-admin and POST without Origin/CSRF", async () => {
    assert.equal((await request(app).get("/api/admin/messenger-links?q=1").set(headers(managerCookie))).status, 403);
    const noOrigin = await request(app)
      .post("/api/admin/messenger-links/release")
      .set({ Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ channel: "max", releaseKey: "x" });
    assert.equal(noOrigin.status, 403);
  });

  it("searches by phone, username case, and account id without leaking full ids", async () => {
    const phone = await request(app).get("/api/admin/messenger-links?q=89000001001").set(headers(adminCookie));
    assert.equal(phone.status, 200);
    assert.equal(phone.body.searchType, "phone");
    assert.ok(phone.body.profilePeople.some((p: { id: string }) => p.id === userA));
    assert.ok(!phone.body.profilePeople.some((p: { id: string }) => p.id === userB));
    assert.ok(phone.body.links.some((l: { mismatch: boolean; holder: { id: string } }) => l.mismatch && l.holder.id === userB));
    const raw = JSON.stringify(phone.body);
    assert.doesNotMatch(raw, /8800100[1-4]/);
    for (const link of phone.body.links) {
      assert.ok(releaseTokenLooksOpaque(link.releaseKey));
    }

    const user = await request(app).get("/api/admin/messenger-links?q=@heldmax").set(headers(adminCookie));
    assert.equal(user.status, 200);
    assert.equal(user.body.searchType, "username");
    assert.equal(user.body.links.length, 1);

    const byId = await request(app).get("/api/admin/messenger-links?q=88001002").set(headers(adminCookie));
    assert.equal(byId.body.searchType, "account_id");
    assert.equal(byId.body.links[0].idLast4, "1002");

    const short = await request(app).get("/api/admin/messenger-links?q=12").set(headers(adminCookie));
    assert.equal(short.body.searchType, "none");
    assert.equal(short.body.links.length, 0);

    const empty = await request(app).get("/api/admin/messenger-links?q=").set(headers(adminCookie));
    assert.equal(empty.body.searchType, "empty");
  });

  it("releases stopped primary and records audit", async () => {
    const stoppedKey = encodeMessengerLinkReleaseKey({ channel: "telegram", messengerUserId: "88001004" });
    assert.equal(
      (await request(app).post("/api/admin/messenger-links/release").set(headers(adminCookie)).send({
        channel: "telegram",
        releaseKey: stoppedKey,
      })).status,
      200,
    );
    const audit = await getPool()!.query<{ actor_user_id: string }>(
      "SELECT actor_user_id::text FROM tanbot_telegram_link_audit WHERE action='admin_release' ORDER BY created_at DESC LIMIT 1",
    );
    assert.equal(audit.rows[0]?.actor_user_id, adminId);
  });

  it("releases max account, cancels deliveries, allows reconnect for another user", async () => {
    await withClient(async (c) => {
      await assert.rejects(
        () =>
          saveMessengerAccount(c, {
            channel: "max",
            userId: userA,
            messengerUserId: "88001001",
            messengerChatId: "88001001",
            username: "NewMax",
            phone: pA,
            enabled: true,
          }),
        (err: Error) => /уже привязан/.test(err.message),
      );
    });

    assert.equal(
      (await request(app).post("/api/admin/messenger-links/release").set(headers(adminCookie)).send({
        channel: "max",
        releaseKey: maxReleaseKey,
      })).status,
      200,
    );
    const outbox = await getPool()!.query("SELECT status FROM tanbot_notification_outbox WHERE idempotency_key='ml-test-outbox-1'");
    assert.equal(outbox.rows[0]?.status, "cancelled");
    const delivery = await getPool()!.query(
      `SELECT status FROM tt_automatic_receipt_account_deliveries
       WHERE messenger_user_id='88001001' AND status='cancelled'`,
    );
    assert.ok(delivery.rowCount && delivery.rowCount > 0);

    const again = await request(app).post("/api/admin/messenger-links/release").set(headers(adminCookie)).send({
      channel: "max",
      releaseKey: maxReleaseKey,
    });
    assert.equal(again.status, 409);

    await withClient(async (c) => {
      await saveMessengerAccount(c, {
        channel: "max",
        userId: userA,
        messengerUserId: "88001001",
        messengerChatId: "88001001",
        username: "NewMax",
        phone: pA,
        enabled: true,
      });
    });

    assert.equal(
      (await getPool()!.query("SELECT user_id::text FROM tanbot_max_accounts WHERE max_user_id='88001001'")).rows[0]?.user_id,
      userA,
    );
    assert.ok((await getPool()!.query("SELECT 1 FROM tanbot_telegram_all_accounts WHERE user_id=$1", [userA])).rowCount);
    assert.equal((await getPool()!.query("SELECT 1 FROM tanbot_telegram_all_accounts WHERE user_id=$1", [userB])).rowCount, 0);
  });

  it("releasing primary promotes additional; same release key works after promotion", async () => {
    assert.equal(
      (await request(app).post("/api/admin/messenger-links/release").set(headers(adminCookie)).send({
        channel: "telegram",
        releaseKey: tgPrimaryReleaseKey,
      })).status,
      200,
    );
    const primary = await getPool()!.query("SELECT telegram_user_id::text FROM tanbot_telegram_accounts WHERE user_id=$1", [userA]);
    assert.equal(primary.rows[0]?.telegram_user_id, "88001003");
    assert.equal(
      (await request(app).post("/api/admin/messenger-links/release").set(headers(adminCookie)).send({
        channel: "telegram",
        releaseKey: tgExtraReleaseKey,
      })).status,
      200,
    );
    assert.equal((await getPool()!.query("SELECT 1 FROM tanbot_telegram_all_accounts WHERE user_id=$1", [userA])).rowCount, 0);
  });
});