import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { resetPoolForTests } from "../../src/db/pool";
import { computeClaimIntake } from "../../src/ork/claim-intake";
import { loadClaimIntakeSource } from "../../src/ork/claim-intake-load";
import { putOrkB24Agent } from "../../src/ork/agents-b24-admin";
import { getIntegrationDatabaseUrl, prepareDatabase, setIntegrationEnv } from "../helpers/test-db";
import { setOrkB24ReadPinnedRequestForTests } from "../../src/ork/b24-events/b24-read";
import { createBitrixMockPinnedRequest } from "../helpers/bitrix24-mock-fetch";

let db: Pool;

before(async () => {
  setIntegrationEnv();
  resetPoolForTests();
  await prepareDatabase();
  db = new Pool({ connectionString: getIntegrationDatabaseUrl() });
  setOrkB24ReadPinnedRequestForTests(createBitrixMockPinnedRequest({ handlers: {} }));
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
});

describe("b24 agents admin", () => {
  it("rejects LK user id conflict", async () => {
    await db.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('test_agent', 'ork', 'Тест', TRUE)
       ON CONFLICT (code) DO UPDATE SET active = TRUE`,
    );
    const user = await db.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, b24_user_id) VALUES ($1, 'x', 'Сотрудник', 424242)
       ON CONFLICT DO NOTHING RETURNING id::text`,
      [`ork-intake-${Date.now()}@example.com`],
    );
    if (!user.rows[0]) return;
    await assert.rejects(
      () => putOrkB24Agent(db, "test_agent", { b24_user_id: 424242 }, user.rows[0]!.id),
      (err: { code?: string }) => err.code === "B24_USER_LK_STAFF",
    );
  });
});