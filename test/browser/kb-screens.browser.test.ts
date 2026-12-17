import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { seedKbDemo } from "./helpers/kb-demo-seed";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

describe("KB LK screens (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie: string;
  let entryId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-kb",
      extraEnv: { ORK_ENABLED: "false", KB_AGENT_API_KEY: "test-kb-browser-key-0123456789ab" },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "kb-browser-admin@test.local",
      password: fx.password,
      fullName: "Админ Браузер",
      role: "admin",
    });
    const staff = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "kb-browser-staff@test.local",
      password: fx.password,
      fullName: "Сотрудник Браузер",
      role: "manager",
    });
  ({ entryId } = await seedKbDemo(pool, admin.id, staff.id));
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "kb-browser-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  it("renders browse with sidebar and entries", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.goto(`${fx.baseUrl}/kb`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#legacy-sidebar", { timeout: 15_000 });
    await page.waitForSelector("#kb-app:not(.clients-hidden) #kb-list li", { timeout: 15_000 });
    const count = await page.locator("#kb-list li").count();
    assert.ok(count >= 2);
    await page.close();
  });

  it("renders entry card with sources and versions", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1280, height: 900 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.goto(`${fx.baseUrl}/kb/${entryId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#kb-entry-app:not(.clients-hidden) .kb-sources-block .kb-source", { timeout: 15_000 });
    await page.waitForSelector("#kb-entry-app ol li", { timeout: 10_000 });
    await page.close();
  });
});