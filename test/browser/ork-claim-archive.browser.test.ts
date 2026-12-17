import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

async function seedClaims(baseUrl: string) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  for (const taskId of [1077001, 1077002, 1077003, 1077004]) {
    const body = {
      b24_task_id: taskId,
      claim_no: String(taskId).slice(-4),
      client: { name: `Клиент ${taskId}` },
      manager: { name: "Менеджер", b24_id: 501 },
      fields: { product: "Дверь" },
      category: "VH",
      stage: "P4",
      test_mode: true,
    };
    const put = await fetch(`${baseUrl}/api/ork/v1/claims/${taskId}`, { method: "PUT", headers, body: JSON.stringify(body) });
    assert.ok(put.status === 200 || put.status === 201);
  }
}

describe("ORK claim archive and delete (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let claimIds: string[] = [];
  let claimNos: string[] = [];

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-archive",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-arch-admin@test.local",
      password: fx.password,
      fullName: "Админ ОРК",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_admin', 2, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_admin', b24_user_id=2, active=TRUE`,
      [admin.id],
    );
    await pool.end();
    await seedClaims(fx.baseUrl);
    const pool2 = new Pool({ connectionString: fx.databaseUrl, max: 1 });
    const q = await pool2.query<{ id: string; claim_no: string }>(
      `SELECT id::text, claim_no FROM ork_claims WHERE b24_task_id = ANY($1::bigint[]) ORDER BY b24_task_id`,
      [[1077001, 1077002, 1077003, 1077004]],
    );
    claimIds = q.rows.map((r) => r.id);
    claimNos = q.rows.map((r) => r.claim_no);
    await pool2.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-arch-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function pageWithCookie(theme: "light" | "dark", width: number, height: number) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    return page;
  }

  it("list selection, lifecycle modals and phone 375 panel", async () => {
    await seedClaims(fx.baseUrl);
    const page = await pageWithCookie("light", 375, 812);
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-mcard input[data-cl-row-id]", { timeout: 20_000 });
    await page.locator(".ork-mcard input[data-cl-row-id]").first().check();
    await page.locator(".ork-mcard input[data-cl-row-id]").nth(1).check();
    await page.waitForSelector(".ork-cl-bulk-bar", { timeout: 20_000 });
    await page.screenshot({ path: `${ART}/ork-archive-list-phone-375-light.png`, fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-light.png`, fullPage: true });
    await page.click("[data-cl-bulk-archive]");
    await page.waitForSelector("[data-lc-overlay]", { timeout: 8000 });
    await page.screenshot({ path: `${ART}/ork-archive-modal-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");
    await page.click("[data-cl-bulk-delete]");
    await page.waitForSelector("[data-lc-overlay]", { timeout: 8000 });
    await page.screenshot({ path: `${ART}/ork-delete-modal-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-dark.png`, fullPage: true });
    await page.close();
  });

  it("arch tab, cards, menus and purge/delete modals from card", async () => {
    const archBody = (path: string, body: Record<string, unknown>) =>
      fetch(`${fx.baseUrl}/api/ork${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie, Origin: fx.baseUrl },
        body: JSON.stringify(body),
      });
    await archBody("/claims/archive", { ids: [claimIds[0]], reason: "демо" });
    await archBody("/claims/delete", { ids: [claimIds[1]], reason: "демо" });

    const page = await pageWithCookie("light", 1280, 900);
    await page.goto(`${fx.baseUrl}/ork/claims?tab=arch`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-cl-tab="arch"]', { timeout: 15_000 });
    await page.screenshot({ path: `${ART}/ork-archive-tab-admin-1280-light.png`, fullPage: true });

    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(claimIds[0]!)}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim", { timeout: 15_000 });
    await page.waitForFunction(() => Boolean(window.OrkClaimLifecycleUi));
    await page.screenshot({ path: `${ART}/ork-claim-archived-card-1280-light.png`, fullPage: true });
    await page.locator("#ork-more-menu-btn").click();
    await page.waitForSelector("#ork-more-menu:not(.clients-hidden)", { timeout: 5000 });
    const hasDelete = await page.locator("[data-claim-delete]").count();
    assert.ok(hasDelete > 0, "menu should expose delete on archived card");
    await page.locator("[data-claim-delete]").click();
    await page.locator("[data-lc-overlay]").waitFor({ state: "visible", timeout: 15_000 });
    await page.screenshot({ path: `${ART}/ork-delete-modal-from-card-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");

    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(claimIds[1]!)}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim", { timeout: 15_000 });
    await page.screenshot({ path: `${ART}/ork-claim-deleted-card-1280-light.png`, fullPage: true });
    await page.locator("#ork-more-menu-btn").click();
    await page.waitForSelector("#ork-more-menu:not(.clients-hidden)", { timeout: 5000 });
    await page.screenshot({ path: `${ART}/ork-claim-deleted-menu-1280-light.png`, fullPage: true });
    await page.locator("#ork-more-menu [data-claim-purge]").evaluate((el) => (el as HTMLElement).click());
    await page.waitForSelector("#ork-claim [data-lc-confirm]", { timeout: 12_000 });
    const confirm = page.locator("[data-lc-confirm]");
    await confirm.fill("");
    await confirm.type(claimNos[1]!, { delay: 40 });
    await page.screenshot({ path: `${ART}/ork-purge-modal-from-card-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");

    await page.goto(`${fx.baseUrl}/ork/claims?tab=arch`, { waitUntil: "networkidle" });
    await page.click("[data-cl-arch-del]");
    await page.screenshot({ path: `${ART}/ork-archive-tab-deleted-only-1280-light.png`, fullPage: true });

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${ART}/ork-archive-tab-deleted-only-1280-dark.png`, fullPage: true });
    await page.close();
  });

});