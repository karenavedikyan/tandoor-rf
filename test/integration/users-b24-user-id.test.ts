import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { runMigrations } from "../../src/db/migrate-runner";
import { mintEmployeeInviteToken } from "../../src/access/internal-employee";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";

function cookieFrom(res: request.Response): string {
  return (res.headers["set-cookie"] as string[] | undefined)?.map((c) => c.split(";")[0]).join("; ") ?? "";
}

async function loadApp() {
  await resetPoolForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

describe("users b24_user_id integration", { concurrency: false }, () => {
  let databaseUrl = "";
  let app: Awaited<ReturnType<typeof loadApp>>;
  let adminCookie = "";

  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.USER_INVITE_TOKEN_PEPPER = process.env.TT_OTP_PEPPER || "test-handoff-pepper-fixed";
    await prepareDatabase(databaseUrl);
    app = await loadApp();
    await createTestUser({
      databaseUrl,
      email: "b24-admin@test.local",
      password: PASSWORD,
      fullName: "Админ Б24",
      role: "admin",
    });
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    await pool.query("UPDATE users SET b24_user_id = 2 WHERE email = $1", ["b24-admin@test.local"]);
    await pool.end();
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "b24-admin@test.local", password: PASSWORD });
    assert.equal(login.status, 200);
    adminCookie = cookieFrom(login);
  });

  beforeEach(async () => {
    setIntegrationEnv(databaseUrl, ORIGIN);
    await resetPoolForTests();
    app = await loadApp();
  });

  after(async () => {
    await closePool();
  });

  it("migration 090 is idempotent and does not overwrite existing users.b24_user_id", async () => {
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    const manager = await createTestUser({
      databaseUrl,
      email: "b24-migrate@test.local",
      password: PASSWORD,
      fullName: "Миграция",
      role: "manager",
    });
    await pool.query("UPDATE users SET b24_user_id = 4242 WHERE id = $1", [manager.id]);
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'client_manager', 9999, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id = 9999`,
      [manager.id],
    );
    const second = await runMigrations({ databaseUrl });
    assert.deepEqual(second, []);
    const row = (await pool.query<{ b24_user_id: string }>(
      "SELECT b24_user_id::text FROM users WHERE id=$1",
      [manager.id],
    )).rows[0]!;
    assert.equal(row.b24_user_id, "4242");
    await pool.end();
  });

  it("admin employee create and invite registration require b24; duplicate returns clear error", async () => {
    const badCreate = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ email: "new-mgr@test.local", fullName: "Новый Менеджер", role: "manager", mode: "active" });
    assert.equal(badCreate.status, 400);

    const goodCreate = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "new-mgr@test.local",
        fullName: "Новый Менеджер",
        role: "manager",
        b24UserId: 50101,
        mode: "invite",
      });
    assert.equal(goodCreate.status, 201);
    const inviteToken = goodCreate.body.inviteToken as string;
    assert.ok(inviteToken);

    const badInvite = await request(app)
      .post("/api/auth/accept-invite")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ token: inviteToken, password: "AnotherPass456!" });
    assert.equal(badInvite.status, 400);

    const dup = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "dup-mgr@test.local",
        fullName: "Дубль",
        role: "manager",
        b24UserId: 2,
        mode: "active",
      });
    assert.equal(dup.status, 409);
    assert.match(String(dup.body.error?.message || ""), /уже указан/i);
    const poolDup = new Pool({ connectionString: databaseUrl, max: 1 });
    const orphan = await poolDup.query("SELECT 1 FROM users WHERE LOWER(BTRIM(email))=$1", ["dup-mgr@test.local"]);
    assert.equal(orphan.rowCount, 0);
  const orphanOrk = await poolDup.query(
    "SELECT 1 FROM ork_profiles p JOIN users u ON u.id=p.user_id WHERE LOWER(BTRIM(u.email))=$1",
    ["dup-mgr@test.local"],
  );
    assert.equal(orphanOrk.rowCount, 0);
    await poolDup.end();

    const okInvite = await request(app)
      .post("/api/auth/accept-invite")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ token: inviteToken, password: "AnotherPass456!", b24UserId: 50101 });
    assert.equal(okInvite.status, 200);
  });

  it("existing staff without b24 can log in; profile sets b24 and clears needsB24UserId", async () => {
    await createTestUser({
      databaseUrl,
      email: "legacy-mgr@test.local",
      password: PASSWORD,
      fullName: "Без Б24",
      role: "manager",
    });
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "legacy-mgr@test.local", password: PASSWORD });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.needsB24UserId, true);
    const cookie = cookieFrom(login);
    const me = await request(app).get("/api/auth/me").set({ Cookie: cookie, Origin: ORIGIN });
    assert.equal(me.body.user.needsB24UserId, true);
    const patch = await request(app)
      .patch("/api/profile/self")
      .set({ Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ b24UserId: 88001 });
    assert.equal(patch.status, 200);
    assert.equal(patch.body.user.b24UserId, 88001);
    assert.notEqual(patch.body.user.needsB24UserId, true);
  });

  it("admin PATCH and profile PATCH return 409 on duplicate b24 id", async () => {
    const a = await createTestUser({
      databaseUrl,
      email: "dup-patch-a@test.local",
      password: PASSWORD,
      fullName: "User A",
      role: "manager",
    });
    await createTestUser({
      databaseUrl,
      email: "dup-patch-b@test.local",
      password: PASSWORD,
      fullName: "User B",
      role: "manager",
    });
    const c = await createTestUser({
      databaseUrl,
      email: "dup-patch-c@test.local",
      password: PASSWORD,
      fullName: "User C",
      role: "manager",
    });
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    await pool.query("UPDATE users SET b24_user_id = 88100 WHERE id = $1", [a.id]);
    await pool.end();
    const adminDup = await request(app)
      .patch(`/api/admin/access/employees/${encodeURIComponent(c.id)}/b24`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ b24UserId: 88100 });
    assert.equal(adminDup.status, 409);
    assert.match(String(adminDup.body.error?.message || ""), /уже указан/i);

    const loginB = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "dup-patch-b@test.local", password: PASSWORD });
    const patchDup = await request(app)
      .patch("/api/profile/self")
      .set({ Cookie: cookieFrom(loginB), Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ b24UserId: 88100 });
    assert.equal(patchDup.status, 409);
    assert.match(String(patchDup.body.error?.message || ""), /уже указан/i);
  });

  it("staff cannot clear b24 on profile save", async () => {
    await createTestUser({
      databaseUrl,
      email: "has-b24@test.local",
      password: PASSWORD,
      fullName: "С ID",
      role: "manager",
    });
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    await pool.query("UPDATE users SET b24_user_id = 88002 WHERE email = $1", ["has-b24@test.local"]);
    await pool.end();
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "has-b24@test.local", password: PASSWORD });
    const cookie = cookieFrom(login);
    const patch = await request(app)
      .patch("/api/profile/self")
      .set({ Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ b24UserId: null });
    assert.equal(patch.status, 400);
  });

  it("admin employees list supports missingB24 filter", async () => {
    await createTestUser({
      databaseUrl,
      email: "filter-missing-b24@test.local",
      password: PASSWORD,
      fullName: "Фильтр без Б24",
      role: "analyst",
    });
    const list = await request(app)
      .get("/api/admin/access/employees?missingB24=1")
      .set({ Cookie: adminCookie, Origin: ORIGIN });
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.items));
    assert.ok(list.body.items.some((row: { email: string }) => row.email === "filter-missing-b24@test.local"));
  });
});