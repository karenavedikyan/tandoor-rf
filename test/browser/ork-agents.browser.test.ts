import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

const TITLE_BY_CODE = Object.fromEntries(
  [
    ["coordinator", "Координатор"],
    ["expert", "Эксперт"],
    ["client_analyst", "Аналитик клиента"],
    ["mechanics_agent", "Агент механики"],
    ["factory_agent", "Агент фабрики"],
    ["deadline_control", "Контроль сроков"],
  ].map(([code, title]) => [code, title]),
);

const AGENT_CATALOG = [
  { code: "coordinator", title: "Координатор", responsibility: "Приём, классификация, решение, исполнение, закрытие", sort_order: 1 },
  { code: "expert", title: "Эксперт", responsibility: "МК, ВХ, фурнитура, НП: аналоги и типовое решение", sort_order: 2 },
  { code: "client_analyst", title: "Аналитик клиента", responsibility: "Повторы, открытые претензии, ценность клиента", sort_order: 3 },
  { code: "mechanics_agent", title: "Агент механики", responsibility: "Где повредили, запросы внутри, чья вина", sort_order: 4 },
  { code: "factory_agent", title: "Агент фабрики", responsibility: "Запрос, ответ и рекламация фабрике", sort_order: 5 },
  { code: "deadline_control", title: "Контроль сроков", responsibility: "Сроки, отгрузка, возврат брака, документы", sort_order: 6 },
];

type ClaimAttach = { taskId: number; claimNo: string; agent: string };

function claimBody(taskId: number, claimNo: string, agent: string) {
  return {
    b24_task_id: taskId,
    claim_no: claimNo,
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Алексей Морозов", b24_id: 501 },
    fields: { realization_no: "Р-77", realization_date: "2026-12-01", appeal_date: "2026-12-10", product: "Пантеон", qty: 1 },
    category: "VH",
    type: "defect",
    stage: "P4",
    test_mode: true,
    current_agent_code: agent,
    agent_blocks: [{
      agent,
      title: TITLE_BY_CODE[agent] ?? agent,
      text: "Демо.",
      updated_at: "2026-12-10T12:00:00+03:00",
    }],
  };
}

async function seedAgentsScreen(baseUrl: string, pool: Pool) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  const cat = await fetch(`${baseUrl}/api/ork/v1/agents`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ items: AGENT_CATALOG.map((a) => ({ ...a, section: "ork", active: true })) }),
  });
  assert.equal(cat.status, 200, `agent catalog ${await cat.text()}`);
  const claims: ClaimAttach[] = [
    { taskId: 1066231, claimNo: "6231", agent: "coordinator" },
    { taskId: 1066232, claimNo: "6232", agent: "coordinator" },
    { taskId: 1066233, claimNo: "6233", agent: "coordinator" },
    { taskId: 1066230, claimNo: "6230", agent: "coordinator" },
    { taskId: 1066219, claimNo: "6219", agent: "mechanics_agent" },
    { taskId: 1066228, claimNo: "6228", agent: "factory_agent" },
    { taskId: 1066225, claimNo: "6225", agent: "deadline_control" },
  ];
  for (const c of claims) {
    const put = await fetch(`${baseUrl}/api/ork/v1/claims/${c.taskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(c.taskId, c.claimNo, c.agent)),
    });
    assert.ok(put.status === 200 || put.status === 201, `claim ${c.claimNo} ${put.status}`);
  }
  const catAgain = await fetch(`${baseUrl}/api/ork/v1/agents`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ items: AGENT_CATALOG.map((a) => ({ ...a, section: "ork", active: true })) }),
  });
  assert.equal(catAgain.status, 200);
  await pool.query(
    `DELETE FROM ork_agent_webhook_outbox WHERE delivery_id = 'browser-agents-delivered'`,
  );
  await pool.query(
    `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, delivered_at)
     VALUES ('browser-agents-delivered', 'claim.updated', '{}'::jsonb, 'delivered', NOW() - INTERVAL '2 hours')`,
  );
}

function allowHttpFail(u: string, status: number): boolean {
  return status === 403 && u.includes("/api/clients/presentation");
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("ORK agents screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-agents",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-agents-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await seedAgentsScreen(fx.baseUrl, pool);
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-agents-browser@test.local", password: fx.password }),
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
    await page.goto(`${fx.baseUrl}/ork/agents`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-agent-card", { timeout: 15_000 });
    await page.waitForSelector("#ork-agent-banner .ork-agent-banner__text", { state: "visible", timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const bodyText = await page.locator("#ork-agents").innerText();
    const appText = await page.locator("#ork-app").innerText();
    assert.ok(!bodyText.includes("<span"), `raw HTML in agents: ${bodyText.slice(0, 200)}`);
    assert.ok(!appText.includes("<span"), `raw HTML in app: ${appText.slice(0, 200)}`);
    assert.match(bodyText, /Координатор/);
    assert.match(bodyText, /Приём, классификация/);
    assert.match(bodyText, /Ведёт сейчас/);
    assert.match(bodyText, /4/);
    assert.match(bodyText, /№6231/);
    assert.match(bodyText, /Эксперт/);
    assert.match(bodyText, /Свободен/);
    assert.match(bodyText, /Работает/);
    assert.match(bodyText, /Этапы/);
    assert.match(bodyText, /Категории/);
    assert.match(bodyText, /новый агент появится здесь сам/);
    const bannerText = await page.locator("#ork-agent-banner").innerText();
    assert.match(bannerText, /Агенты работают/);
    assert.match(bannerText, /последняя доставка/i);
    assert.match(await page.locator("#ork-page-subtitle").innerText(), /Зона ответственности и рекламации/);
    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      return { sw: doc.scrollWidth, cw: doc.clientWidth };
    });
    assert.ok(overflow.sw <= overflow.cw + 1, `horizontal overflow ${overflow.sw} > ${overflow.cw}`);
    assert.match(await page.title(), /Агенты/);
    if (errors.length) console.error("console errors:", errors);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(warns.length, 0, warns.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  it("desktop 1280 light and dark — no console/http errors", async () => {
    await visit("light", 1280, 900, "/opt/cursor/artifacts/ork-agents-1280-light.png");
    await visit("dark", 1280, 900, "/opt/cursor/artifacts/ork-agents-1280-dark.png");
  });

  it("phone 375 — cards, no horizontal scroll", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-agents-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-agents-phone-dark.png");
  });
});