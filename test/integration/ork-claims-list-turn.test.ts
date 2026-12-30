import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import request from "supertest";
import { Pool } from "pg";
import type express from "express";
import { resetPoolForTests } from "../../src/db/pool";
import { computeListStatus } from "../../src/ork/claims-list";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";

const ORIGIN = "http://127.0.0.1:3000";
const PASSWORD = "StrongPass123!";
const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ORK_EMAIL = "ork-list-turn@test.local";

let db: Pool;
let app: express.Application;
const cookies: Record<string, string> = {};

function agent(method: "put" | "get", path: string) {
  return request(app)[method](`/api/ork/v1${path}`)
    .set("Content-Type", "application/json")
    .set("Authorization", `Bearer ${AGENT_KEY}`);
}

function lk(method: "get" | "patch" | "put", path: string, who: string) {
  return request(app)[method](`/api/ork${path}`).set({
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
    fields: {
      product: "Дверь",
      qty: 1,
      realization_no: "r1",
      defect_reason: "d",
      client_requirement: "c",
      client_contact: "p",
    },
    category: "VH",
    type: "defect",
    stage: "P2",
    test_mode: true,
    current_agent_code: "coordinator",
    ...over,
  };
}

describe("ORK claims list turn column data", () => {
  let claimId = "";
  let orkUserId = "";
  const taskId = 1099101;

  before(async () => {
    const url = getIntegrationDatabaseUrl();
    setIntegrationEnv(url);
    process.env.ORK_ENABLED = "true";
    process.env.ORK_AGENT_API_KEY = AGENT_KEY;
    await prepareDatabase(url);
    await resetPoolForTests();
    db = new Pool({ connectionString: url, max: 3 });

    const ork = await createTestUser({
      databaseUrl: url,
      email: ORK_EMAIL,
      password: PASSWORD,
      fullName: "ORK List",
      role: "admin",
    });
    orkUserId = ork.id;
    const { createApp } = await import("../../src/server");
    app = createApp();
    const login = await request(app).post("/api/auth/login").set({ Origin: ORIGIN, "Content-Type": "application/json" }).send({
      email: ORK_EMAIL,
      password: PASSWORD,
    });
    cookies.ork = login.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
    await lk("put", `/admin/profiles/${orkUserId}`, "ork").send({ ork_role: "ork_head", b24_user_id: 991150 }).expect(200);

    const put = await agent("put", `/claims/${taskId}`).send(claimBody(taskId));
    assert.equal(put.status, 201);
    claimId = put.body.claim_id as string;
  });

  after(async () => {
    await db.end();
    await resetPoolForTests();
  });

  it("computeListStatus order matches list rules", () => {
    assert.equal(
      computeListStatus({ closed: true, waitingMe: true, waitingOthers: false, waitingClient: true, agentStatusLabel: "X" }),
      "Закрыта",
    );
    assert.equal(
      computeListStatus({ closed: false, waitingMe: true, waitingOthers: true, waitingClient: true, agentStatusLabel: "X" }),
      "Ждёт вас",
    );
    assert.equal(
      computeListStatus({ closed: false, waitingMe: false, waitingOthers: true, waitingClient: true, agentStatusLabel: "X" }),
      "Ждёт согласования",
    );
    assert.equal(
      computeListStatus({ closed: false, waitingMe: false, waitingOthers: false, waitingClient: true, agentStatusLabel: "Ждём фабрику" }),
      "Ждём фабрику",
    );
    assert.equal(
      computeListStatus({ closed: false, waitingMe: false, waitingOthers: false, waitingClient: true, agentStatusLabel: "" }),
      "Ждём: клиент",
    );
    assert.equal(
      computeListStatus({ closed: false, waitingMe: false, waitingOthers: false, waitingClient: false, agentStatusLabel: null }),
      "В работе",
    );
  });

  it("human stage change clears stale agent_status_label and waiting_client", async () => {
    await db.query(`UPDATE ork_claims SET stage = 'P2' WHERE id = $1::uuid`, [claimId]);
    await db.query(
      `UPDATE ork_claims SET agent_status_label = $2, waiting_client = $3::jsonb WHERE id = $1::uuid`,
      [claimId, "Ждём фабрику до 30.12", JSON.stringify({ since_at: "2026-12-10T12:00:00+03:00", note: "ждём фото" })],
    );
    const patch = await lk("patch", `/claims/${claimId}`, "ork").send({ stage: "P3" });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    const row = await db.query<{ agent_status_label: string; waiting_client: unknown; stage: string }>(
      `SELECT agent_status_label, waiting_client, stage FROM ork_claims WHERE id = $1::uuid`,
      [claimId],
    );
    assert.equal(row.rows[0]!.stage, "P3");
    assert.equal(row.rows[0]!.agent_status_label, "");
    assert.equal(row.rows[0]!.waiting_client, null);
    const list = await lk("get", "/claims", "ork");
    const item = (list.body.items as Array<{ id: string; status: string }>).find((i) => i.id === claimId);
    assert.ok(item);
    assert.equal(item!.status, "В работе");
  });

  it("agent stage change clears stale label unless new label in same PUT", async () => {
    await db.query(
      `UPDATE ork_claims SET stage = 'P2', agent_status_label = $2, waiting_client = $3::jsonb WHERE id = $1::uuid`,
      [claimId, "Старая строка", JSON.stringify({ since_at: "2026-12-10T12:00:00+03:00" })],
    );
    const cleared = await agent("put", `/claims/${taskId}`).send(claimBody(taskId, { stage: "P3" }));
    assert.equal(cleared.status, 200);
    const afterClear = await db.query<{ agent_status_label: string; stage: string }>(
      `SELECT agent_status_label, stage FROM ork_claims WHERE id = $1::uuid`,
      [claimId],
    );
    assert.equal(afterClear.rows[0]!.stage, "P3");
    assert.equal(afterClear.rows[0]!.agent_status_label, "");

    await db.query(`UPDATE ork_claims SET agent_status_label = 'Старая строка' WHERE id = $1::uuid`, [claimId]);
    const withNew = await agent("put", `/claims/${taskId}`).send(
      claimBody(taskId, { stage: "P4", agent_status_label: "Ждём фабрику до 31.12" }),
    );
    assert.equal(withNew.status, 200);
    const afterNew = await db.query<{ agent_status_label: string; stage: string }>(
      `SELECT agent_status_label, stage FROM ork_claims WHERE id = $1::uuid`,
      [claimId],
    );
    assert.equal(afterNew.rows[0]!.stage, "P4");
    assert.equal(afterNew.rows[0]!.agent_status_label, "Ждём фабрику до 31.12");
    const list = await lk("get", "/claims", "ork");
    const item = (list.body.items as Array<{ id: string; status: string }>).find((i) => i.id === claimId);
    assert.equal(item?.status, "Ждём фабрику до 31.12");
  });
});