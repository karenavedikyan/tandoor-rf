import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

describe("B24 missing banner and profile field (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie = "";

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-b24-banner",
    });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "b24-banner@test.local",
      password: fx.password,
      fullName: "Сотрудник без Б24",
      role: "manager",
    });
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "b24-banner@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  it("shows compact banner and profile ID field; hides banner after save", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 1160, height: 800 },
      extraHTTPHeaders: { Cookie: cookie },
    });
    await page.goto(`${fx.baseUrl}/clients`, { waitUntil: "networkidle" });
    const banner = page.locator('[data-lk="b24-missing-banner"]');
    await banner.waitFor({ state: "visible", timeout: 15_000 });
    assert.match(await banner.innerText(), /ID в Битрикс24/);
    await page.screenshot({ path: "/opt/cursor/artifacts/users-b24-banner-clients.png", fullPage: false });

    await page.goto(`${fx.baseUrl}/profile`, { waitUntil: "networkidle" });
    await page.waitForSelector("#b24-user-id-field:not([hidden])", { timeout: 15_000 });
    await page.fill("#b24-user-id", "77001");
    await page.click("#save-button");
    await page.waitForSelector('[data-save-state="saved"]', { timeout: 15_000 });
    await page.screenshot({ path: "/opt/cursor/artifacts/users-b24-profile-field.png", fullPage: false });

    await page.goto(`${fx.baseUrl}/work`, { waitUntil: "networkidle" });
    assert.equal(await page.locator('[data-lk="b24-missing-banner"]').count(), 0);
    await page.close();
  });
});