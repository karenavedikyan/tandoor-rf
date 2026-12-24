import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

async function seedClaim(
  pool: Pool,
  fixture: BrowserHttpFixture,
  taskId: number,
  fields: Record<string, unknown> = { client_contact: "test@local" },
) {
  const put = await fetch(`${fixture.baseUrl}/api/ork/v1/claims/${taskId}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${AGENT_KEY}`,
    },
    body: JSON.stringify({
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-6),
      client: { name: "Браузерный клиент", phone: "+79990001122" },
      manager: { name: "М", b24_id: 501 },
      category: "VH",
      type: "defect",
      stage: "P1",
      test_mode: true,
      current_agent_code: "coordinator",
      fields,
    }),
  });
  assert.equal(put.status, 201);
  const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [taskId])).rows[0]!.id;
  return { claimId, taskId };
}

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
       ON CONFLICT (code) DO UPDATE SET section = 'ork', title = 'Координатор', active = TRUE`,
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
    const { claimId } = await seedClaim(pool, fixture, 7766001);
    const page = await fixture.browser.newPage({
      viewport: { width: 1366, height: 768 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    const claimNo = "766001";
    await page.goto(`${fixture.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    try {
      await page.waitForFunction((no) => document.title.includes(no), claimNo, { timeout: 25_000 });
    } catch {
      const stateText = await page.locator("#ork-state").innerText().catch(() => "");
      throw new Error(`claim UI failed: state=${stateText} errors=${pageErrors.join(" | ")}`);
    }
    await page.waitForSelector('[data-testid="ork-detail-intake"]', { timeout: 10_000 });
    const intakeTitle = await page.locator('[data-testid="ork-detail-intake"] .ork-detail-row__title').textContent();
    assert.ok(intakeTitle);
    await page.goto(`${fixture.baseUrl}/ork/settings?tab=connection`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 20_000 });
    await page.waitForSelector("text=Агенты в Битрикс24", { timeout: 20_000 });
    const agentsHeading = await page.locator("text=Агенты в Битрикс24").first().textContent();
    assert.ok(agentsHeading);
    await page.close();
  });

  it("chat draft survives rerenders; clears after send", async () => {
    const { claimId } = await seedClaim(pool, fixture, 7766002);
    const page = await fixture.browser.newPage({
      viewport: { width: 375, height: 812 },
      colorScheme: "dark",
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fixture.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 25_000 });
    const draft = "черновик чата блок1";
    await page.locator('[data-testid="ork-stage-chat-input"]').fill(draft);
    assert.equal(await page.locator('[data-testid="ork-stage-chat-input"]').inputValue(), draft);

    await page.locator('[data-claim-detail-toggle="intake"]').click();
    await page.waitForSelector('.ork-intake-fill[data-intake-key="product"]', { timeout: 10_000 });
    await page.locator('.ork-intake-fill[data-intake-key="product"]').click();
    await page.locator(".ork-intake-value").fill("Дверь браузер");
    await page.locator(".ork-intake-save").click();
    await page.waitForFunction(
      () => !document.querySelector(".ork-intake-edit"),
      undefined,
      { timeout: 15_000 },
    );

    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 15_000 });
    assert.equal(await page.locator('[data-testid="ork-stage-chat-input"]').inputValue(), draft);

    await page.locator('[data-testid="ork-stage-chat-send"]').click();
    await page.waitForFunction(
      () => {
        const inp = document.querySelector('[data-testid="ork-stage-chat-input"]');
        return inp && "value" in inp && !(inp as HTMLTextAreaElement).value;
      },
      undefined,
      { timeout: 15_000 },
    );

    await page.locator('[data-claim-detail-toggle="documents"]').click();
    await page.waitForSelector("#ork-attach-upload", { timeout: 15_000 });
    const chatInput = page.locator('[data-testid="ork-stage-chat-input"]');
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 15_000 });
    assert.equal(await chatInput.inputValue(), "");
    await page.close();
  });

  it("chat follows server after manual release and stage change", async () => {
    const taskId = 7766003;
    const fullFields = {
      client_contact: "test@local",
      product: "Дверь",
      qty: 1,
      realization_no: "Р-1",
      defect_reason: "скол",
      client_requirement: "замена",
      media: [{ name: "p.jpg", url: "https://example.com/p.jpg" }],
    };
    const { claimId } = await seedClaim(pool, fixture, taskId, fullFields);
    const take = await fetch(`${fixture.baseUrl}/api/ork/claims/${claimId}/take-manual`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fixture.baseUrl, Cookie: cookie },
      body: "{}",
    });
    assert.ok(take.status === 200 || take.status === 201, await take.text());
    const page = await fixture.browser.newPage({
      viewport: { width: 1366, height: 768 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fixture.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-stages"]', { timeout: 15_000 });
    assert.equal(await page.locator('[data-testid="ork-stage-chat-input"]').count(), 0);
    await page.locator("#ork-more-menu-btn").click();
    await page.locator('[data-claim-release-manual]').click();
    await page.waitForSelector('[data-testid="ork-stage-chat-input"]', { timeout: 20_000 });
    const headBefore = await page.locator(".ork-sc-compose-hint").first().innerText();
    assert.ok(headBefore.length > 0);
    const agentStage = await fetch(`${fixture.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({
        b24_task_id: taskId,
        claim_no: String(taskId).slice(-6),
        stage: "P2",
        test_mode: true,
        current_agent_code: "coordinator",
        client: { name: "Браузерный клиент", phone: "+79990001122" },
        manager: { name: "М", b24_id: 501 },
        category: "VH",
        type: "defect",
        fields: fullFields,
      }),
    });
    assert.ok(agentStage.status === 200 || agentStage.status === 201, await agentStage.text());
    const cardRes = await fetch(`${fixture.baseUrl}/api/ork/claims/${claimId}`, {
      headers: { Cookie: cookie, Origin: fixture.baseUrl },
    });
    let currentCode = "";
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const res = await fetch(`${fixture.baseUrl}/api/ork/claims/${claimId}`, {
        headers: { Cookie: cookie, Origin: fixture.baseUrl },
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      const json = JSON.parse(text) as {
        claim: { stage: string };
        stage_scale?: Array<{ code: string; state: string }>;
      };
      assert.equal(json.claim.stage, "P2");
      currentCode = json.stage_scale?.find((s) => s.state === "current")?.code ?? "";
      if (currentCode === "P2") break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(currentCode, "P2");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector('.ork-vstage__item--current [data-testid="ork-stage-P2"]', { timeout: 20_000 });
    await page.waitForSelector(".ork-sc-compose-hint", { timeout: 20_000 });
    const headAfter = await page.locator(".ork-sc-compose-hint").first().innerText();
    assert.ok(headAfter.length > 0);
    assert.match(headAfter, /Отвечает/);
    await page.close();
  });
});