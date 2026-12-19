import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import request from "supertest";
import { closePool, resetPoolForTests } from "../../src/db/pool";
import { verifyPassword } from "../../src/auth/password";
import { ACCESS_AUDIT_ACTIONS } from "../../src/access/constants";
import { createSession } from "../../src/auth/session";
import { buildSessionCookie } from "../../src/auth/cookie";
import {
  createTestUser,
  getIntegrationDatabaseUrl,
  prepareDatabase,
  setIntegrationEnv,
} from "../helpers/test-db";
import {
  loginWithRecoveryCode,
  requestPasswordRecovery,
  type RecoveryChannel,
  type RecoveryDelivery,
} from "../../src/access/password-reset-service";
import { codeFromMessage } from "../helpers/password-recovery-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const ADMIN_PASSWORD = "StrongPass123!";

function cookieFrom(res: request.Response): string {
  return (res.headers["set-cookie"] as string[] | undefined)?.map((c) => c.split(";")[0]).join("; ") ?? "";
}

async function loadApp() {
  await resetPoolForTests();
  const { createApp } = await import("../../src/server");
  return createApp();
}

describe("admin employees screen API", { concurrency: false }, () => {
  let databaseUrl = "";
  let app: Awaited<ReturnType<typeof loadApp>>;
  let pool: Pool;
  let adminId = "";
  let adminCookie = "";
  let managerCookie = "";

  before(async () => {
    databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.USER_INVITE_TOKEN_PEPPER = process.env.TT_OTP_PEPPER || "test-handoff-pepper-fixed";
    await prepareDatabase(databaseUrl);
    pool = new Pool({ connectionString: databaseUrl, max: 4 });
    const admin = await createTestUser({
      databaseUrl,
      email: "ae-admin@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Админ Сотрудники",
      role: "admin",
    });
    adminId = admin.id;
    await pool.query("UPDATE users SET b24_user_id = 2 WHERE id=$1", [adminId]);
    await createTestUser({
      databaseUrl,
      email: "ae-manager@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Менеджер Не Админ",
      role: "manager",
    });
    app = await loadApp();
    const adminLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-admin@test.local", password: ADMIN_PASSWORD });
    adminCookie = cookieFrom(adminLogin);
    const mgrLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-manager@test.local", password: ADMIN_PASSWORD });
    managerCookie = cookieFrom(mgrLogin);
  });

  beforeEach(async () => {
    setIntegrationEnv(databaseUrl, ORIGIN);
    await resetPoolForTests();
    app = await loadApp();
  });

  after(async () => {
    await closePool();
    await pool.end();
  });

  it("creates employee with one-time password and requires password change on login", async () => {
    const create = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-new@test.local",
        fullName: "Новый Сотрудник",
        role: "manager",
        b24UserId: 88001,
        mode: "active",
      });
    assert.equal(create.status, 201);
    const tempPassword = create.body.temporaryPassword as string;
    assert.ok(tempPassword);
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-new@test.local", password: tempPassword });
    assert.equal(login.status, 200);
    assert.equal(login.body.user.mustChangePassword, true);
    const audit = await pool.query("SELECT * FROM access_audit_log WHERE action=$1", [
      ACCESS_AUDIT_ACTIONS.USER_CREATE,
    ]);
    assert.equal(audit.rowCount, 1);
    assert.equal(JSON.stringify(audit.rows).includes(tempPassword), false);
  });

  it("reissue invalidates old password and sessions", async () => {
    const create = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-reissue@test.local",
        fullName: "Перевыпуск",
        role: "manager",
        b24UserId: 88002,
        mode: "active",
      });
    const oldPassword = create.body.temporaryPassword as string;
    const userId = create.body.userId as string;
    const firstLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-reissue@test.local", password: oldPassword });
    const sessionCookie = cookieFrom(firstLogin);
    const reissue = await request(app)
      .post(`/api/admin/access/employees/${userId}/temporary-password`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(reissue.status, 200);
    const newPassword = reissue.body.temporaryPassword as string;
    assert.notEqual(newPassword, oldPassword);
    const oldLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-reissue@test.local", password: oldPassword });
    assert.equal(oldLogin.status, 401);
    const meOldSession = await request(app).get("/api/auth/me").set({ Origin: ORIGIN, Cookie: sessionCookie });
    assert.notEqual(meOldSession.status, 200);
    const newLogin = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-reissue@test.local", password: newPassword });
    assert.equal(newLogin.status, 200);
  });

  it("invited employee becomes active after temporary password and closes access_invite task", async () => {
    const create = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-invited@test.local",
        fullName: "Приглашённый",
        role: "manager",
        b24UserId: 88003,
        mode: "invite",
      });
    const userId = create.body.userId as string;
    await pool.query(
      `INSERT INTO admin_tasks(id, kind, dedupe_key, title, todo, path, source, status)
       VALUES ($1, 'access_invite', $2, 't', 't', '/admin/access', 'access', 'open')`,
      [randomUUID(), userId],
    );
    const issue = await request(app)
      .post(`/api/admin/access/employees/${userId}/temporary-password`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(issue.status, 200);
    const temp = issue.body.temporaryPassword as string;
    const status = await pool.query("SELECT status FROM users WHERE id=$1", [userId]);
    assert.equal(status.rows[0]?.status, "active");
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-invited@test.local", password: temp });
    assert.equal(login.status, 200);
    const task = await pool.query(
      "SELECT status FROM admin_tasks WHERE kind='access_invite' AND dedupe_key=$1",
      [userId],
    );
    assert.equal(task.rows[0]?.status, "done");
  });

  it("disable revokes sessions and blocks login; enable issues new password", async () => {
    const create = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-disable@test.local",
        fullName: "Отключаемый",
        role: "manager",
        b24UserId: 88004,
        mode: "active",
      });
    const userId = create.body.userId as string;
    const temp = create.body.temporaryPassword as string;
    const login = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-disable@test.local", password: temp });
    const empCookie = cookieFrom(login);
    const disable = await request(app)
      .post(`/api/admin/access/employees/${userId}/disable`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(disable.status, 200);
    const me = await request(app).get("/api/auth/me").set({ Origin: ORIGIN, Cookie: empCookie });
    assert.notEqual(me.status, 200);
    const loginDisabled = await request(app)
      .post("/api/auth/login")
      .set({ Origin: ORIGIN, "Content-Type": "application/json" })
      .send({ email: "ae-disable@test.local", password: temp });
    assert.equal(loginDisabled.status, 401);
    const enable = await request(app)
      .post(`/api/admin/access/employees/${userId}/enable`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(enable.status, 200);
    assert.ok(enable.body.temporaryPassword);
    const row = await pool.query(
      "SELECT COUNT(*)::int AS n FROM access_audit_log WHERE entity_id=$1::uuid AND action IN ($2, $3)",
      [userId, ACCESS_AUDIT_ACTIONS.EMPLOYEE_DISABLE, ACCESS_AUDIT_ACTIONS.EMPLOYEE_ENABLE],
    );
    assert.ok(row.rows[0]!.n >= 2);
  });

  it("patches role and b24; rejects admin role and self or admin targets", async () => {
    const target = await createTestUser({
      databaseUrl,
      email: "ae-patch@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Патч",
      role: "manager",
    });
    await pool.query("UPDATE users SET b24_user_id=88005 WHERE id=$1", [target.id]);
    const patch = await request(app)
      .patch(`/api/admin/access/employees/${target.id}`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ role: "assistant", b24UserId: 88006 });
    assert.equal(patch.status, 200);
    const row = await pool.query("SELECT role, b24_user_id::text FROM users WHERE id=$1", [target.id]);
    assert.equal(row.rows[0]?.role, "assistant");
    assert.equal(row.rows[0]?.b24_user_id, "88006");
    const badRole = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-admin-role@test.local",
        fullName: "X",
        role: "admin",
        b24UserId: 88007,
        mode: "active",
      });
    assert.equal(badRole.status, 400);
    const self = await request(app)
      .post(`/api/admin/access/employees/${adminId}/disable`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(self.status, 403);
    const adminTarget = await request(app)
      .post(`/api/admin/access/employees/${adminId}/temporary-password`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(adminTarget.status, 403);
  });

  it("rejects role change when rop team membership exists", async () => {
    const rop = await createTestUser({
      databaseUrl,
      email: "ae-rop@test.local",
      password: ADMIN_PASSWORD,
      fullName: "РОП Тест",
      role: "rop",
    });
    const member = await createTestUser({
      databaseUrl,
      email: "ae-rop-member@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Участник",
      role: "manager",
    });
    await pool.query("UPDATE users SET b24_user_id=88008 WHERE id=$1", [member.id]);
    await pool.query(
      `INSERT INTO rop_team_members(rop_user_id, member_user_id, basis, created_by_user_id)
       VALUES ($1,$2,'test',$3)`,
      [rop.id, member.id, adminId],
    );
    const patch = await request(app)
      .patch(`/api/admin/access/employees/${member.id}`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ role: "assistant" });
    assert.equal(patch.status, 409);
    assert.match(String(patch.body.error?.message || ""), /команд/i);
  });

  it("returns 403 for non-admin and preview session; list has no password fields", async () => {
    const forbidden = await request(app)
      .get("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: managerCookie });
    assert.equal(forbidden.status, 403);
    const employee = await createTestUser({
      databaseUrl,
      email: "ae-preview@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Превью",
      role: "coordinator",
    });
    const statusBefore = (
      await pool.query<{ status: string }>("SELECT status FROM users WHERE id=$1", [employee.id])
    ).rows[0]!.status;
    const preview = await request(app)
      .post("/api/admin/access/preview/start")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({ userId: employee.id });
    assert.equal(preview.status, 200);
    const blocked = await request(app)
      .post(`/api/admin/access/employees/${employee.id}/disable`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(blocked.status, 403);
    const statusAfter = (
      await pool.query<{ status: string }>("SELECT status FROM users WHERE id=$1", [employee.id])
    ).rows[0]!.status;
    assert.equal(statusAfter, statusBefore);
    const stopPreview = await request(app)
      .post("/api/admin/access/preview/stop")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(stopPreview.status, 200);
    const list = await request(app)
      .get("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie });
    assert.equal(list.status, 200);
    const body = JSON.stringify(list.body);
    assert.doesNotMatch(body, /temporaryPassword/i);
    const missing = await request(app)
      .post(`/api/admin/access/employees/${randomUUID()}/disable`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(missing.status, 404);
  });

  it("temporary password on disabled returns 409", async () => {
    const target = await createTestUser({
      databaseUrl,
      email: "ae-dis-temp@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Дис",
      role: "manager",
      status: "disabled",
    });
    const res = await request(app)
      .post(`/api/admin/access/employees/${target.id}/temporary-password`)
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({});
    assert.equal(res.status, 409);
  });

  it("recovery code login sets last_login_at and list shows lastLoginAt", async () => {
    const prevAdminPin = process.env.PASSWORD_RECOVERY_ADMIN_USER_ID;
    process.env.PASSWORD_RECOVERY_ADMIN_USER_ID = adminId;
    const messages: Parameters<RecoveryDelivery>[0][] = [];
    const deliver: RecoveryDelivery = async (msg) => {
      messages.push(msg);
      return true;
    };
    try {
      await pool.query("DELETE FROM tanbot_max_accounts WHERE user_id=$1", [adminId]);
      await pool.query(
        "INSERT INTO tanbot_max_accounts(user_id, max_user_id, max_chat_id) VALUES ($1, 99001, 99001)",
        [adminId],
      );
      const create = await request(app)
        .post("/api/admin/access/employees")
        .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
        .send({
          email: "ae-recovery-login@test.local",
          fullName: "Вход По Коду",
          role: "manager",
          b24UserId: 88010,
          mode: "active",
        });
      assert.equal(create.status, 201);
      const employeeEmail = "ae-recovery-login@test.local";
      const adminSession = await createSession(adminId);
      const issued = await requestPasswordRecovery(
        pool,
        {
          email: employeeEmail,
          channel: "max" as RecoveryChannel,
          admin: {
            actorId: adminId,
            sessionId: adminSession.sessionId,
            currentPassword: ADMIN_PASSWORD,
            confirmed: true,
            basis: "Тест last_login_at",
          },
        },
        deliver,
      );
      assert.equal(issued, true);
      assert.equal(messages.length, 1);
      const login = await loginWithRecoveryCode(pool, employeeEmail, codeFromMessage(messages[0]!));
      assert.ok(login);
      const row = await pool.query<{ last_login_at: Date | null }>(
        "SELECT last_login_at FROM users WHERE LOWER(email)=$1",
        [employeeEmail],
      );
      assert.ok(row.rows[0]?.last_login_at);
      const list = await request(app)
        .get("/api/admin/access/employees")
        .set({ Origin: ORIGIN, Cookie: adminCookie });
      assert.equal(list.status, 200);
      const employee = (list.body.items as { email: string; lastLoginAt: string | null }[]).find(
        (e) => e.email === employeeEmail,
      );
      assert.ok(employee?.lastLoginAt);
    } finally {
      if (prevAdminPin === undefined) delete process.env.PASSWORD_RECOVERY_ADMIN_USER_ID;
      else process.env.PASSWORD_RECOVERY_ADMIN_USER_ID = prevAdminPin;
    }
  });

  it("list lastLoginAt falls back to latest session when last_login_at is null", async () => {
    const target = await createTestUser({
      databaseUrl,
      email: "ae-session-fallback@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Сеанс Фолбэк",
      role: "manager",
    });
    await pool.query("UPDATE users SET b24_user_id=88011, last_login_at=NULL WHERE id=$1", [target.id]);
    const sessionCreated = new Date("2024-06-15T12:00:00.000Z");
    await pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at, created_at)
       VALUES ($1, $2, NOW() + INTERVAL '1 day', $3)`,
      [target.id, "a".repeat(64), sessionCreated.toISOString()],
    );
    const list = await request(app)
      .get("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie });
    assert.equal(list.status, 200);
    const employee = (list.body.items as { id: string; lastLoginAt: string | null }[]).find(
      (e) => e.id === target.id,
    );
    assert.equal(employee?.lastLoginAt, sessionCreated.toISOString());
  });

  it("list lastLoginAt is null without login date or sessions", async () => {
    const target = await createTestUser({
      databaseUrl,
      email: "ae-never-login@test.local",
      password: ADMIN_PASSWORD,
      fullName: "Не Входил",
      role: "manager",
    });
    await pool.query("UPDATE users SET b24_user_id=88012, last_login_at=NULL WHERE id=$1", [target.id]);
    await pool.query("DELETE FROM sessions WHERE user_id=$1", [target.id]);
    const list = await request(app)
      .get("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie });
    assert.equal(list.status, 200);
    const employee = (list.body.items as { id: string; lastLoginAt: string | null }[]).find(
      (e) => e.id === target.id,
    );
    assert.equal(employee?.lastLoginAt, null);
  });

  it("audit rows never contain password material", async () => {
    const create = await request(app)
      .post("/api/admin/access/employees")
      .set({ Origin: ORIGIN, Cookie: adminCookie, "Content-Type": "application/json" })
      .send({
        email: "ae-audit@test.local",
        fullName: "Аудит",
        role: "manager",
        b24UserId: 88009,
        mode: "active",
      });
    const pwd = create.body.temporaryPassword as string;
    const audits = await pool.query("SELECT * FROM access_audit_log");
    assert.equal(JSON.stringify(audits.rows).includes(pwd), false);
    const userRow = await pool.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE LOWER(email)=$1",
      ["ae-audit@test.local"],
    );
    assert.ok(await verifyPassword(pwd, userRow.rows[0]!.password_hash));
  });
});