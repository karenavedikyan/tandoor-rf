import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";
import { insertB24ClaimAttachments } from "../../src/ork/claim-attachments";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ARTIFACTS = "/opt/cursor/artifacts";
const FIXTURE_ATTACH = "test/browser/.attachments-ork-b24-link";
const TASK_ID = 9140001;

async function shotAttachments(page: Page, name: string) {
  const card = page.locator("#ork-attachments-card");
  await card.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await card.screenshot({ path: `${ARTIFACTS}/${name}` });
}

describe("ORK claim attachments B24 link (browser)", { concurrency: false }, () => {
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
      email: "ork-b24-link-ui@test.local",
      password: fx.password,
      fullName: "ОРК вложения B24",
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
        claim_no: "1400",
        b24_url: "https://b24.example/tasks/1400/",
        client: { name: "Клиент UI" },
        manager: { name: "Менеджер" },
        fields: { product: "Дверь" },
        category: "VH",
        stage: "P4",
        test_mode: true,
      }),
    });
    assert.ok(put.status === 200 || put.status === 201);
    const putBody = (await put.json()) as { claim_id: string };
    claimUrl = `${fx.baseUrl}/ork/claims/${putBody.claim_id}?pane=docs`;
    await insertB24ClaimAttachments(pool, putBody.claim_id, "b24_comment", [
      { file_id: "7001", name: "hidden.pdf", mime: "application/pdf", size: 200, kind: "document" },
    ]);
    await pool.query(
      `INSERT INTO ork_claim_attachments (claim_id, source, name, mime_type, byte_size, kind, content, uploaded_by_name)
       VALUES ($1::uuid, 'lk', 'visible-lk.txt', 'text/plain', 4, 'doc', $2, 'Оператор')`,
      [putBody.claim_id, Buffer.from("test")],
    );
    const loginOrk = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-b24-link-ui@test.local", password: fx.password }),
    });
    cookieOrk = loginOrk.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await pool.end();
    await stopBrowserHttpFixture(fx);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [375, 1366]) {
      it(`attachments block ${width}px ${theme}`, async () => {
        const page = await fx.browser.newPage({
          viewport: { width, height: 900 },
          extraHTTPHeaders: { Cookie: cookieOrk },
        });
        await page.goto(claimUrl, { waitUntil: "networkidle" });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector("#ork-attachments-card", { timeout: 30_000 });
        const text = await page.locator("#ork-attachments-card").innerText();
        assert.match(text, /Файлы в задаче Битрикс24/);
        assert.match(text, /visible-lk\.txt/);
        assert.doesNotMatch(text, /hidden\.pdf/);
        assert.doesNotMatch(text, /·\s*Битрикс24/u);
        await shotAttachments(page, `ork-b24-link-${width}-${theme}.png`);
        await page.close();
      });
    }
  }
});