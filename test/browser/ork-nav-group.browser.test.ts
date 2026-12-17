import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

describe("ORK sidebar nav group (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-nav-group",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const head = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-nav-head@test.local",
      password: fx.password,
      fullName: "Руководитель ОРК",
      role: "manager",
    });
    const mgr = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-nav-mgr@test.local",
      password: fx.password,
      fullName: "Менеджер без ОРК",
      role: "manager",
    });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-nav-admin@test.local",
      password: fx.password,
      fullName: "Админ",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active, b24_user_id)
       VALUES ($1::uuid, 'ork_head', TRUE, 991001)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [head.id],
    );
    await pool.end();
    void admin;
    void mgr;
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function login(email: string) {
    const page = await fx.browser.newPage();
    await page.goto(`${fx.baseUrl}/login`);
    await page.fill('input[name="email"], input[type="email"]', email);
    await page.fill('input[name="password"], input[type="password"]', fx.password);
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 });
    return page;
  }

  it("ORK head sees group label; plain manager sees no ORK group", async () => {
    const headPage = await login("ork-nav-head@test.local");
    await headPage.goto(`${fx.baseUrl}/ork/approvals`);
    await headPage.waitForSelector(".legacy-sidebar__nav-group-label", { timeout: 15000 });
    const label = await headPage.locator(".legacy-sidebar__nav-group-label").textContent();
    assert.match(label ?? "", /ОРК/);
    await headPage.close();

    const mgrPage = await login("ork-nav-mgr@test.local");
    await mgrPage.goto(`${fx.baseUrl}/clients`);
    await mgrPage.waitForTimeout(800);
    assert.equal(await mgrPage.locator(".legacy-sidebar__nav-group-label").count(), 0);
    assert.equal(await mgrPage.locator('a[href="/ork/approvals"]').count(), 0);
    await mgrPage.close();
  });
});