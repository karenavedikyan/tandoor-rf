import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Алексей Морозов", b24_id: 501 },
    fields: {
      product: "Пантеон термо295",
      defect_reason: "Царапина на фасаде",
      client_requirement: "Замена",
    },
    category: "VH",
    type: "defect",
    stage: "P2",
    sla: { decision_due: "2026-12-14T18:00:00+03:00" },
    amount_estimate: 12000,
    repeat_of: [],
    agent_blocks: [
      {
        agent: "coordinator",
        title: "Координатор",
        text: "Классификация обращения.",
        updated_at: "2026-12-10T12:00:00+03:00",
      },
    ],
    drafts: [],
    test_mode: true,
    current_agent_code: "coordinator",
    ...over,
  };
}

function allowHttpFail(u: string, status: number): boolean {
  return (status === 403 && u.includes("/api/clients/presentation")) || status === 404;
}

function allowConsoleError(text: string): boolean {
  return /\/api\/clients\/presentation.*403/i.test(text) || /favicon/i.test(text);
}

describe("ORK manual lead screenshots", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;
  let agentClaimUrl = "";
  let manualClaimUrl = "";
  let failureClaimUrl = "";
  let compensationClaimUrl = "";
  let orkUserId = "";

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-manual-lead",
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
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 3 });
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const u = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-manual-ui@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    orkUserId = u.id;
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await pool.query(
      `INSERT INTO ork_agents (code, section, title, active) VALUES ('coordinator', 'ork', 'Координатор', TRUE)
       ON CONFLICT (code) DO UPDATE SET title = EXCLUDED.title`,
    );
    const clientGuid = randomUUID();
    await pool.query(
      `INSERT INTO onec_v3_legal_entities (guid_client, name_client, inn, managers)
       VALUES ($1::uuid, 'ООО «Демо Клиент»', '7700111222', $2::jsonb)
       ON CONFLICT (guid_client) DO UPDATE SET name_client = EXCLUDED.name_client`,
      [clientGuid, JSON.stringify({ nameManager: "Иванов Пётр" })],
    );

    const agentTask = 1067101;
    const manualTask = 1067102;
    const failTask = 1067103;
    const f4Task = 1067104;
    for (const [taskId, over] of [
      [agentTask, {}],
      [manualTask, { stage: "P3" }],
      [failTask, { stage: "P4", current_agent_code: "coordinator" }],
      [f4Task, { stage: "F4", current_agent_code: "coordinator" }],
    ] as const) {
      const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(claimBody(taskId, over)),
      });
      assert.ok(put.status === 200 || put.status === 201, `seed ${taskId} ${put.status}`);
    }

    const taskIds = [agentTask, manualTask, failTask, f4Task];
    const ids = await pool.query<{ b24_task_id: string; id: string }>(
      `SELECT b24_task_id::text, id::text FROM ork_claims WHERE b24_task_id = ANY($1::bigint[])`,
      [taskIds],
    );
    const idMap = new Map(ids.rows.map((r) => [Number(r.b24_task_id), r.id]));
    assert.equal(idMap.size, taskIds.length, "expected seeded claim ids");
    agentClaimUrl = `${fx.baseUrl}/ork/claims/${idMap.get(agentTask)}`;
    manualClaimUrl = `${fx.baseUrl}/ork/claims/${idMap.get(manualTask)}`;
    failureClaimUrl = `${fx.baseUrl}/ork/claims/${idMap.get(failTask)}`;
    compensationClaimUrl = `${fx.baseUrl}/ork/claims/${idMap.get(f4Task)}`;

    await pool.query(
      `UPDATE ork_claims SET manual_by = $2::uuid, manual_at = NOW(), agent_status_label = 'В работе'
       WHERE b24_task_id = $1`,
      [manualTask, orkUserId],
    );

    await pool.query(
      `INSERT INTO ork_agent_webhook_outbox (delivery_id, event_type, payload, status, attempts, next_attempt_at, last_error)
       VALUES ('artifact-link-fail', 'claim.comment', '{"event":"claim.comment"}'::jsonb, 'failed', 4, NOW(), 'HTTP_503')
       ON CONFLICT (delivery_id) DO UPDATE SET status='failed', attempts=4, last_error='HTTP_503'`,
    );

    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-manual-ui@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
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
      const path = r.url().replace(fx.baseUrl, "");
      if (!r.url().startsWith(fx.baseUrl) || r.ok()) return;
      if (allowHttpFail(path, r.status())) return;
      httpFails.push(`${r.status()} ${path}`);
    });
    await page.goto(url, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 25_000 });
    if (url.includes("/ork/claims/")) {
      await page.waitForSelector(".ork-claim-head, #ork-claim .ork-claim-card", { timeout: 20_000 });
    } else {
      await page.waitForSelector("#ork-claims", { timeout: 15_000 });
    }
    if (setup) await setup(page);
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.evaluate(() => {
      const el = document.activeElement;
      if (el && el instanceof HTMLElement) el.blur();
      document.body.focus();
    });
    await page.waitForTimeout(500);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  const viewports: Array<{ theme: "light" | "dark"; w: number; suffix: string }> = [
    { theme: "light", w: 1280, suffix: "1280-light" },
    { theme: "dark", w: 1280, suffix: "1280-dark" },
    { theme: "light", w: 375, suffix: "375-light" },
  ];

  it("captures manual-lead UI artifacts", async () => {
    for (const v of viewports) {
      await snap(`${fx.baseUrl}/ork/claims`, v.theme, v.w, v.w <= 400 ? 900 : 900, `${ART}/ork-manual-new-form-${v.suffix}.png`, async (page) => {
        await page.waitForSelector("[data-cl-new]", { timeout: 15_000 });
        await page.click("[data-cl-new]");
        await page.waitForSelector("#ork-new-claim-card", { timeout: 10_000 });
        await page.fill("#ork-new-desc", "Скол на кромке, клиент просит замену панели");
      });
    }

    for (const v of viewports) {
      await snap(agentClaimUrl, v.theme, v.w, v.w <= 400 ? 1200 : 1000, `${ART}/ork-manual-card-agents-${v.suffix}.png`, async (page) => {
        await page.waitForSelector("[data-claim-take-manual]", { timeout: 15_000 });
      });
    }

    for (const v of viewports) {
      await snap(manualClaimUrl, v.theme, v.w, v.w <= 400 ? 1400 : 1100, `${ART}/ork-manual-card-manual-${v.suffix}.png`, async (page) => {
        await page.waitForSelector("[data-claim-release-manual]", { state: "attached", timeout: 15_000 });
        const commentsTab = page.locator('[data-claim-timeline-mode="comments"]');
        await commentsTab.first().click({ timeout: 10_000 }).catch(async () => {
          await commentsTab.first().click({ force: true });
        });
        await page.waitForSelector("#ork-comment-text", { timeout: 10_000 });
        const ph = await page.getAttribute("#ork-comment-text", "placeholder");
        assert.equal(ph, "Добавить запись");
      });
    }

    for (const v of viewports) {
      await snap(`${fx.baseUrl}/ork/claims`, v.theme, v.w, v.w <= 400 ? 1100 : 1000, `${ART}/ork-manual-failure-list-${v.suffix}.png`, async (page) => {
        await page.waitForSelector(".ork-agent-banner__title", { timeout: 15_000 });
        const t = await page.locator(".ork-agent-banner__title").innerText();
        assert.match(t, /Агенты не отвечают/);
      });
      await snap(failureClaimUrl, v.theme, v.w, v.w <= 400 ? 1200 : 1000, `${ART}/ork-manual-failure-card-${v.suffix}.png`, async (page) => {
        if (v.w > 400) {
          await page.waitForSelector('[data-testid="ork-sum-who"]', { timeout: 15_000 });
          assert.match(await page.locator('[data-testid="ork-sum-who"]').innerText(), /Агент не отвечает/i);
          assert.equal(await page.locator(".ork-manual-failure-banner").count(), 0);
        } else {
          await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 15_000 });
          assert.match(await page.locator('[data-testid="ork-turn"]').innerText(), /Агент не отвечает|остановил/i);
          assert.equal(await page.locator(".ork-manual-failure-banner").count(), 0);
        }
      });
    }

    for (const v of viewports) {
      await snap(compensationClaimUrl, v.theme, v.w, v.w <= 400 ? 1200 : 1000, `${ART}/ork-manual-compensation-${v.suffix}.png`, async (page) => {
        await page.waitForSelector("#ork-more-menu-btn", { timeout: 15_000 });
        await page.click("#ork-more-menu-btn");
        await page.waitForSelector('#ork-more-menu:not(.clients-hidden) [data-claim-action="compensation"]', {
          timeout: 10_000,
        });
        await page.click('[data-claim-action="compensation"]');
        await page.waitForSelector("#ork-action-comp-amount", { timeout: 10_000 });
      });
    }
  });
});