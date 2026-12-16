import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

describe("ORK stages settings screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-stages-settings",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: "test-agent-key-0123456789abcdef-XYZ",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-stages-ui-admin@test.local",
      password: fx.password,
      fullName: "Админ UI этапов",
      role: "admin",
    });
    await pool.end();
    const loginRes = await fx.request.post("/api/auth/login").send({
      email: "ork-stages-ui-admin@test.local",
      password: fx.password,
    });
    adminCookie = loginRes.headers["set-cookie"]?.[0]?.split(";")[0] ?? "";
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function login(page: import("playwright").Page) {
    await page.context().addCookies([{
      name: adminCookie.split("=")[0]!,
      value: adminCookie.split("=")[1]!,
      domain: new URL(fx.baseUrl).hostname,
      path: "/",
    }]);
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [1280, 375] as const) {
      it(`stages tab ${width}px ${theme}`, async () => {
        const page = await fx.browser.newPage({ viewport: { width, height: 900 } });
        await login(page);
        await page.emulateMedia({ colorScheme: theme });
        await page.goto(`${fx.baseUrl}/ork/settings`, { waitUntil: "networkidle" });
        await page.click('button[data-settings-tab="stages"]');
        await page.waitForSelector(".ork-stages-panel", { timeout: 15_000 });
        const shot = `/opt/cursor/artifacts/ork-stages-settings-${width}-${theme}.png`;
        await page.screenshot({ path: shot, fullPage: true });
        const text = await page.locator(".ork-stages-panel").innerText();
        assert.match(text, /Настройка этапов|Процесс|Механика|Как это работает/);
        assert.match(text, /P1|P4/);
        await page.close();
      });
    }
  }
});