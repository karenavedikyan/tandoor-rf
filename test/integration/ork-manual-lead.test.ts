import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { randomUUID } from "node:crypto";
import { resetPoolForTests } from "../../src/db/pool";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { attemptAgentDelivery, setOrkWebhookFetchForTests } from "../../src/ork/agent-webhook";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};
const hookBodies: Array<Record<string, unknown>> = [];
const clientGuid = randomUUID();

function agent(method: "put" | "post", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "post" | "patch", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
    Origin: ORIGIN,
    "Content-Type": "application/json",
    Cookie: cookies[who]!,
  });
}

async function flushAgentWebhook(outboxId: number | null | undefined): Promise<void> {
  if (outboxId != null && Number.isFinite(outboxId)) {
    await attemptAgentDelivery(db, outboxId);
  }
}

describe("ORK manual lead", { concurrency: false }, () => {
  let orkUserId = "";
  let managerUserId = "";

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url, ORIGIN);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    process.env.AGENT_WEBHOOK_URL = "http://127.0.0.1:9/hook";
    process.env.AGENT_WEBHOOK_TOKEN = "test-webhook-token-01";
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });
    setOrkWebhookFetchForTests((async (_url, init) => {
      hookBodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);

    const admin = await createTestUser({
      databaseUrl: url,
      email: "ork-manual-admin@test.local",
      password: PASSWORD,
      fullName: "Admin",
      role: "admin",
    });
    orkUserId = (
      await createTestUser({
        databaseUrl: url,
        email: "ork-manual-coord@test.local",
        password: PASSWORD,
        fullName: "ORK coord",
        role: "manager",
      })
    ).id;
    managerUserId = (
      await createTestUser({
        databaseUrl: url,
        email: "ork-manual-mgr@test.local",
        password: PASSWORD,
        fullName: "Manager only",
        role: "manager",
      })
    ).id;

    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_executor', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_executor', active=TRUE`,
      [orkUserId],
    );
    await db.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'client_manager', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='client_manager', active=TRUE`,
      [managerUserId],
    );
    await db.query(
      `INSERT INTO onec_v3_legal_entities (guid_client, name_client, inn, managers)
       VALUES ($1::uuid, 'Клиент ручной ORK', '7700000000', $2::jsonb)
       ON CONFLICT (guid_client) DO UPDATE SET name_client = EXCLUDED.name_client`,
      [clientGuid, JSON.stringify({ nameManager: "Менеджер Тест" })],
    );

    const { createApp } = await import("../../src/server");
    app = createApp();
    for (const [who, email] of [
      ["admin", admin.email],
      ["ork", "ork-manual-coord@test.local"],
      ["manager", "ork-manual-mgr@test.local"],
    ] as const) {
      const res = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
        email,
        password: PASSWORD,
      });
      cookies[who] = res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    }
  });

  after(async () => {
    setOrkWebhookFetchForTests(null);
    await db.end();
  });

  it("manager without ORK create role cannot create claim", async () => {
    const me = await lk("get", "/me", "manager");
    assert.equal(me.body.user.canCreateClaim, false);
    const r = await lk("post", "/claims", "manager").send({
      lk_client_guid: clientGuid,
      category: "VH",
      claim_type: "defect",
      due_at: "2026-12-20",
      lead_mode: "agents",
      description: "Тест",
    });
    assert.equal(r.status, 403);
  });

  it("creates LK claim for agents and emits claim.created", async () => {
    hookBodies.length = 0;
    const due = "2026-12-22";
    const created = await lk("post", "/claims", "ork").send({
      lk_client_guid: clientGuid,
      category: "MK",
      claim_type: "mechanical",
      amount_estimate: 1000,
      due_at: due,
      lead_mode: "agents",
      description: "Царапина на фасаде",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.ok(created.body.claim_id);
    const createdOutbox = await db.query<{ id: string }>(
      `SELECT id::text FROM ork_agent_webhook_outbox WHERE event_type='claim.created' ORDER BY id DESC LIMIT 1`,
    );
    await flushAgentWebhook(Number(createdOutbox.rows[0]?.id));
    const row = await db.query<{ lk_source: string; manual_by: string | null; b24_task_id: string }>(
      `SELECT lk_source, manual_by::text, b24_task_id::text FROM ork_claims WHERE id=$1::uuid`,
      [created.body.claim_id],
    );
    assert.equal(row.rows[0]!.lk_source, "lk");
    assert.equal(row.rows[0]!.manual_by, null);
    assert.ok(Number(row.rows[0]!.b24_task_id) >= 900000001);
    const ev = hookBodies.find((b) => b.event === "claim.created");
    assert.ok(ev, "expected claim.created webhook");
    assert.equal(ev!.claim_no, created.body.claim_no);
  });

  it("creates LK claim in manual mode without claim.created", async () => {
    hookBodies.length = 0;
    const created = await lk("post", "/claims", "ork").send({
      lk_client_guid: clientGuid,
      category: "VH",
      claim_type: "shortage",
      due_at: "2026-12-23",
      lead_mode: "manual",
      description: "Недопоставка фурнитуры",
    });
    assert.equal(created.status, 200);
    const row = await db.query<{ manual_by: string }>(
      `SELECT manual_by::text FROM ork_claims WHERE id=$1::uuid`,
      [created.body.claim_id],
    );
    assert.equal(row.rows[0]!.manual_by, orkUserId);
    assert.equal(hookBodies.some((b) => b.event === "claim.created"), false);
  });

  it("take and release manual lead with agent events", async () => {
    const put = await agent("put", "/claims/1099111").send({
      b24_task_id: 1099111,
      claim_no: "9111",
      client: { name: "Агентский" },
      manager: { name: "M" },
      fields: {},
      category: "VH",
      stage: "P2",
      test_mode: true,
    });
    assert.equal(put.status, 201);
    const claimId = put.body.claim_id as string;
    hookBodies.length = 0;
    const take = await lk("post", `/claims/${claimId}/take-manual`, "ork").send({});
    assert.equal(take.status, 200, JSON.stringify(take.body));
    await flushAgentWebhook(take.body.outbox_id as number);
    assert.ok(hookBodies.some((b) => b.event === "claim.taken"));
    const blocked = await agent("put", `/claims/1099111`).send({
      b24_task_id: 1099111,
      claim_no: "9111",
      client: { name: "Агентский" },
      manager: { name: "M" },
      fields: { product: "x" },
      category: "VH",
      stage: "P3",
      test_mode: true,
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error?.code, "manual_lead");
    hookBodies.length = 0;
    const release = await lk("post", `/claims/${claimId}/release-manual`, "ork").send({});
    assert.equal(release.status, 200);
    await flushAgentWebhook(release.body.outbox_id as number);
    assert.ok(hookBodies.some((b) => b.event === "claim.released"));
  });

  it("marks factory compensation on F4", async () => {
    const put = await agent("put", "/claims/1099222").send({
      b24_task_id: 1099222,
      claim_no: "9222",
      client: { name: "Фабрика" },
      manager: { name: "M" },
      fields: {},
      category: "VH",
      stage: "F4",
      test_mode: true,
    });
    assert.equal(put.status, 201);
    const claimId = put.body.claim_id as string;
    hookBodies.length = 0;
    const cmp = await lk("post", `/claims/${claimId}/compensation`, "ork").send({ amount: 15000, comment: "по акту" });
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    await flushAgentWebhook(cmp.body.outbox_id as number);
    const stage = await db.query<{ stage: string }>(`SELECT stage FROM ork_claims WHERE id=$1::uuid`, [claimId]);
    assert.equal(stage.rows[0]!.stage, "F5");
    const ev = hookBodies.find((b) => b.event === "claim.stage_changed");
    assert.ok(ev);
    assert.equal(ev!.stage, "F5");
  });
});