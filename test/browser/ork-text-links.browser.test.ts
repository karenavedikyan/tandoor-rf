import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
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
const ME_BUBBLE_URL = "https://example.com/mine-bubble-link";

async function assertLinkColorMatchesBubble(link: import("playwright").Locator) {
  const colors = await link.evaluate((el) => {
    const bubble = el.closest(".oc-text, .ac-text") as HTMLElement | null;
    if (!bubble) return { link: "", bubble: "" };
    return {
      link: getComputedStyle(el).color,
      bubble: getComputedStyle(bubble).color,
    };
  });
  assert.equal(colors.link, colors.bubble, `link color ${colors.link} vs bubble ${colors.bubble}`);
}

async function shot(page: Page, name: string, selector: string) {
  const el = page.locator(selector);
  await el.waitFor({ state: "visible", timeout: 30_000 });
  await el.screenshot({ path: `${ARTIFACTS}/${name}` });
}

async function openClaimTimeline(page: Page) {
  await page.locator('[data-claim-detail-toggle="timeline"]').click();
  await page.waitForFunction(() => {
    const panel = document.getElementById("ork-detail-body-timeline");
    const card = document.getElementById("ork-timeline-card");
    if (!panel || !card) return false;
    if (panel.classList.contains("clients-hidden")) return false;
    return Boolean(card.querySelector("a.ork-text-link"));
  }, { timeout: 30_000 });
}

async function openClaimDocuments(page: Page) {
  await page.locator('[data-claim-detail-toggle="documents"]').click();
  await page.waitForFunction(() => {
    const panel = document.getElementById("ork-detail-body-documents");
    return Boolean(panel && !panel.classList.contains("clients-hidden") && panel.querySelector(".ork-kv"));
  }, { timeout: 30_000 });
}

async function openAgentChatDm(page: Page, baseUrl: string, width: number) {
  await page.goto(`${baseUrl}/admin/agent-chat`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="ac-root"]:not(.clients-hidden)', { timeout: 30_000 });
  await page.locator('[data-ac-sel="dm:ork"]').click();
  if (width < 761) {
    await page.waitForSelector(".ac-shell.is-chat", { timeout: 15_000 });
  }
  await page.waitForSelector(".ac-msg.is-me .ac-text a.ork-text-link", { timeout: 30_000 });
}

async function openChatsLog(page: Page, width: number) {
  if (width < 761) {
    const commonRow = page.locator('[data-testid="oc-common-row"], [data-oc-thread="common"]').first();
    await commonRow.waitFor({ state: "visible", timeout: 30_000 });
    await commonRow.click();
  }
  await page.waitForFunction(() => {
    const log = document.getElementById("oc-log");
    if (!log) return false;
    const link = log.querySelector(".oc-msg.is-me .oc-text a.ork-text-link");
    return Boolean(link && (link as HTMLElement).offsetParent !== null);
  }, { timeout: 30_000 });
}

describe("ORK cabinet text links (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let pool: Pool;
  let cookieOrk: string;
  let claimUrl: string;
  let claimId: string;

  before(async () => {
    mkdirSync(ARTIFACTS, { recursive: true });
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
      body: JSON.stringify({ text: `См. ${ME_BUBBLE_URL}` }),
    });
    assert.equal(chatPost.status, 200, await chatPost.text());
    const agentChatPost = await fetch(`${fx.baseUrl}/api/admin/agent-chat/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookieOrk,
        Origin: fx.baseUrl,
      },
      body: JSON.stringify({ agent: "ork", text: `Админ: ${ME_BUBBLE_URL}` }),
    });
    assert.equal(agentChatPost.status, 201, await agentChatPost.text());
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
        await page.goto(claimUrl, { waitUntil: "domcontentloaded" });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector('[data-testid="ork-details"]', { timeout: 30_000 });

        const docsTile = page.locator('[data-testid="ork-detail-documents"]');
        await docsTile.waitFor({ state: "visible" });
        const docsSub = docsTile.locator(".ork-dtile__sub, .ork-detail-row__sub").first();
        const subText = await docsSub.innerText();
        assert.match(subText, /файлы в задаче Битрикс24/i);

        await openClaimTimeline(page);
        const b24Link = page.locator('#ork-timeline-card a.ork-text-link[href*="9150099"]').first();
        await b24Link.waitFor({ state: "visible" });
        const href = await b24Link.getAttribute("href");
        assert.ok(href && href.includes("/view/9150099/"));
        assert.doesNotMatch(href, /&quot|&gt|&#39/);
        const rel = await b24Link.getAttribute("rel");
        assert.match(rel ?? "", /noopener/);
        await shot(page, `ork-text-links-claim-${width}-${theme}.png`, "#ork-timeline-card");

        await openClaimDocuments(page);
        const appealLink = page.locator('#ork-detail-body-documents a.ork-text-link[href^="https://example.com"]').first();
        await appealLink.waitFor({ state: "visible" });
        await page.close();
      });
    }
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [375, 1366]) {
      it(`chats section link ${width}px ${theme}`, async () => {
        const page = await fx.browser.newPage({
          viewport: { width, height: 900 },
          extraHTTPHeaders: { Cookie: cookieOrk },
        });
        await page.goto(`${fx.baseUrl}/ork/chats?claim=${claimId}`, { waitUntil: "domcontentloaded" });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForSelector("#oc-root:not(.clients-hidden)", { timeout: 30_000 });
        await openChatsLog(page, width);
        const meLink = page.locator('.oc-msg.is-me .oc-text a.ork-text-link[href*="mine-bubble"]').first();
        await meLink.waitFor({ state: "visible" });
        await assertLinkColorMatchesBubble(meLink);
        await shot(page, `ork-text-links-chat-${width}-${theme}.png`, "#oc-log");
        await page.close();
      });
    }
  }

  for (const theme of ["light", "dark"] as const) {
    for (const width of [375, 1366]) {
      it(`agent chat link ${width}px ${theme}`, async () => {
        const page = await fx.browser.newPage({
          viewport: { width, height: 900 },
          extraHTTPHeaders: { Cookie: cookieOrk },
        });
        await page.addInitScript((t) => {
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await openAgentChatDm(page, fx.baseUrl, width);
        const meLink = page.locator('.ac-msg.is-me .ac-text a.ork-text-link[href*="mine-bubble"]').first();
        await meLink.waitFor({ state: "visible" });
        await assertLinkColorMatchesBubble(meLink);
        const clip = await meLink.evaluate((el) => {
          const bubble = el.closest(".ac-text") as HTMLElement | null;
          if (!bubble) return null;
          const r = bubble.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        assert.ok(clip && clip.width > 0 && clip.height > 0);
        await page.screenshot({
          path: `${ARTIFACTS}/ork-text-links-agent-chat-${width}-${theme}.png`,
          clip: clip!,
        });
        await page.close();
      });
    }
  }
});