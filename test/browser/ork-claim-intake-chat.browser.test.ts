import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const PASSWORD = "StrongPass123!";

describe("ORK block1 intake chat browser", () => {
  let fixture: BrowserHttpFixture;
  let pool: Pool;

  before(async () => {
    fixture = await startBrowserHttpFixture({ attachmentsDir: "tmp/ork-intake-chat-browser" });
    pool = new Pool({ connectionString: fixture.databaseUrl, max: 2 });
    await createTestUser({
      databaseUrl: fixture.databaseUrl,
      email: "ork-intake-browser@test.local",
      password: PASSWORD,
      fullName: "ОРК браузер",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO NOTHING`,
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       SELECT id, 'ork_executor', TRUE FROM users WHERE email = 'ork-intake-browser@test.local'
       ON CONFLICT (user_id) DO UPDATE SET active = TRUE`,
    );
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fixture);
  });

  it("card P1 shows intake section and b24 agents settings page loads", async () => {
    const taskId = 7766001;
    const login = await fetch(`${fixture.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fixture.baseUrl },
      body: JSON.stringify({ email: "ork-intake-browser@test.local", password: PASSWORD }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const put = await fetch(`${fixture.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-agent-key-0123456789abcdef-XYZ",
      },
      body: JSON.stringify({
        b24_task_id: taskId,
        claim_no: String(taskId).slice(-6),
        client: { name: "Браузерный клиент" },
        manager: { name: "М" },
        category: "VH",
        type: "defect",
        stage: "P1",
        test_mode: true,
        current_agent_code: "coordinator",
      }),
    });
    assert.equal(put.status, 200);
    const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const page = await fixture.browser.newPage({ viewport: { width: 1366, height: 768 } });
    await page.goto(`${fixture.baseUrl}/ork/claim.html?id=${claimId}`, { waitUntil: "networkidle" });
    await page.evaluate((c) => {
      document.cookie = c;
    }, cookie);
    await page.reload({ waitUntil: "networkidle" });
    const intakeTitle = await page.locator("text=Данные рекламации").first().textContent();
    assert.ok(intakeTitle);
    await page.goto(`${fixture.baseUrl}/ork.html#settings/b24-agents`, { waitUntil: "networkidle" });
    const agentsHeading = await page.locator("text=Агенты в Битрикс24").first().textContent();
    assert.ok(agentsHeading);
    await page.close();
  });
});