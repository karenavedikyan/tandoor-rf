import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

function allowHttpFail(u: string, status: number): boolean {
  return status === 403 && (u.includes("/api/clients/presentation") || u.includes("/api/profile/tanbot"));
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("Profile screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;
  let userId: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-profile-screen",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "true",
        TANBOT_MAX_WEBHOOK_ENABLED: "false",
        TANBOT_MAX_BOT_TOKEN: "test-max-bot-token-32chars-minimum",
        TANBOT_MAX_BOT_USERNAME: "tandoor_test_bot",
        TANBOT_MAX_EXPECTED_USERNAME: "tandoor_test_bot",
        TANBOT_MAX_LINK_TOKEN_PEPPER: "test-max-link-pepper-min-16-chars",
        TANBOT_TELEGRAM_ENABLED: "true",
        TANBOT_TELEGRAM_WEBHOOK_ENABLED: "false",
        TANBOT_TELEGRAM_BOT_TOKEN: "123456789:AAH-synthetic-token-0123456789",
        TANBOT_TELEGRAM_BOT_USERNAME: "tandoor_test_bot",
        TANBOT_TELEGRAM_LINK_TOKEN_PEPPER: "test-telegram-link-pepper-min16",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "profile-screen@test.local",
      password: fx.password,
      fullName: "Ксения Облучкова",
      role: "admin",
    });
    userId = u.id;
    await pool.query(
      `UPDATE users SET phone = '+79000000002', additional_phone = '+79000000001' WHERE id = $1::uuid`,
      [userId],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [userId],
    );
    await pool.query(
      `INSERT INTO tanbot_max_accounts (user_id, max_user_id, max_chat_id, phone_e164, phone_confirmed_at, notifications_enabled)
       VALUES ($1::uuid, 900001, 800001, '+79000000001', NOW(), TRUE)
       ON CONFLICT (user_id) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, notifications_enabled = TRUE`,
      [userId],
    );
    await pool.query(
      `INSERT INTO tanbot_telegram_accounts (user_id, telegram_user_id, telegram_chat_id, phone_e164, phone_confirmed_at, notifications_enabled)
       VALUES ($1::uuid, 900002, 800002, '+79000000001', NOW(), TRUE)
       ON CONFLICT (user_id) DO UPDATE SET phone_e164 = EXCLUDED.phone_e164, notifications_enabled = TRUE`,
      [userId],
    );
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "profile-screen@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function visit(theme: "light" | "dark", width: number, height: number, saveAs?: string) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    const warns: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
      if (msg.type() === "warning") warns.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(u.replace(fx.baseUrl, ""), r.status())) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}/profile`, { waitUntil: "networkidle" });
    await page.waitForSelector("#profile-form:not([hidden])", { timeout: 15_000 });
    await page.waitForSelector("#profile-notifications-shell:not([hidden])", { timeout: 15_000 });
    await page.waitForSelector("#profile-work-settings:not([hidden])", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const notifyText = await page.locator("#profile-notifications-shell").innerText();
    const workText = await page.locator("#profile-work-settings").innerText();
    assert.ok(!notifyText.includes("<span"), `HTML leak: ${notifyText.slice(0, 100)}`);
    assert.match(notifyText, /Уведомления/);
    assert.match(notifyText, /Личный кабинет/);
    assert.match(notifyText, /Всегда/);
    assert.match(notifyText, /MAX/);
    assert.match(notifyText, /Telegram/);
    assert.match(notifyText, /Личный номер/);
    assert.match(notifyText, /Рабочий номер/);
    assert.match(notifyText, /Срочное вне рабочих часов/);
    assert.match(notifyText, /Подключение бота даёт согласие/);
    assert.match(workText, /Работа/);
    assert.match(workText, /Рабочие часы/);
    assert.match(workText, /Заместитель/);
    assert.match(workText, /Я отсутствую/);
    assert.ok(await page.locator("#profile-notifications-shell .profile-switch").count() >= 1);
    const order = await page.evaluate(() => {
      const notify = document.getElementById("profile-notifications-shell");
      const work = document.getElementById("profile-work-settings");
      const form = document.getElementById("profile-form");
      const ext = document.getElementById("tt-external-intake-section");
      if (!notify || !work || !form) return null;
      return {
        notifyBeforeForm: !!(notify.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING),
        workBeforeForm: !!(work.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING),
        formBeforeExt: ext
          ? !!(form.compareDocumentPosition(ext) & Node.DOCUMENT_POSITION_FOLLOWING)
          : true,
      };
    });
    assert.ok(order?.notifyBeforeForm && order.workBeforeForm, JSON.stringify(order));
    assert.ok(order?.formBeforeExt, JSON.stringify(order));
    const notifyOverlaps = await page.evaluate(() => {
      const problems = [];
      document.querySelectorAll("#profile-notifications-shell .profile-notify-row").forEach((row) => {
        const text = row.querySelector(".profile-notify-row__text");
        const ctrl = row.querySelector(".profile-notify-row__ctrl");
        if (!text || !ctrl) return;
        const tr = text.getBoundingClientRect();
        const cr = ctrl.getBoundingClientRect();
        if (tr.right > cr.left && tr.left < cr.right && tr.bottom > cr.top && tr.top < cr.bottom) {
          const label = text.querySelector("strong");
          problems.push(
            (label && label.textContent ? label.textContent : "?") +
              ": text[" +
              tr.left.toFixed(0) +
              "," +
              tr.right.toFixed(0) +
              "] ctrl[" +
              cr.left.toFixed(0) +
              "," +
              cr.right.toFixed(0) +
              "]",
          );
        }
      });
      return problems;
    });
    assert.equal(notifyOverlaps.length, 0, notifyOverlaps.join("; "));
    const notifyClipped = await page.evaluate(() => {
      const problems = [];
      document.querySelectorAll("#profile-notifications-shell .profile-notify-row__text").forEach((el) => {
        if (el.scrollWidth > el.clientWidth + 1) {
          const label = el.querySelector("strong");
          problems.push((label && label.textContent ? label.textContent : "?") + " scrollWidth=" + el.scrollWidth + " clientWidth=" + el.clientWidth);
        }
      });
      return problems;
    });
    assert.equal(notifyClipped.length, 0, notifyClipped.join("; "));
    if (width >= 1100) {
      const subs = await page.locator("#profile-notifications-shell .profile-notify-sub").allTextContents();
      assert.ok(subs.some((t) => /00-01/.test(t)), subs.join(" | "));
      assert.ok(subs.some((t) => /00-02/.test(t)), subs.join(" | "));
    }
    const overflow = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
    }));
    assert.ok(overflow.sw <= overflow.cw + 1, `overflow ${overflow.sw} > ${overflow.cw}`);
    assert.match(await page.title(), /Мой профиль/);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(warns.length, 0, warns.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  it("desktop 1160 light and dark", async () => {
    await visit("light", 1160, 900, "/opt/cursor/artifacts/profile-1160-light.png");
    await visit("dark", 1160, 900, "/opt/cursor/artifacts/profile-1160-dark.png");
  });

  it("phone 375 light and dark", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/profile-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/profile-phone-dark.png");
  });
});