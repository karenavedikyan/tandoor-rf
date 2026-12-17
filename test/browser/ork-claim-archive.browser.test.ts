import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

async function seedClaims(baseUrl: string) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  for (const taskId of [1077001, 1077002, 1077003]) {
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
  return [1077001, 1077002, 1077003];
}

describe("ORK claim archive and delete (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let claimIds: string[] = [];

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
    const q = await pool2.query<{ id: string }>(
      `SELECT id::text FROM ork_claims WHERE b24_task_id = ANY($1::bigint[]) ORDER BY b24_task_id`,
      [[1077001, 1077002, 1077003]],
    );
    claimIds = q.rows.map((r) => r.id);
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

  it("captures list selection and lifecycle modals", async () => {
    const page = await pageWithCookie("light", 1280, 900);
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.locator('input[data-cl-row-id]').first().check();
    await page.locator('input[data-cl-row-id]').nth(1).check();
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-light.png`, fullPage: true });
    await page.click("[data-cl-bulk-archive]");
    await page.waitForSelector("[data-lc-overlay]", { timeout: 5000 });
    await page.screenshot({ path: `${ART}/ork-archive-modal-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");
    await page.click("[data-cl-bulk-delete]");
    await page.waitForSelector("[data-lc-overlay]", { timeout: 5000 });
    await page.screenshot({ path: `${ART}/ork-delete-modal-1280-light.png`, fullPage: true });
    await page.click("[data-lc-cancel]");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${ART}/ork-archive-list-selected-1280-dark.png`, fullPage: true });
    await page.close();
  });

  it("arch tab, archived and deleted cards, purge modal", async () => {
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
    await page.screenshot({ path: `${ART}/ork-claim-archived-card-1280-light.png`, fullPage: true });
    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(claimIds[1]!)}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-claim", { timeout: 15_000 });
    const more = page.locator("#ork-more-menu-btn");
    if (await more.count()) {
      await more.click();
      await page.screenshot({ path: `${ART}/ork-claim-deleted-menu-1280-light.png`, fullPage: true });
    }
    await page.goto(`${fx.baseUrl}/ork/claims?tab=arch`, { waitUntil: "networkidle" });
    if (await page.locator("[data-cl-arch-del]").count()) {
      await page.click("[data-cl-arch-del]");
      await page.screenshot({ path: `${ART}/ork-archive-tab-deleted-only-1280-light.png`, fullPage: true });
    }
    await page.goto(`${fx.baseUrl}/ork/claims/${encodeURIComponent(claimIds[2]!)}`, { waitUntil: "networkidle" });
    if (await page.locator("#ork-more-menu-btn").count()) {
      await page.locator("#ork-more-menu-btn").click();
      if (await page.locator("[data-claim-delete]").count()) {
        await page.click("[data-claim-delete]");
        try {
          await page.waitForSelector("[data-lc-overlay]", { timeout: 4000 });
          await page.screenshot({ path: `${ART}/ork-delete-modal-from-card-1280-light.png`, fullPage: true });
        } catch { /* card menu may omit delete for this seed */ }
      }
    }
    await page.close();
  });

  it("phone 375 — row checkboxes visible", async () => {
    const page = await pageWithCookie("light", 375, 812);
    await page.goto(`${fx.baseUrl}/ork/claims`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-mcard input[data-cl-row-id]", { timeout: 15_000 });
    await page.screenshot({ path: `${ART}/ork-archive-list-phone-375-light.png`, fullPage: true });
    await page.close();
  });
});