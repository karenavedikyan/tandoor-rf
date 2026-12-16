import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const users: Record<string, { id: string; email: string }> = {};
const cookies: Record<string, string> = {};

function lk(method: "get" | "put" | "patch", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({ Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookies[who]! });
}

function agentPut(taskId: number) {
  return request(app)
    .put(`/api/ork/v1/claims/${taskId}`)
    .set({ "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}`, "Idempotency-Key": `dash-${taskId}` })
    .send({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-4),
      b24_url: `https://optovik.bitrix24.ru/tasks/${taskId}`,
      created_at: "2026-12-10T11:51:00+03:00",
      client: { name: `Клиент ${taskId}`, inn: "231234567890", phone: "+7 918 000-00-00", is_top: false, is_key: false },
      manager: { name: "Скляров", b24_id: 501 },
      fields: { product: "Товар", appeal_date: "2026-12-10" },
      category: "VH",
      type: "defect",
      stage: "P2",
      sla: { client_reply_due: new Date(Date.now() + 3600_000).toISOString() },
      amount_estimate: 200_000,
      repeat_of: [],
      agent_blocks: [],
      drafts: [],
      test_mode: true,
    });
}

describe("GET /api/ork/dashboard", { concurrency: false }, () => {
  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    Object.assign(process.env, {
      ORK_ENABLED: "true",
      ORK_AGENT_API_KEY: AGENT_KEY,
      AGENT_WEBHOOK_URL: "http://127.0.0.1:9/agent-hook",
      ORK_PUBLIC_ORIGIN: "https://lk.tandoor.ru",
    });
    await prepareDatabase(url);
    db = new Pool({ connectionString: url, max: 2 });
    const people: Array<[string, string, string]> = [
      ["ork", "Облучкова Ксения", "manager"],
      ["rop", "Гончаренко Дмитрий", "rop"],
      ["admin", "Админ Тандор", "admin"],
    ];
    for (const [key, name, role] of people) {
      const email = `dash-${key}@ork.test`;
      const u = await createTestUser({ databaseUrl: url, email, password: PASSWORD, fullName: name, role });
      users[key] = { id: u.id, email };
    }
    await resetPoolForTests();
    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const key of Object.keys(users)) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({ email: users[key]!.email, password: PASSWORD });
      cookies[key] = res.headers["set-cookie"]![0]!.split(";")[0]!;
    }
    await lk("put", `/admin/profiles/${users.ork!.id}`, "admin").send({ ork_role: "ork_head", b24_user_id: 111318 }).expect(200);
    await lk("put", `/admin/profiles/${users.rop!.id}`, "admin").send({ ork_role: "sales_head", b24_user_id: 12 }).expect(200);
    await lk("put", `/admin/profiles/${users.admin!.id}`, "admin").send({ ork_role: "ork_admin", b24_user_id: 2 }).expect(200);
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
    assert.equal((await agentPut(1057101)).status, 201);
    await db.query(
      `UPDATE ork_settings SET sla_client_reply_hours=3, sla_materials_days=4, sla_decision_days=2, sla_factory_days=5 WHERE id=1`,
    );
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("403 for ROP without dashboard access", async () => {
    const r = await lk("get", "/dashboard", "rop");
    assert.equal(r.status, 403);
    const me = await lk("get", "/me", "rop");
    assert.equal(me.body.menu.dashboard, false);
  });

  it("200 for ork_head with summary and norms from settings", async () => {
    const me = await lk("get", "/me", "ork");
    assert.equal(me.body.menu.dashboard, true);
    const r = await lk("get", "/dashboard", "ork");
    assert.equal(r.status, 200);
    assert.ok(r.body.summary.open >= 1);
    assert.equal(r.body.summary.amount_in_work_label, "200 тыс.");
    const clientNorm = r.body.sla_norms.find((n: { kind: string }) => n.kind === "client_reply");
    assert.ok(clientNorm);
    assert.match(clientNorm.subtitle, /норма 3 ч/);
    assert.match(clientNorm.subtitle, /P1–P3/);
  });

  it("admin can read dashboard", async () => {
    const r = await lk("get", "/dashboard", "admin");
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.slice_items));
  });

  it("records approver stats after decision", async () => {
    const taskId = 1057102;
    assert.equal((await agentPut(taskId)).status, 201);
    const createApr = await request(app)
      .post("/api/ork/v1/approvals")
      .set({ Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `apr-${taskId}` })
      .send({
        claim_b24_task_id: taskId,
        stage: "P4",
        approver_roles: ["ork_head"],
        approver_b24_ids: [111318],
        question: "Согласовать?",
        options: ["ok", "no", "edit"],
        amount: 0,
        due_at: new Date(Date.now() + 86400_000).toISOString(),
        priority: "normal",
      });
    assert.equal(createApr.status, 201);
    const approvalId = createApr.body.approval_id as string;
    const decided = await lk("post", `/approvals/${approvalId}/decision`, "ork").send({ decision: "ok" });
    assert.equal(decided.status, 200);
    const dash = await lk("get", "/dashboard", "ork");
    assert.ok(dash.body.approvers.length >= 1);
    const row = dash.body.approvers.find((a: { user_id: string }) => a.user_id === users.ork!.id);
    assert.ok(row);
    assert.ok(row.decisions >= 1);
    assert.ok(row.avg_ms >= 0);
    assert.ok(dash.body.approver_totals.decisions >= 1);
  });
});