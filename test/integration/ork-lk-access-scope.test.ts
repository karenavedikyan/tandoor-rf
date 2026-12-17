import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createMcpToken } from "../../src/mcp/tokens";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { linkUserToEmployee } from "../helpers/access-db-fixtures";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};
let mcpManagerToken = "";

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "put" | "patch", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    client: { name: `Клиент ${taskId}` },
    manager: { name: "Менеджер", b24_id: 88001 },
    fields: { product: "Дверь" },
    category: "VH",
    stage: "P4",
    test_mode: true,
    ...over,
  };
}

function approvalBody(taskId: number) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [88101],
    question: "Подтвердить?",
    options: ["ok", "no", "edit"],
    due_at: "2026-12-20T12:00:00+03:00",
    priority: "normal",
  };
}

async function login(key: string, email: string) {
  const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
    email,
    password: PASSWORD,
  });
  assert.equal(res.status, 200, `login ${key}`);
  cookies[key] = res.headers["set-cookie"]![0]!.split(";")[0]!;
}

describe("ORK LK access scope", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 3 });
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();

    const defs: Array<[string, string, string]> = [
      ["ork", "Сотрудник ОРК", "manager"],
      ["director", "Директор ЛК", "director"],
      ["mgr", "Менеджер зоны", "manager"],
      ["reg", "Региональный", "regional_manager"],
      ["ropPlain", "РОП без ОРК", "rop"],
      ["former", "Бывший согласующий", "manager"],
      ["admin", "Админ ЛК", "admin"],
      ["cmOrk", "Клиентский менеджер ОРК", "manager"],
    ];
    for (const [key, name, role] of defs) {
      const u = await createTestUser({
        databaseUrl: url,
        email: `${key}.ork-scope@test.local`,
        password: PASSWORD,
        fullName: name,
        role,
      });
      users[key] = { id: u.id, email: `${key}.ork-scope@test.local` };
    }

    await login("ork", users.ork!.email);
    await login("director", users.director!.email);
    await login("mgr", users.mgr!.email);
    await login("reg", users.reg!.email);
    await login("ropPlain", users.ropPlain!.email);
    await login("former", users.former!.email);
    await login("admin", users.admin!.email);
    await login("cmOrk", users.cmOrk!.email);

    await lk("put", `/admin/profiles/${users.ork!.id}`, "admin").send({ ork_role: "ork_head", b24_user_id: 88101 }).expect(200);
    await lk("put", `/admin/profiles/${users.cmOrk!.id}`, "admin").send({ ork_role: "client_manager", b24_user_id: 88002 }).expect(200);

    const managerGuid = "e5555555-5555-4555-8555-555555555555";
    const regGuid = "b8888888-8888-4888-8888-888888888888";
    const clientGuid = "f6666666-6666-4666-8666-666666666666";
    await linkUserToEmployee({
      databaseUrl: url,
      userId: users.mgr!.id,
      employeeId: managerGuid,
      confirmedByUserId: users.admin!.id,
    });
    await linkUserToEmployee({
      databaseUrl: url,
      userId: users.reg!.id,
      employeeId: regGuid,
      confirmedByUserId: users.admin!.id,
    });
    await db.query(
      `INSERT INTO onec_v3_legal_entities (guid_client, name_client, managers)
       VALUES ($1::uuid, 'Клиент зоны', $2::jsonb)
       ON CONFLICT (guid_client) DO UPDATE SET managers = EXCLUDED.managers`,
      [clientGuid, JSON.stringify({ guidManager: managerGuid, guidRegionalManager: regGuid })],
    );

    await agent("put", "/claims/1088001").send(
      claimBody(1088001, { manager: { name: "Менеджер зоны", b24_id: 88001 } }),
    );
    await db.query(`UPDATE ork_claims SET lk_client_guid = $2::uuid WHERE b24_task_id = $1`, [1088001, clientGuid]);
    mcpManagerToken = (
      await createMcpToken(db, {
        userId: users.mgr!.id,
        label: "mgr-scope-mcp",
        createdBy: users.admin!.id,
      })
    ).token;
  });

  after(async () => {
    await db.end();
    await resetPoolForTests();
  });

  it("manager/regional/ROP without ORK role: no claims list or card, empty ORK menu group", async () => {
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1088001")).rows[0]!.id;
    for (const who of ["mgr", "reg", "ropPlain"] as const) {
      assert.equal((await lk("get", "/claims", who)).status, 403, who);
      assert.equal((await lk("get", `/claims/${claimId}`, who)).status, 403, who);
      const me = await lk("get", "/me", who);
      assert.equal(me.status, 403, `${who} /me`);
    }
  });

  it("manager with open approval: only approvals in menu; claim opens until decision", async () => {
    const apr = await agent("post", "/approvals").send(approvalBody(1088001));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.mgr!.id],
    );
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1088001")).rows[0]!.id;
    const me = await lk("get", "/me", "mgr");
    assert.equal(me.status, 200);
    assert.equal(me.body.menu.approvals, true);
    assert.equal(me.body.menu.claims, false);
    assert.equal(me.body.menu.agents, false);
    assert.equal(me.body.menu.settings, false);
    assert.equal((await lk("get", `/claims/${claimId}`, "mgr")).status, 200);
    assert.equal(
      (await lk("post", `/claims/${claimId}/comments`, "mgr").send({ text: "Комментарий согласующего" })).status,
      200,
    );
    await lk("post", `/approvals/${aprId}/decision`, "mgr").send({ decision: "ok" });
    assert.equal((await lk("get", `/claims/${claimId}`, "mgr")).status, 403);
    assert.equal(
      (await lk("post", `/claims/${claimId}/comments`, "mgr").send({ text: "После решения" })).status,
      403,
    );
  });

  it("ORK client_manager opens claim card after they already decided", async () => {
    await agent("put", "/claims/1088002").send(claimBody(1088002));
    const claimId = (await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1088002")).rows[0]!.id;
    const apr = await agent("post", "/approvals").send(approvalBody(1088002));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.cmOrk!.id],
    );
    await lk("post", `/approvals/${aprId}/decision`, "cmOrk").send({ decision: "ok" });
    assert.equal((await lk("get", `/claims/${claimId}`, "cmOrk")).status, 200);
  });

  it("former approver without pending requests loses access", async () => {
    const apr = await agent("post", "/approvals").send(approvalBody(1088001));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid, decision = 'ok', decided_at = NOW() WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.former!.id],
    );
    assert.equal((await lk("get", "/claims", "former")).status, 403);
    assert.equal((await lk("get", "/me", "former")).status, 403);
  });

  it("director without ORK profile sees full claims menu and list", async () => {
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [users.director!.id]);
    const me = await lk("get", "/me", "director");
    assert.equal(me.status, 200);
    assert.equal(me.body.menu.claims, true);
    assert.equal(me.body.menu.dashboard, true);
    assert.equal(me.body.menu.agents, true);
    assert.equal(me.body.menu.settings, true);
    const list = await lk("get", "/claims", "director");
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.body.items) && list.body.items.length >= 1);
  });

  it("ROP with pending approval has no agents or settings", async () => {
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [users.ropPlain!.id]);
    const apr = await agent("post", "/approvals").send(approvalBody(1088001));
    const aprId = apr.body.approval_id as string;
    await db.query(
      `UPDATE ork_approval_approvers SET user_id = $2::uuid, decision = NULL WHERE approval_id = $1 AND approver_slot = 1`,
      [aprId, users.ropPlain!.id],
    );
    const me = await lk("get", "/me", "ropPlain");
    assert.equal(me.status, 200);
    assert.equal(me.body.menu.approvals, true);
    assert.equal(me.body.menu.agents, false);
    assert.equal(me.body.menu.settings, false);
    assert.equal((await lk("get", "/agents", "ropPlain")).status, 403);
    assert.equal((await lk("get", "/settings/approvals", "ropPlain")).status, 403);
  });

  it("MCP ork claims list forbidden for manager without list rights", async () => {
    const res = await request(app)
      .post("/api/mcp")
      .set("Authorization", `Bearer ${mcpManagerToken}`)
      .send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ork_claims", arguments: { status: "all" } } });
    const code = res.body.result?.structuredContent?.code ?? res.body.error?.data?.code;
    assert.equal(code, "FORBIDDEN");
  });

  it("director with employee link (full client base) without ORK still lists claims as LK director", async () => {
    const directorGuid = "a7777777-7777-4777-8777-777777777777";
    await linkUserToEmployee({
      databaseUrl: getIntegrationDatabaseUrl(),
      userId: users.director!.id,
      employeeId: directorGuid,
      confirmedByUserId: users.admin!.id,
    });
    await db.query(`DELETE FROM ork_profiles WHERE user_id = $1::uuid`, [users.director!.id]);
    assert.equal((await lk("get", "/claims", "director")).status, 200);
  });
});