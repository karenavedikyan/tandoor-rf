import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import path from "node:path";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/1/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Тест»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Менеджер", b24_id: 501102 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
  };
}

function allowHttpFail(u: string, status: number): boolean {
  return (status === 403 && u.includes("/api/clients/presentation")) || status === 404;
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("ORK agent question claim UI", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie = "";
  let claimUrl = "";
  let answeredClaimUrl = "";
  let listUrl = "";
  let attachSample = "";

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-agent-questions",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        AGENT_WEBHOOK_URL: "http://127.0.0.1:9/hook",
        AGENT_WEBHOOK_TOKEN: "test-webhook-token-01",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const attachDir = path.join(process.cwd(), "test/browser/.attachments-ork-agent-questions");
    mkdirSync(attachDir, { recursive: true });
    attachSample = path.join(attachDir, "sample.txt");
    writeFileSync(attachSample, "образец вложения для скриншота\n", "utf8");

    const pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-aq-ui@test.local",
      password: fx.password,
      fullName: "Адресат вопроса UI",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active)
       VALUES ($1::uuid, 'ork_executor', 501102, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET b24_user_id=501102, active=TRUE`,
      [u.id],
    );
    await pool.query(`UPDATE users SET b24_user_id = 501102 WHERE id = $1::uuid`, [u.id]);
    await pool.query(`UPDATE ork_settings SET executor = 'agents' WHERE id = 1`);
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };

    const openTask = 1096201;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${openTask}`, { method: "PUT", headers, body: JSON.stringify(claimBody(openTask)) });
    await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: openTask,
        stage: "P4",
        kind: "decision",
        question: "Какой вариант выбрать для клиента?",
        options: [
          { key: "o1", label: "Замена" },
          { key: "o2", label: "Отказ" },
        ],
        addressee_b24_id: 501102,
      }),
    });
    const openClaim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [openTask]);
    claimUrl = `${fx.baseUrl}/ork/claims/${openClaim.rows[0]!.id}`;

    const answeredTask = 1096202;
    await fetch(`${fx.baseUrl}/api/ork/v1/claims/${answeredTask}`, { method: "PUT", headers, body: JSON.stringify(claimBody(answeredTask)) });
    const loginForApi = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-aq-ui@test.local", password: fx.password }),
    });
    assert.equal(loginForApi.status, 200, await loginForApi.text());
    const apiCookie = loginForApi.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(apiCookie, "login cookie");

    const ansCreate = await fetch(`${fx.baseUrl}/api/ork/v1/questions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        claim_b24_task_id: answeredTask,
        stage: "P4",
        kind: "decision",
        question: "Согласовать компенсацию?",
        options: [
          { key: "o1", label: "Да" },
          { key: "o2", label: "Нет" },
        ],
        addressee_b24_id: 501102,
      }),
    });
    const ansCreateText = await ansCreate.text();
    assert.equal(ansCreate.status, 201, ansCreateText);
    const ansBody = JSON.parse(ansCreateText) as { question_id: string };
    const answerRes = await fetch(`${fx.baseUrl}/api/ork/agent-questions/${encodeURIComponent(ansBody.question_id)}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: apiCookie },
      body: JSON.stringify({ option_key: "o1", remember: false }),
    });
    const answerText = await answerRes.text();
    assert.equal(answerRes.status, 200, answerText);
    const answeredClaim = await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id = $1`, [answeredTask]);
    answeredClaimUrl = `${fx.baseUrl}/ork/claims/${answeredClaim.rows[0]!.id}`;

    listUrl = `${fx.baseUrl}/ork/claims`;
    cookie = apiCookie;
    await pool.end();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function snap(
    url: string,
    theme: "light" | "dark",
    width: number,
    height: number,
    saveAs: string,
    setup?: (page: import("playwright").Page) => Promise<void>,
    waitSelector = ".ork-aq",
  ): Promise<void> {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: cookie },
    });
    const errors: string[] = [];
    const httpFails: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && !allowConsoleError(msg.text())) errors.push(msg.text());
    });
    page.on("response", (r) => {
      const p = r.url().replace(fx.baseUrl, "");
      if (!r.url().startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(p, r.status())) return;
      httpFails.push(`${r.status()} ${p}`);
    });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 25_000 });
    if (url.includes("/ork/claims/")) {
      await page.waitForSelector(".ork-claim-head, #ork-claim .ork-claim-card", { timeout: 20_000 });
      await page.waitForSelector(waitSelector, { timeout: 20_000 });
    } else {
      await page.waitForSelector("#ork-claims", { timeout: 15_000 });
    }
    if (setup) await setup(page);
    if (waitSelector && !url.includes("/ork/claims/")) {
      await page.waitForSelector(waitSelector, { timeout: 20_000 });
    }
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  const layouts: Array<{ w: number; h: number; tag: string }> = [
    { w: 1366, h: 900, tag: "1366" },
    { w: 375, h: 812, tag: "375" },
  ];
  const themes: Array<"light" | "dark"> = ["light", "dark"];

  it("captures agent question UI states", async () => {
    for (const theme of themes) {
      for (const { w, h, tag } of layouts) {
        await snap(claimUrl, theme, w, h, `${ART}/ork-aq-open-${tag}-${theme}.png`);
        await snap(claimUrl, theme, w, h, `${ART}/ork-aq-option-${tag}-${theme}.png`, async (page) => {
          await page.locator('[data-aq-choice="o1"]').click();
        });
        await snap(claimUrl, theme, w, h, `${ART}/ork-aq-own-file-${tag}-${theme}.png`, async (page) => {
          await page.locator('[data-aq-choice="own"]').click();
          await page.fill("#ork-aq-own-text", "Свой ответ со вложением для проверки интерфейса.");
          await page.locator("#ork-aq-file-input").setInputFiles(attachSample);
          await page.waitForSelector(".ork-aq__files li", { timeout: 5000 });
        });
        await snap(claimUrl, theme, w, h, `${ART}/ork-aq-reassign-${tag}-${theme}.png`, async (page) => {
          await page.locator("[data-aq-reassign-open]").click();
          await page.waitForSelector("#ork-aq-reassign:not(.clients-hidden), #ork-aq-assignee-list", { timeout: 10_000 });
        });
        await snap(answeredClaimUrl, theme, w, h, `${ART}/ork-aq-answered-${tag}-${theme}.png`, undefined, ".ork-now__quote");
        await snap(
          listUrl,
          theme,
          w,
          h,
          `${ART}/ork-aq-list-waiting-${tag}-${theme}.png`,
          async (page) => {
            await page.locator('[data-cl-tab="waiting_me"]').click();
            await page.waitForTimeout(600);
          },
          '[data-cl-tab="waiting_me"].ork-cl-seg__btn--active',
        );
      }
    }
  });
});