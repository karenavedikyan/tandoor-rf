import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

describe("ORK block1 intake chat browser", () => {
  let fixture: BrowserHttpFixture;
  let pool: Pool;
  let cookie = "";

  before(async () => {
    fixture = await startBrowserHttpFixture({
      attachmentsDir: "tmp/ork-intake-chat-browser",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    pool = new Pool({ connectionString: fixture.databaseUrl, max: 2 });
    await createTestUser({
      databaseUrl: fixture.databaseUrl,
      email: "ork-intake-browser@test.local",
      password: fixture.password,
      fullName: "ОРК браузер",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, responsibility, sort_order, active)
       VALUES ('coordinator', 'ork', 'Координатор', 'Вести претензию', 1, TRUE)
       ON CONFLICT (code) DO UPDATE SET section = 'ork', active = TRUE`,
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active)
       SELECT id, 'ork_executor', TRUE FROM users WHERE email = 'ork-intake-browser@test.local'
       ON CONFLICT (user_id) DO UPDATE SET active = TRUE`,
    );
    const login = await fetch(`${fixture.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fixture.baseUrl },
      body: JSON.stringify({ email: "ork-intake-browser@test.local", password: fixture.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fixture);
  });

  it("card P1 shows intake section and b24 agents settings page loads", async () => {
    const taskId = 7766001;
    const put = await fetch(`${fixture.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${AGENT_KEY}`,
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
    assert.equal(put.status, 201);
    const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!
      .id;
    const page = await fixture.browser.newPage({
      viewport: { width: 1366, height: 768 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    await page.goto(`${fixture.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    const claimNo = String(taskId).slice(-6);
    try {
      await page.waitForFunction((no) => document.title.includes(no), claimNo, { timeout: 25_000 });
    } catch {
      const stateText = await page.locator("#ork-state").innerText().catch(() => "");
      throw new Error(`claim UI failed: state=${stateText} errors=${pageErrors.join(" | ")}`);
    }
    await page.waitForSelector('[data-claim-section="intake"]', { timeout: 10_000 });
    const intakeTitle = await page.locator('[data-claim-section="intake"] .ork-claim-section__title').textContent();
    assert.ok(intakeTitle);
    await page.goto(`${fixture.baseUrl}/ork/settings?tab=connection`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 20_000 });
    await page.waitForSelector("text=Агенты в Битрикс24", { timeout: 20_000 });
    const agentsHeading = await page.locator("text=Агенты в Битрикс24").first().textContent();
    assert.ok(agentsHeading);
    await page.close();
  });
});