import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ARTIFACTS = "/opt/cursor/artifacts";
const FIXTURE_ATTACH = "test/browser/.attachments-ork-subtask-timeline";
const TASK_ID = 9135001;

async function shotTimeline(page: Page, name: string) {
  const card = page.locator("#ork-timeline-card");
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await card.screenshot({ path: `${ARTIFACTS}/${name}` });
}

describe("ORK subtask B24 timeline (browser)", { concurrency: false }, () => {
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
      email: "ork-subtask-timeline@test.local",
      password: fx.password,
      fullName: "ОРК лента",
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
        claim_no: "3501",
        client: { name: "Клиент ленты" },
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
        ($1::uuid, 'b24_comment', $2, 'Исполнитель с очень длинным именем для переноса', $3::jsonb),
        ($1::uuid, 'b24_subtask_created', $4, 'ИИ-агент ОРК', $5::jsonb),
        ($1::uuid, 'b24_subtask_failed', $6, 'ИИ-агент ОРК', '{}'::jsonb),
        ($1::uuid, 'b24_subtask_completed', $7, 'Битрикс24', '{}'::jsonb),
        ($1::uuid, 'b24_subtask_files', $8, 'Битрикс24', '{}'::jsonb),
        ($1::uuid, 'b24_comment', 'Обычный комментарий основной задачи', 'Менеджер', '{}'::jsonb)`,
      [
        putBody.claim_id,
        "Подзадача «Согласование документов с длинным названием файла-АктВыполненныхРабот-2026»:" +
          " Исполнитель с очень длинным именем для переноса: Ответ по подзадаче",
        JSON.stringify({ subtask_b24_task_id: 9135099 }),
        "Подзадача Б24 №9135099 назначена на Эксперт.",
        JSON.stringify({ b24_task_id: 9135099 }),
        "Не удалось создать подзадачу в Битрикс24: тест.",
        "Подзадача «Согласование документов с длинным названием файла-АктВыполненныхРабот-2026» завершена в Битрикс24.",
        "Подзадача «Согласование документов»: добавлены файлы: Отчёт-диагностика-с-длинным-именем-файла.pdf.",
      ],
    );
    const loginOrk = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-subtask-timeline@test.local", password: fx.password }),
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
    await page.waitForFunction(() => {
      const card = document.getElementById("ork-timeline-card");
      return Boolean(card && card.querySelector(".ork-timeline-item"));
    }, { timeout: 30_000 });
    await page.locator("#ork-timeline-card").scrollIntoViewIfNeeded();
    const text = await page.locator("#ork-timeline-card").innerText();
    assert.ok(text.includes("Подзадача «"));
    assert.ok(text.includes("завершена в Битрикс24"));
    assert.ok(!text.includes("Обычный комментарий основной задачи"));
    return page;
  }

  it("screenshots timeline 375px light and dark", async () => {
    const page = await openPage(375, "light");
    await shotTimeline(page, "subtask-timeline-375-light.png");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await shotTimeline(page, "subtask-timeline-375-dark.png");
    await page.close();
  });

  it("screenshots timeline 1366px light and dark", async () => {
    const page = await openPage(1366, "light");
    await shotTimeline(page, "subtask-timeline-1366-light.png");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await shotTimeline(page, "subtask-timeline-1366-dark.png");
    await page.close();
  });
});