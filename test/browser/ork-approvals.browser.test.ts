import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";

function claimBody(taskId: number) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/111318/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «Юг Интерьер»", inn: "231234567890", phone: "+7 918 123-45-67", is_top: false, is_key: false },
    manager: { name: "Скляров", b24_id: 501 },
    fields: {
      realization_no: "Р-77", realization_date: "2026-12-01", appeal_date: "2026-12-10",
      product: "Пантеон термо295", qty: 1, defect_reason: "брак", client_requirement: "Замена",
      media: [{ name: "IMG_01.jpg", url: "https://example.com/1.jpg" }],
    },
    category: "HW", type: "defect", stage: "P4",
    sla: { client_reply_due: "2026-12-11T12:00:00+03:00", materials_due: "2026-12-11T12:00:00+03:00", decision_due: "2026-12-10T16:00:00+03:00" },
    amount_estimate: 8200, repeat_of: [], agent_blocks: [], drafts: [{ kind: "client_reply", text: "Здравствуйте! Заменим фурнитуру." }],
    test_mode: true,
  };
}

function approvalBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    claim_b24_task_id: taskId,
    stage: "P4",
    approver_roles: ["ork_head"],
    approver_b24_ids: [111318],
    question: "Отправить клиенту ответ с заменой фурнитуры по гарантии?",
    options: ["ok", "no", "edit"],
    amount: 8200,
    draft_kind: "client_reply",
    draft_text: "Здравствуйте! Заменим фурнитуру по гарантии, новый комплект уйдёт ближайшим рейсом.",
    due_at: "2026-12-10T16:00:00+03:00",
    priority: "normal",
    ...over,
  };
}

async function seedOrkApprovals(baseUrl: string) {
  const headers = { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" };
  const ids = [1066231, 1066232, 1066233, 1066230];
  for (const id of ids) {
    await fetch(`${baseUrl}/api/ork/v1/claims/${id}`, { method: "PUT", headers, body: JSON.stringify(claimBody(id)) });
    await fetch(`${baseUrl}/api/ork/v1/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify(approvalBody(id, {
        question: id === 1066233
          ? "Отправить клиенту ответ с заменой фурнитуры по гарантии?"
          : `Заменить сердцевину замка? ${id}`,
        due_at: id === 1066233 ? "2026-12-10T16:00:00+03:00" : "2026-12-11T18:00:00+03:00",
      })),
    });
  }
}

describe("ORK approvals screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let cookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-approvals",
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
      email: "ork-approvals-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', b24_user_id=111318, active=TRUE`,
      [u.id],
    );
    await pool.end();
    await seedOrkApprovals(fx.baseUrl);
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-approvals-browser@test.local", password: fx.password }),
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
      if (msg.type() === "error") errors.push(msg.text());
      if (msg.type() === "warning") warns.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}/ork/approvals`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 });
    await page.waitForSelector(".ork-approval-card", { timeout: 15_000 });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(400);
    const navText = await page.locator(".legacy-nav-link__text").first().innerText();
    assert.ok(!navText.includes("<span"), `raw HTML in nav: ${navText}`);
    assert.ok(await page.locator(".ork-nav-count").count() >= 1);
    const decisions = await page.locator(".ork-actions--decision [data-decision]").evaluateAll((els) =>
      els.map((e) => e.getAttribute("data-decision")),
    );
    assert.deepEqual(decisions.slice(0, 3), ["ok", "edit", "no"]);
    assert.match(await page.title(), /Согласования/);
    assert.equal(errors.length, 0, errors.join("; "));
    assert.equal(warns.length, 0, warns.join("; "));
    assert.equal(httpFails.length, 0, httpFails.join("; "));
    if (saveAs) await page.screenshot({ path: saveAs, fullPage: true });
    await page.close();
  }

  it("desktop 1160 light and dark — no console/http errors", async () => {
    await visit("light", 1160, 900, "/opt/cursor/artifacts/ork-approvals-1160-light.png");
    await visit("dark", 1160, 900, "/opt/cursor/artifacts/ork-approvals-1160-dark.png");
  });

  it("phone 375 — no console/http errors", async () => {
    await visit("light", 375, 812, "/opt/cursor/artifacts/ork-approvals-phone-light.png");
    await visit("dark", 375, 812, "/opt/cursor/artifacts/ork-approvals-phone-dark.png");
  });
});