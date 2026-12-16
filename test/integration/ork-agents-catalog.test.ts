import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function agentPut(path: string, body: unknown) {
  return request(app)
    .put(`/api/ork/v1${path}`)
    .set({ "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` })
    .send(body);
}

function lkGet(path: string, who: string) {
  return request(app).get(`/api/ork${path}`).set({ Origin: ORIGIN, Cookie: cookies[who]! });
}

async function login(email: string, key: string) {
  const res = await request(app)
    .post("/api/auth/login")
    .set({ Origin: ORIGIN, "Content-Type": "application/json" })
    .send({ email, password: PASSWORD });
  cookies[key] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
}

const BASE_AGENT = {
  code: "zone_test_agent",
  section: "ork",
  title: "Зонный агент",
  responsibility: "Тест зоны",
  sort_order: 50,
  active: true,
};

describe("ORK agents catalog zone + list API", { concurrency: false }, () => {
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

    const head = await createTestUser({
      databaseUrl: url,
      email: "ork-agents-zone-head@test.local",
      fullName: "Руководитель ОРК",
      role: "manager",
      password: PASSWORD,
    });
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 881001, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=881001, active=TRUE`,
      [head.id],
    );
    await login("ork-agents-zone-head@test.local", "head");
  });

  after(async () => {
    await db.end();
  });

  it("sync saves stages/categories and omits unknown codes", async () => {
    const bad = await agentPut("/agents", {
      items: [{ ...BASE_AGENT, stages: ["P99"] }],
    });
    assert.equal(bad.status, 422);

    const sync = await agentPut("/agents", {
      items: [{
        ...BASE_AGENT,
        stages: ["P1", "P4", "M2"],
        categories: ["VH", "MK"],
      }],
    });
    assert.equal(sync.status, 200, sync.text);

    const row = await db.query<{ stages: string[]; categories: string[] }>(
      `SELECT stages, categories FROM ork_agents WHERE code=$1`,
      [BASE_AGENT.code],
    );
    assert.deepEqual(row.rows[0]?.stages, ["P1", "P4", "M2"]);
    assert.deepEqual(row.rows[0]?.categories, ["VH", "MK"]);
  });

  it("sync without stages/categories leaves prior zone fields", async () => {
    const sync = await agentPut("/agents", {
      items: [{ ...BASE_AGENT, title: "Зонный агент v2" }],
    });
    assert.equal(sync.status, 200);
    const row = await db.query<{ stages: string[]; categories: string[]; title: string }>(
      `SELECT stages, categories, title FROM ork_agents WHERE code=$1`,
      [BASE_AGENT.code],
    );
    assert.equal(row.rows[0]?.title, "Зонный агент v2");
    assert.deepEqual(row.rows[0]?.stages, ["P1", "P4", "M2"]);
    assert.deepEqual(row.rows[0]?.categories, ["VH", "MK"]);
  });

  it("GET /api/ork/agents returns zone fields and idle / waiting_you states", async () => {
    await agentPut("/agents", {
      items: [
        { ...BASE_AGENT, active: true },
        {
          code: "idle_agent_x",
          section: "ork",
          title: "Свободный",
          responsibility: "",
          sort_order: 51,
          active: true,
        },
      ],
    });

    const claim = await agentPut("/claims/9911001", {
      b24_task_id: 9911001,
      claim_no: "91001",
      client: { name: "Клиент" },
      manager: { name: "Менеджер", b24_id: 1 },
      category: "VH",
      stage: "P4",
      test_mode: true,
      current_agent_code: BASE_AGENT.code,
      agent_status_label: "В работе",
    });
    assert.ok(claim.status === 200 || claim.status === 201);

    const apr = await request(app)
      .post("/api/ork/v1/approvals")
      .set({ Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" })
      .send({
        claim_b24_task_id: 9911001,
        stage: "P4",
        approver_roles: ["ork_head"],
        approver_b24_ids: [881001],
        question: "Подтвердить?",
        options: ["ok", "no"],
        due_at: "2026-12-20T12:00:00+03:00",
        priority: "normal",
      });
    assert.equal(apr.status, 201, apr.text);

    const res = await lkGet("/agents", "head");
    assert.equal(res.status, 200, res.text);
    const zoneAgent = (res.body.items as Array<Record<string, unknown>>).find((i) => i.code === BASE_AGENT.code);
    const idleAgent = (res.body.items as Array<Record<string, unknown>>).find((i) => i.code === "idle_agent_x");
    assert.ok(zoneAgent);
    assert.deepEqual(zoneAgent!.stages, ["P1", "P4", "M2"]);
    assert.deepEqual(zoneAgent!.categories, ["VH", "MK"]);
    assert.equal(zoneAgent!.state, "waiting_you");
    assert.equal(zoneAgent!.state_label, "Ждёт вас");
    assert.equal(typeof zoneAgent!.overdue_count, "number");
    assert.ok(Array.isArray(zoneAgent!.claims));
    assert.equal((zoneAgent!.claims as Array<{ stage: string }>)[0]?.stage, "P4");
    assert.ok(idleAgent);
    assert.equal(idleAgent!.state, "idle");
    assert.equal(idleAgent!.state_label, "Свободен");
  });
});