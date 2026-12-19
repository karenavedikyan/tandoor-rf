import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

let fx: BrowserHttpFixture;
let cookie: string;

describe("admin tasks done tab (browser)", { concurrency: false }, () => {
  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-admin-tasks",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "admin-tasks-browser@test.local",
      password: fx.password,
      fullName: "Админ дел",
      role: "admin",
    });
    const dedupe = `browser-done-${randomUUID()}`;
    await pool.query(
      `INSERT INTO admin_tasks (kind, dedupe_key, source, title, todo, path, status, done_at, result_text, done_channel)
       VALUES ('kb_question', $1, 'kb', 'Проверка вкладки', 'Шаг', '/kb/review', 'done', NOW() - INTERVAL '1 day', 'Принято', 'manual')`,
      [dedupe],
    );
    await pool.end();

    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "admin-tasks-browser@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function visitDoneTab(theme: "light" | "dark", width: number, height: number, saveAs: string) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (/favicon|404/i.test(text)) return;
      errors.push(text);
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      const p = u.replace(fx.baseUrl, "");
      if (r.status() === 403 && p.includes("/api/clients/presentation")) return;
      if (r.status() === 404 && (p.includes("/api/ork/me") || p.includes("/api/lk-analyst-chat/status"))) return;
      httpFails.push(`${r.status()} ${p}`);
    });
    await page.goto(`${fx.baseUrl}/admin/tasks`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForSelector("#at-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.locator('[data-at-tab="done"]').click();
    await page.waitForSelector("#at-done-retention-hint:not(.clients-hidden)", { timeout: 10_000 });
    const hint = await page.locator("#at-done-retention-hint").innerText();
    assert.match(hint, /Решённые дела видны 3 дня/);
    const rules = await page.locator(".admin-tasks-rules__list").innerText();
    assert.match(rules, /7 дней после решения удаляется/);
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(300);
    await page.screenshot({ path: saveAs, fullPage: true });
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.close();
  }

  it("done tab retention copy — 1366 and 375, light and dark", async () => {
    await visitDoneTab("light", 1366, 768, "/opt/cursor/artifacts/admin-tasks-done-1366-light.png");
    await visitDoneTab("dark", 1366, 768, "/opt/cursor/artifacts/admin-tasks-done-1366-dark.png");
    await visitDoneTab("light", 375, 812, "/opt/cursor/artifacts/admin-tasks-done-375-light.png");
    await visitDoneTab("dark", 375, 812, "/opt/cursor/artifacts/admin-tasks-done-375-dark.png");
  });
});