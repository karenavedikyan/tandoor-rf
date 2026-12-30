import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ARTIFACTS = "/opt/cursor/artifacts";
const FIXTURE_ATTACH = "test/browser/.attachments-ork-b24-att-retry";
const TASK_ID = 9136001;

async function shotTimeline(page: Page, name: string) {
  const card = page.locator("#ork-timeline-card");
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await card.screenshot({ path: `${ARTIFACTS}/${name}` });
}

describe("ORK B24 attachment retry timeline (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookieOrk: string;
  let claimUrl: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: FIXTURE_ATTACH,
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: AGENT_KEY,
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
      },
    });
    pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const ork = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-b24-att-retry@test.local",
      password: fx.password,
      fullName: "ОРК лента B24",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, active) VALUES ($1::uuid, 'ork_head', TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role = EXCLUDED.ork_role, active = TRUE`,
      [ork.id],
    );
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${TASK_ID}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${AGENT_KEY}` },
      body: JSON.stringify({
        b24_task_id: TASK_ID,
        claim_no: "3601",
        client: { name: "Клиент" },
        manager: { name: "Менеджер" },
        fields: { product: "Дверь" },
        category: "VH",
        stage: "P4",
        test_mode: true,
      }),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const putBody = (await put.json()) as { claim_id: string };
    claimUrl = `${fx.baseUrl}/ork/claims/${putBody.claim_id}`;
    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload) VALUES
        ($1::uuid, 'b24_attachments_loaded', 'Догружены файлы из Битрикс24: 3', 'Битрикс24', $2::jsonb),
        ($1::uuid, 'b24_attachments_loaded', $3, 'Битрикс24', $4::jsonb),
        ($1::uuid, 'b24_attachments_failed', $5, 'Битрикс24', '{}'::jsonb)`,
      [
        putBody.claim_id,
        JSON.stringify({ comment_id: 1, file_count: 3 }),
        "Подзадача «Фото с объекта»: Догружены файлы из Битрикс24: 2",
        JSON.stringify({ subtask_b24_task_id: 9136099, comment_id: 2, file_count: 2 }),
        "Подзадача «Фото с объекта»: Не удалось прочитать вложения из Битрикс24; файлы остаются в задаче Битрикс24.",
      ],
    );
    const loginOrk = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-b24-att-retry@test.local", password: fx.password }),
    });
    cookieOrk = loginOrk.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  async function openPage(width: number, theme: "light" | "dark") {
    const page = await fx.browser.newPage({ viewport: { width, height: 900 }, extraHTTPHeaders: { Cookie: cookieOrk } });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    const timelineToggle = page.locator('[data-claim-detail-toggle="timeline"]');
    if (await timelineToggle.count()) {
      await timelineToggle.first().click();
    }
    await page.waitForSelector("#ork-timeline-card", { timeout: 30_000 });
    const text = await page.locator("#ork-timeline-card").innerText();
    assert.ok(text.includes("Догружены файлы из Битрикс24"));
    assert.ok(text.includes("Подзадача «Фото с объекта»"));
  }

  it("screenshots timeline 375px light and dark", async () => {
    const pageLight = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: cookieOrk } });
    await pageLight.goto(claimUrl, { waitUntil: "networkidle" });
    await pageLight.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await pageLight.locator('[data-claim-detail-toggle="timeline"]').first().click();
    await pageLight.waitForSelector("#ork-timeline-card");
    await shotTimeline(pageLight, "ork-b24-att-retry-timeline-375-light.png");
    await pageLight.close();

    const pageDark = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: cookieOrk } });
    await pageDark.goto(claimUrl, { waitUntil: "networkidle" });
    await pageDark.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await pageDark.locator('[data-claim-detail-toggle="timeline"]').first().click();
    await pageDark.waitForSelector("#ork-timeline-card");
    await shotTimeline(pageDark, "ork-b24-att-retry-timeline-375-dark.png");
    await pageDark.close();
  });

  it("screenshots timeline 1366px light and dark", async () => {
    const pageLight = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: cookieOrk } });
    await pageLight.goto(claimUrl, { waitUntil: "networkidle" });
    await pageLight.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await pageLight.locator('[data-claim-detail-toggle="timeline"]').first().click();
    await pageLight.waitForSelector("#ork-timeline-card");
    await shotTimeline(pageLight, "ork-b24-att-retry-timeline-1366-light.png");
    await pageLight.close();

    const pageDark = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: cookieOrk } });
    await pageDark.goto(claimUrl, { waitUntil: "networkidle" });
    await pageDark.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await pageDark.locator('[data-claim-detail-toggle="timeline"]').first().click();
    await pageDark.waitForSelector("#ork-timeline-card");
    await shotTimeline(pageDark, "ork-b24-att-retry-timeline-1366-dark.png");
    await pageDark.close();
  });
});