import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";
import { insertB24ClaimAttachments } from "../../src/ork/claim-attachments";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ARTIFACTS = "/opt/cursor/artifacts";
const FIXTURE_ATTACH = "test/browser/.attachments-ork-text-links";
const TASK_ID = 9150001;
const B24_URL = `https://portal.example.ru/company/personal/user/1/tasks/task/view/${TASK_ID}/`;
const LONG_URL = "https://example.com/very/long/path/for/wrapping-check/segment-one/segment-two/end";

async function shot(page: Page, name: string, selector: string) {
  const el = page.locator(selector);
  await el.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await el.screenshot({ path: `${ARTIFACTS}/${name}` });
}

describe("ORK cabinet text links (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookieOrk: string;
  let claimUrl: string;
  let claimId: string;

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
      email: "ork-text-links@test.local",
      password: fx.password,
      fullName: "ОРК ссылки",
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
        claim_no: "1500",
        b24_url: B24_URL,
        client: { name: "Клиент ссылок" },
        manager: { name: "Менеджер" },
        fields: {
          product: "Дверь",
          defect_reason: `Описание и ${LONG_URL}.`,
        },
        category: "VH",
        stage: "P4",
        test_mode: true,
      }),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const putBody = (await put.json()) as { claim_id: string };
    claimId = putBody.claim_id;
    claimUrl = `${fx.baseUrl}/ork/claims/${claimId}`;
    await insertB24ClaimAttachments(pool, claimId, "b24_comment", [
      { file_id: "8001", name: "only-b24.pdf", mime: "application/pdf", size: 100, kind: "document" },
    ]);
    await pool.query(
      `INSERT INTO ork_claim_events (claim_id, kind, text, actor_label, payload) VALUES
       ($1::uuid, 'b24_subtask_created', $2, 'ИИ-агент ОРК', $3::jsonb),
       ($1::uuid, 'comment', $4, 'Координатор', $5::jsonb)`,
      [
        claimId,
        "Подзадача Б24 №9150099 назначена.",
        JSON.stringify({ b24_task_id: 9150099 }),
        `Комментарий: ${LONG_URL}`,
        JSON.stringify({ raw_text: `Комментарий: ${LONG_URL}`, category: "note" }),
      ],
    );
    const loginOrk = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-text-links@test.local", password: fx.password }),
    });
    cookieOrk = loginOrk.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const chatPost = await fetch(`${fx.baseUrl}/api/ork/claims/${encodeURIComponent(claimId)}/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieOrk,
        Origin: fx.baseUrl,
      },
      body: JSON.stringify({ text: `См. ${LONG_URL}` }),
    });
    assert.equal(chatPost.status, 200, await chatPost.text());
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [375, 1366]) {
      it(`claim card links ${width}px ${theme}`, async () => {
        const page = await fx.browser.newPage({
          viewport: { width, height: 900 },
          extraHTTPHeaders: { Cookie: cookieOrk },
        });
        await page.goto(claimUrl, { waitUntil: "networkidle" });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector("#ork-timeline-card", { timeout: 30_000 });
        const timelineToggle = page.locator('[data-claim-detail-toggle="timeline"]');
        if (await timelineToggle.count()) await timelineToggle.first().click();
        const docsToggle = page.locator('[data-claim-detail-toggle="documents"]');
        if (await docsToggle.count()) await docsToggle.first().click();
        const b24Link = page.locator('#ork-timeline-card a.ork-text-link[href*="9150099"]');
        await b24Link.first().waitFor({ timeout: 15_000 });
        const href = await b24Link.first().getAttribute("href");
        assert.ok(href && href.includes("/view/9150099/"));
        const rel = await b24Link.first().getAttribute("rel");
        assert.match(rel ?? "", /noopener/);
        const appealLink = page.locator('.ork-kv a.ork-text-link[href^="https://example.com"]');
        assert.ok((await appealLink.count()) >= 1);
        const docsSub = page.locator('[data-testid="ork-detail-documents"] .ork-detail-row__sub, [data-testid="ork-detail-documents"] .ork-dtile__sub');
        if (await docsSub.count()) {
          const subText = await docsSub.first().innerText();
          assert.match(subText, /файлы в задаче Битрикс24/i);
        }
        await shot(page, `ork-text-links-claim-${width}-${theme}.png`, "#ork-timeline-card");
        await page.close();
      });
    }
  }

  it("chats section link 375px light", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 375, height: 900 },
      extraHTTPHeaders: { Cookie: cookieOrk },
    });
    await page.goto(`${fx.baseUrl}/ork/chats?claim=${claimId}`, { waitUntil: "networkidle" });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.waitForSelector('[data-testid="oc-msg"]', { timeout: 30_000 });
    const chatLink = page.locator('.oc-text a.ork-text-link[href^="https://example.com"]');
    await chatLink.first().waitFor();
    await shot(page, "ork-text-links-chat-375-light.png", "#oc-log");
    await page.close();
  });
});