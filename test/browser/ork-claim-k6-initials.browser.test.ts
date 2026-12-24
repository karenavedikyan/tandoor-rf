import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import type { Page } from "playwright";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/1/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Синтетика»", inn: "231234567890", phone: "+7 918 000-00-01", is_top: false, is_key: false },
    manager: { name: "Менеджер Синтетический", b24_id: 501901 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена" },
    category: "VH",
    type: "defect",
    stage: "P6",
    test_mode: true,
  };
}

async function assertNameOnOneLine(page: Page) {
  const metrics = await page.evaluate(() => {
    const span = document.querySelector(".ork-turn__headline .ork-turn__headline-text");
    if (!span) return { err: "no headline span" };
    const full = span.textContent || "";
    const match = full.match(/Лушникова[\s\u00a0]+Г\.[\s\u00a0]*Р\./);
    if (!match || match.index == null) return { err: "short name missing: " + full };
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    let node: Text | null = null;
    let offsetInNode = 0;
    let pos = 0;
    const start = match.index;
    const end = match.index + match[0].length;
    while ((node = walker.nextNode() as Text | null)) {
      const len = node.data.length;
      if (start >= pos && start < pos + len) {
        const range = document.createRange();
        range.setStart(node, start - pos);
        const endNode = node;
        let endOff = end - pos;
        if (endOff > len) endOff = len;
        range.setEnd(endNode, endOff);
        const tops = [...range.getClientRects()].map((r) => Math.round(r.top));
        return {
          full,
          lineCount: [...new Set(tops)].length,
          pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      }
      pos += len;
    }
    return { err: "could not map range" };
  });
  assert.ifError(metrics.err ? new Error(String(metrics.err)) : null);
  assert.equal((metrics as { lineCount: number }).lineCount, 1, JSON.stringify(metrics));
  assert.equal((metrics as { pageOverflow: boolean }).pageOverflow, false);
}

describe("ORK claim card K6 person initials", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let claimUrl = "";

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k6-initials",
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
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 4 });
    const admin = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k6-admin@test.local",
      password: fx.password,
      fullName: "Админ К6",
      role: "admin",
    });
    const expert = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k6-expert@test.local",
      password: fx.password,
      fullName: "Лушникова Г. Р.",
      role: "manager",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501911,TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [admin.id],
    );
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active, expert_categories)
       VALUES ($1::uuid,'project_expert',501912,TRUE, ARRAY['VH']::text[])
       ON CONFLICT (user_id) DO UPDATE SET ork_role='project_expert', expert_categories=ARRAY['VH']::text[], active=TRUE`,
      [expert.id],
    );
    const taskId = 1096501;
    const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(claimBody(taskId)),
    });
    assert.ok(put.status === 200 || put.status === 201, await put.text());
    const claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows[0]!
      .id;
    await pool.query(
      `INSERT INTO ork_claim_expert_requests (claim_id, expert_user_id, requested_by_user_id, question_text, requested_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz)`,
      [claimId, expert.id, admin.id, "Синтетический запрос эксперту для проверки переноса ФИО.", "2026-12-12T09:10:00+03:00"],
    );
    claimUrl = `${fx.baseUrl}/ork/claims/${claimId}`;
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-k6-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200, await login.text());
    const setCookie = login.headers.get("set-cookie") || "";
    adminCookie = setCookie.split(";")[0] || "";
    await pool.end();
  });

  after(async () => {
    if (fx) await stopBrowserHttpFixture(fx);
  });

  it("phone 375 — expert name stays on one line, no horizontal scroll", async () => {
    const page = await fx.browser.newPage({
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: { Cookie: adminCookie },
    });
    await page.goto(claimUrl, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-turn"]', { timeout: 20_000 });
    const headlineHtml = await page.locator(".ork-turn__headline .ork-turn__headline-text").innerHTML();
    assert.ok(
      headlineHtml.includes("Лушникова") && (headlineHtml.includes("&nbsp;") || headlineHtml.includes("\u00a0")),
      headlineHtml,
    );
    const inner = await page.locator(".ork-turn__headline span:last-child").innerText();
    assert.match(inner, /Ждём:\s*Лушникова/);
    assert.ok(inner.includes("Р."), inner);
    await assertNameOnOneLine(page);
    await page.close();
  });
});