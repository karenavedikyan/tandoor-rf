import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { resetPoolForTests } from "../../src/db/pool";
import { computeClaimIntake } from "../../src/ork/claim-intake";
import { loadClaimIntakeSource } from "../../src/ork/claim-intake-load";
import { putOrkB24Agent } from "../../src/ork/agents-b24-admin";
import { createTestUser, getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkB24ReadPinnedRequestForTests } from "../../src/ork/b24-events/b24-read";
import { createBitrixMockPinnedRequest } from "../helpers/bitrix24-mock-fetch";

let db: Pool;
let databaseUrl: string;

before(async () => {
  databaseUrl = getIntegrationDatabaseUrl();
  setIntegrationEnv(databaseUrl);
  resetPoolForTests();
  await prepareDatabase(databaseUrl);
  db = new Pool({ connectionString: databaseUrl });
  setOrkB24ReadPinnedRequestForTests(
    createBitrixMockPinnedRequest({
      handlers: {
        "user.get": () => ({ result: [{ ID: 9001, NAME: "Агент", LAST_NAME: "Тест" }] }),
      },
    }),
  );
});

after(async () => {
  await db?.end();
});

describe("ork claim intake migration 116", () => {
  it("stores intake flags on claim", async () => {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage, intake_flags)
       VALUES (99001, '99001', 'Тест', 'P1', '{"photo":{"note":"нет этикетки"}}'::jsonb)
       RETURNING id::text`,
    );
    const id = ins.rows[0]!.id;
    const src = await loadClaimIntakeSource(db, id);
    const intake = computeClaimIntake(src);
    assert.ok(intake.missing.some((m) => m.key === "photo"));
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [id]);
  });

  it("allows claim_intake_human in ork_claim_events", async () => {
    const ins = await db.query<{ id: string }>(
      `INSERT INTO ork_claims (b24_task_id, claim_no, client_name, stage)
       VALUES (99002, '99002', 'Тест', 'P1') RETURNING id::text`,
    );
    const claimId = ins.rows[0]!.id;
    const actor = await createTestUser({
      databaseUrl,
      email: `ork-intake-ev-${Date.now()}@example.com`,
      password: "test-password-long",
      fullName: "Тест",
      role: "manager",
    });
    await db.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_user_id, actor_label)
       VALUES ($1::uuid, 'claim_intake_human', 'Данные рекламации: тест', $2::uuid, 'Тест')`,
      [claimId, actor.id],
    );
    await db.query(`DELETE FROM ork_claims WHERE id = $1::uuid`, [claimId]);
  });
});

describe("b24 agents admin", () => {
  it("rejects LK user id conflict", async () => {
    await db.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('test_agent', 'ork', 'Тест', TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE`,
    );
    const user = await createTestUser({
      databaseUrl,
      email: `ork-intake-${Date.now()}@example.com`,
      password: "test-password-long",
      fullName: "Сотрудник",
      role: "manager",
    });
    await db.query(`UPDATE users SET b24_user_id = 424242 WHERE id = $1::uuid`, [user.id]);
    await assert.rejects(
      () => putOrkB24Agent(db, "test_agent", { b24_user_id: 424242 }, user.id),
      (err: { code?: string }) => err.code === "B24_USER_LK_STAFF",
    );
  });

  it("rejects missing b24 user", async () => {
    setOrkB24ReadPinnedRequestForTests(createBitrixMockPinnedRequest({ handlers: { "user.get": () => ({ result: [] }) } }));
    const admin = await createTestUser({
      databaseUrl,
      email: `ork-b24-admin-${Date.now()}@example.com`,
      password: "test-password-long",
      fullName: "Админ",
      role: "admin",
    });
    await assert.rejects(
      () => putOrkB24Agent(db, "coordinator", { b24_user_id: 404404 }, admin.id),
      (err: { code?: string }) => err.code === "B24_USER_NOT_FOUND",
    );
  });
});