import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function agent(method: "put" | "post" | "get", path: string) {
  return request(app)[method](`/api/ork/agent${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "put" | "post" | "patch" | "delete", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

async function login(email: string, key: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

describe("ORK stage settings", { concurrency: false }, () => {
  before(async () => {
    const databaseUrl = getIntegrationDatabaseUrl();
    setIntegrationEnv(databaseUrl, ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.ORK_MESSENGER_DELIVERY_ENABLED = "false";
    await prepareDatabase(databaseUrl);
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    await db.query(`UPDATE ork_settings SET executor='agents' WHERE id=1`);
    await resetPoolForTests();
    setOrkWebhookFetchForTests(async () => new Response("{}", { status: 200 }));
    const { createApp } = await import("../../src/server");
    app = createApp();
    const admin = await createTestUser({
      databaseUrl,
      email: "ork-stages-admin@test.local",
      password: PASSWORD,
      fullName: "Админ",
      role: "admin",
    });
    const rop = await createTestUser({
      databaseUrl,
      email: "ork-stages-rop@test.local",
      password: PASSWORD,
      fullName: "РОП",
      role: "rop",
    });
    const orkAdmin = await createTestUser({
      databaseUrl,
      email: "ork-stages-orkadmin@test.local",
      password: PASSWORD,
      fullName: "Админ ОРК",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_admin', 881001, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_admin', active=TRUE`,
      [orkAdmin.id],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_head', 881002, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [rop.id],
    );
    void admin;
    await login("ork-stages-admin@test.local", "admin");
    await login("ork-stages-rop@test.local", "rop");
    await login("ork-stages-orkadmin@test.local", "orkAdmin");
    const seedCount = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ork_stages");
    assert.ok(Number(seedCount.rows[0]?.n) >= 19, "миграция 101: сид этапов");
  });

  after(async () => {
    setOrkWebhookFetchForTests(undefined);
    await db.end();
    await resetPoolForTests();
  });

  it("rename reflected in claim card and approval stage_title", async () => {
    const renamed = `Тест P4 ${Date.now()}`;
    await lk("patch", "/settings/stages/P4", "admin").send({ title: renamed }).expect(200);
    await request(app)
      .put("/api/ork/v1/claims/1059001")
      .set("Authorization", `Bearer ${AGENT_KEY}`)
      .set("Content-Type", "application/json")
      .send({
        b24_task_id: 1059001,
        claim_no: "9001",
        client: { name: "Клиент" },
        manager: { name: "М", b24_id: 881002 },
        fields: { product: "Дверь" },
        category: "VH",
        stage: "P4",
        test_mode: true,
      })
      .expect(201);
    const claimRow = await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1059001");
    const claimId = claimRow.rows[0]!.id;
    const card = await lk("get", `/claims/${claimId}`, "rop");
    assert.equal(card.status, 200);
    assert.ok(
      (card.body.approvals || []).length >= 0,
      "card loads",
    );
    const approval = await request(app)
      .post("/api/ork/v1/approvals")
      .set("Authorization", `Bearer ${AGENT_KEY}`)
      .send({
        claim_b24_task_id: 1059001,
        stage: "P4",
        approver_roles: ["ork_head"],
        approver_b24_ids: [881002],
        question: "Подтвердить?",
        options: ["ok", "no"],
        due_at: "2026-12-20T12:00:00+03:00",
      })
      .expect(201);
    void approval;
    const card2 = await lk("get", `/claims/${claimId}`, "rop");
    const apr = (card2.body.approvals || []).find((a: { stage: string }) => a.stage === "P4");
    assert.ok(apr, "approval on P4");
    assert.equal(apr.stage_title, renamed);
  });

  it("hidden stage excluded from change list; custom stage validated in agent API", async () => {
    await lk("patch", "/settings/stages/P2", "admin").send({ hidden: true }).expect(200);
    const created = await lk("post", "/settings/stages", "admin").send({
      title: "Свой этап P",
      scale_short: "Свой",
      group: "P",
      after_code: "P6",
      default_agent: "coordinator",
    }).expect(200);
    const customCode = created.body.code as string;
    assert.match(customCode, /^P\d+$/);
    const stagesAgent = await agent("get", "/stages").expect(200);
    assert.ok(stagesAgent.body.items.some((r: { code: string }) => r.code === customCode));
    await agent("put", `/claims/1059002`).send({
      b24_task_id: 1059002,
      claim_no: "9002",
      client: { name: "Клиент" },
      manager: { name: "М", b24_id: 881002 },
      fields: { product: "Дверь" },
      category: "VH",
      stage: customCode,
      test_mode: true,
    }).expect(201);
    await agent("put", "/claims/1059003").send({
      b24_task_id: 1059003,
      claim_no: "9003",
      client: { name: "Клиент" },
      manager: { name: "М", b24_id: 881002 },
      fields: { product: "Дверь" },
      category: "VH",
      stage: "P0_BAD",
      test_mode: true,
    }).expect(422);
    const claimRow = await db.query<{ id: string }>("SELECT id::text FROM ork_claims WHERE b24_task_id=1059001");
    const card = await lk("get", `/claims/${claimRow.rows[0]!.id}`, "rop");
    const codes = (card.body.stages || []).map((s: { code: string }) => s.code);
    assert.ok(!codes.includes("P2"), "hidden P2 not in change list");
    assert.ok(codes.includes(customCode), "custom stage in change list");
  });

  it("forbids deleting base stage and restricts mutations to ork_admin/admin", async () => {
    const forbidden = await lk("delete", "/settings/stages/P1", "rop");
    assert.equal(forbidden.status, 403);
    const denied = await lk("delete", "/settings/stages/P1", "orkAdmin");
    assert.equal(denied.status, 409);
    const ropPatch = await lk("patch", "/settings/stages/P3", "rop").send({ title: "X" });
    assert.equal(ropPatch.status, 403);
    const custom = await lk("post", "/settings/stages", "orkAdmin").send({
      title: "Удаляемый",
      scale_short: "Удал",
      group: "M",
      after_code: "M5",
      default_agent: "mechanics",
    }).expect(200);
    await lk("delete", `/settings/stages/${custom.body.code}`, "orkAdmin").expect(200);
  });
});