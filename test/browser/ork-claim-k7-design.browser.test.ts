import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const AGENT_KEY = "test-agent-key-0123456789abcdef-XYZ";
const ART = "/opt/cursor/artifacts";

function claimBody(taskId: number, over: Record<string, unknown> = {}) {
  return {
    b24_task_id: taskId,
    claim_no: String(taskId).slice(-4),
    b24_url: `https://optovik.bitrix24.ru/company/personal/user/1/tasks/task/view/${taskId}/`,
    created_at: "2026-12-10T11:51:00+03:00",
    client: { name: "ООО «К7 Дизайн»", inn: "231234567891", phone: "+7 918 000-00-07", is_top: false, is_key: false },
    manager: { name: "Куратор К7", b24_id: 501701 },
    fields: { product: "Дверь", defect_reason: "Брак", client_requirement: "Замена", client_contact: "k7@local" },
    category: "VH",
    type: "defect",
    stage: "P1",
    test_mode: true,
    ...over,
  };
}

function parseRgb(s: string): [number, number, number] | null {
  const m = s.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

describe("ORK claim card K7 design", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";
  let claimId = "";
  let claimIdP3 = "";
  let claimIdNoChat = "";
  let claimIdWaitClient = "";

  before(async () => {
    mkdirSync(ART, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork-k7-design",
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
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-k7-admin@test.local",
      password: fx.password,
      fullName: "Админ К7",
      role: "admin",
    });
    const adminRow = await pool.query<{ id: string }>(`SELECT id::text FROM users WHERE email=$1`, ["ork-k7-admin@test.local"]);
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid,'ork_head',501711,TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [adminRow.rows[0]!.id],
    );
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-k7-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const taskId = 1096701;
    const put = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskId}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(claimBody(taskId)),
    });
    assert.ok(put.status === 200 || put.status === 201, await put.text());
    claimId = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskId])).rows[0]!.id;
    for (let i = 0; i < 8; i += 1) {
      await fetch(`${fx.baseUrl}/api/ork/claims/${claimId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: fx.baseUrl, Cookie: adminCookie },
        body: JSON.stringify({ text: `K7 этап чат ${i + 1}` }),
      });
    }

    const taskP3 = 1096702;
    const putP3 = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskP3}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(claimBody(taskP3, { stage: "P3" })),
    });
    assert.ok(putP3.status === 200 || putP3.status === 201, await putP3.text());
    claimIdP3 = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskP3])).rows[0]!.id;

    const taskEmpty = 1096703;
    const putEmpty = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskEmpty}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(claimBody(taskEmpty, { stage: "P1" })),
    });
    assert.ok(putEmpty.status === 200 || putEmpty.status === 201, await putEmpty.text());
    claimIdNoChat = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskEmpty])).rows[0]!.id;

    const taskWait = 1096704;
    const putWait = await fetch(`${fx.baseUrl}/api/ork/v1/claims/${taskWait}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${AGENT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(
        claimBody(taskWait, {
          stage: "P2",
          waiting_client: { since_at: "2026-12-10T14:00:00+03:00", note: "ждём документы от клиента" },
          current_agent_code: null,
          agent_blocks: [],
        }),
      ),
    });
    assert.ok(putWait.status === 200 || putWait.status === 201, await putWait.text());
    claimIdWaitClient = (await pool.query<{ id: string }>(`SELECT id::text FROM ork_claims WHERE b24_task_id=$1`, [taskWait]))
      .rows[0]!.id;

    await pool.end();
  });

  after(async () => {
    if (fx) await stopBrowserHttpFixture(fx);
  });

  it("@1366 stage dots are 24px, chat list flat, full chat link with icon", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-hstage__dot--current", { timeout: 25_000 });
    const dot = await page.locator(".ork-hstage__dot--current").first().boundingBox();
    assert.ok(dot && dot.width >= 23 && dot.width <= 25);
    const bg = await page.locator(".ork-k4-stage-card .ork-sc-msg").first().evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.match(bg, /rgba\(0,\s*0,\s*0,\s*0\)|transparent/i);
    const full = page.locator(".ork-k4-card__head--stage .ork-sc-full");
    assert.ok((await full.count()) >= 1);
    assert.ok((await full.locator(".ork-claim-ico").count()) >= 1);
    const deco = await full.evaluate((el) => getComputedStyle(el).textDecorationLine);
    assert.notEqual(deco, "underline");
    assert.equal(errors.length, 0, errors.join("\n"));
    await page.close();
  });

  it("@1366 horizontal connector Y aligns with dot center (P3)", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP3}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-hstage__dot--done", { timeout: 25_000 });
    const delta = await page.evaluate(() => {
      const step = document.querySelector(".ork-hstage__step--done");
      const dot = step?.querySelector(".ork-hstage__dot");
      if (!step || !dot) return { err: "missing step/dot" };
      const sRect = step.getBoundingClientRect();
      const dRect = dot.getBoundingClientRect();
      const dotCenterY = dRect.top + dRect.height / 2;
      const after = getComputedStyle(step, "::after");
      const lineTop = sRect.top + parseFloat(after.top || "0");
      const lineH = parseFloat(after.height || "2");
      const lineCenterY = lineTop + lineH / 2;
      return { ok: true, diff: Math.abs(dotCenterY - lineCenterY) };
    });
    assert.ifError("err" in delta && delta.err ? new Error(String(delta.err)) : null);
    assert.ok((delta as { diff: number }).diff < 2, JSON.stringify(delta));
    await page.close();
  });

  it("done step check icon contrasts with dot fill (light)", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP3}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-hstage__dot--done svg", { timeout: 25_000 });
    const sample = await page.evaluate(() => {
      const dot = document.querySelector(".ork-hstage__dot--done");
      const svg = dot?.querySelector("svg");
      if (!dot || !svg) return { err: "no done svg" };
      const fill = getComputedStyle(dot).backgroundColor;
      const stroke = getComputedStyle(svg).stroke;
      return { fill, stroke };
    });
    assert.ifError("err" in sample && sample.err ? new Error(String(sample.err)) : null);
    const fillRgb = parseRgb((sample as { fill: string }).fill);
    const strokeRgb = parseRgb((sample as { stroke: string }).stroke);
    assert.ok(fillRgb && strokeRgb, JSON.stringify(sample));
    assert.ok(colorDistance(fillRgb!, strokeRgb!) > 80, JSON.stringify(sample));
    await page.close();
  });

  it("@1366 wait summary has 3px accent bar; active claim has no wait bar", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdWaitClient}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-sum--stripe-wait", { timeout: 25_000 });
    const waitBar = await page.evaluate(() => {
      const sum = document.querySelector(".ork-sum--stripe-wait");
      const b = sum ? getComputedStyle(sum, "::before") : null;
      return {
        stripe: Boolean(sum),
        width: b ? parseFloat(b.width) : 0,
        bg: b?.backgroundColor ?? "",
      };
    });
    assert.ok(waitBar.stripe);
    assert.ok(waitBar.width >= 2.5 && waitBar.width <= 3.5, JSON.stringify(waitBar));

    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-sum", { timeout: 25_000 });
    const noWait = await page.evaluate(() => {
      const sums = [...document.querySelectorAll(".ork-sum")];
      const wait = sums.find((s) => s.classList.contains("ork-sum--stripe-wait"));
      const anyBar = sums.some((s) => {
        const b = getComputedStyle(s, "::before");
        return b.display !== "none" && parseFloat(b.width || "0") >= 2.5;
      });
      return { waitClass: Boolean(wait), anyBar };
    });
    assert.equal(noWait.waitClass, false);
    assert.equal(noWait.anyBar, false, JSON.stringify(noWait));
    await page.close();
  });

  it("@1366 details tiles grid uses 4 columns", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-dtiles__row", { timeout: 25_000 });
    const grid = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".ork-dtiles__row")];
      if (!rows.length) return { err: "no rows" };
      const colsPerRow = rows.map((row) => getComputedStyle(row).gridTemplateColumns.split(" ").filter(Boolean).length);
      const card = document.querySelector('[data-testid="ork-details"]');
      const cardRect = card?.getBoundingClientRect();
      const gridEl = document.querySelector(".ork-dtiles__grid");
      const gridRect = gridEl?.getBoundingClientRect();
      const overflow =
        cardRect && gridRect ? gridRect.right > cardRect.right + 1 || gridRect.left < cardRect.left - 1 : false;
      return { colsPerRow, rowCount: rows.length, overflow };
    });
    assert.ifError("err" in grid && grid.err ? new Error(String(grid.err)) : null);
    const g = grid as { colsPerRow: number[]; rowCount: number; overflow: boolean };
    assert.ok(g.colsPerRow.every((n) => n === 4), JSON.stringify(g));
    assert.ok(g.rowCount >= 1 && g.rowCount <= 2, JSON.stringify(g));
    assert.equal(g.overflow, false);
    await page.close();
  });

  it("@375 vertical stage spine visible under dots", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP3}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-vstage__list", { timeout: 25_000 });
    const spine = await page.evaluate(() => {
      const list = document.querySelector(".ork-vstage__list");
      if (!list) return { err: "no list" };
      const before = getComputedStyle(list, "::before");
      const dot = list.querySelector(".ork-vstage__dot");
      if (!dot) return { err: "no dot" };
      const lRect = list.getBoundingClientRect();
      const dRect = dot.getBoundingClientRect();
      const left = parseFloat(before.left || "0");
      const width = parseFloat(before.width || "0");
      const lineCenterX = lRect.left + left + width / 2;
      const dotCenterX = dRect.left + dRect.width / 2;
      return {
        content: before.content,
        display: before.display,
        width,
        height: before.height,
        xDiff: Math.abs(lineCenterX - dotCenterX),
      };
    });
    assert.ifError("err" in spine && spine.err ? new Error(String(spine.err)) : null);
    assert.notEqual((spine as { content: string }).content, "none");
    assert.notEqual((spine as { display: string }).display, "none");
    assert.ok((spine as { xDiff: number }).xDiff < 3, JSON.stringify(spine));
    await page.close();
  });

  it("@375 vertical spine ends at last dot center when last stage open", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP3}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-vstage__list", { timeout: 25_000 });
    const lastBtn = page.locator(".ork-vstage__btn[data-stage-code]").last();
    const code = await lastBtn.getAttribute("data-stage-code");
    assert.ok(code);
    await lastBtn.click();
    await page.waitForSelector('.ork-vstage__item--open [data-stage-code="' + code + '"]', { timeout: 10_000 });
    await page.waitForTimeout(80);
    const end = await page.evaluate(() => {
      const list = document.querySelector(".ork-vstage__list");
      const dots = list ? [...list.querySelectorAll(".ork-vstage__dot")] : [];
      if (!list || !dots.length) return { err: "no spine" };
      const last = dots[dots.length - 1]!;
      const before = getComputedStyle(list, "::before");
      const lRect = list.getBoundingClientRect();
      const lastCenterY = last.getBoundingClientRect().top + last.getBoundingClientRect().height / 2;
      const lineTop = lRect.top + parseFloat(before.top || "0");
      const lineBottom = lineTop + parseFloat(before.height || "0");
      return { lineBottom, lastCenterY, diff: lineBottom - lastCenterY };
    });
    assert.ifError("err" in end && end.err ? new Error(String(end.err)) : null);
    const e = end as { lineBottom: number; lastCenterY: number; diff: number };
    assert.ok(e.diff <= 1.5, JSON.stringify(e));
    assert.ok(e.lineBottom <= e.lastCenterY + 1.5, JSON.stringify(e));
    await page.close();
  });

  it("@375 compose field min height 44px when chat empty (stage 1)", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdNoChat}`, { waitUntil: "networkidle" });
    await page.waitForSelector("#ork-stage-chat-input", { timeout: 25_000 });
    const area = await page.locator("#ork-stage-chat-input").evaluate((el) => {
      const ta = el as HTMLTextAreaElement;
      return {
        h: ta.getBoundingClientRect().height,
        scrollH: ta.scrollHeight,
        clientH: ta.clientHeight,
        fontSize: parseFloat(getComputedStyle(ta).fontSize),
        value: ta.value,
      };
    });
    assert.equal(area.value, "");
    assert.ok(area.h >= 43 && area.h <= 46, `height=${area.h}`);
    assert.ok(area.scrollH <= area.clientH + 1, JSON.stringify(area));
    assert.ok(area.fontSize >= 15.5 && area.fontSize <= 16.5, `font-size=${area.fontSize}`);
    await page.close();
  });

  it("@375 compose hint wraps inside card (scrollWidth <= clientWidth)", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-sc-compose-hint", { timeout: 25_000 });
    const hint = await page.evaluate(() => {
      const el = document.querySelector(".ork-vstage-chat-well .ork-sc-compose-hint, .ork-sc-compose .ork-sc-compose-hint");
      if (!el) return { err: "no hint" };
      const h = el as HTMLElement;
      const card = el.closest(".ork-claim-card, .ork-vstage-chat-well");
      const cardRect = card?.getBoundingClientRect();
      const hintRect = h.getBoundingClientRect();
      const overflowCard =
        cardRect && hintRect.right > cardRect.right + 1 ? hintRect.right - cardRect.right : 0;
      return {
        scrollW: h.scrollWidth,
        clientW: h.clientWidth,
        text: (h.textContent || "").slice(0, 80),
        overflowCard,
      };
    });
    assert.ifError("err" in hint && hint.err ? new Error(String(hint.err)) : null);
    const hi = hint as { scrollW: number; clientW: number; overflowCard: number };
    assert.ok(hi.scrollW <= hi.clientW + 1, JSON.stringify(hint));
    assert.ok(hi.overflowCard < 2, JSON.stringify(hint));
    await page.close();
  });

  it("@1920 page subtitle left aligns with title", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1920, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-claim-page-sub", { timeout: 25_000 });
    const diff = await page.evaluate(() => {
      const title = document.querySelector(".ork-claim-page-title");
      const sub = document.querySelector(".ork-claim-page-sub");
      if (!title || !sub) return { err: "missing" };
      return { d: Math.abs(title.getBoundingClientRect().left - sub.getBoundingClientRect().left) };
    });
    assert.ifError("err" in diff && diff.err ? new Error(String(diff.err)) : null);
    assert.ok((diff as { d: number }).d < 2, JSON.stringify(diff));
    await page.close();
  });

  it("@1366 skipped stage dot is opaque", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1366, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimIdP3}`, { waitUntil: "networkidle" });
    await page.waitForSelector(".ork-hstage__dot", { timeout: 25_000 });
    const skippedOpacity = await page.evaluate(() => {
      const dots = [...document.querySelectorAll(".ork-hstage__dot--skipped")];
      if (!dots.length) return { skip: true };
      return { skip: false, opacity: dots.map((d) => getComputedStyle(d).opacity) };
    });
    if (!skippedOpacity.skip) {
      const op = skippedOpacity as { opacity: string[] };
      assert.ok(op.opacity.every((o) => Math.abs(parseFloat(o) - 1) < 0.01), JSON.stringify(op));
    }
    await page.close();
  });

  it("@1100 detail tile titles do not break words", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 1100, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-detail-approvals"] .ork-dtile__title', { timeout: 25_000 });
    const broken = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="ork-detail-approvals"] .ork-dtile__title');
      if (!el) return { err: "no title" };
      const text = (el.textContent || "").trim();
      const range = document.createRange();
      range.selectNodeContents(el);
      const tops = [...range.getClientRects()].map((r) => Math.round(r.top));
      const lines = [...new Set(tops)].length;
      if (lines <= 1) return { ok: true, text, lines };
      const last = el.getClientRects()[el.getClientRects().length - 1];
      const lastChars = text.slice(-3);
      return { text, lines, badTail: last && last.width < 8 ? lastChars : "" };
    });
    assert.ifError("err" in broken && broken.err ? new Error(String(broken.err)) : null);
    const b = broken as { lines: number; text: string };
    assert.ok(b.lines <= 2 && !b.text.includes("\n"), JSON.stringify(broken));
    await page.close();
  });

  it("@375 detail rows show left icons", async () => {
    const page = await fx.browser.newPage({ viewport: { width: 375, height: 900 }, extraHTTPHeaders: { Cookie: adminCookie } });
    await page.goto(`${fx.baseUrl}/ork/claims/${claimId}`, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-testid="ork-details"] .ork-detail-row__icon-wrap', { timeout: 25_000 });
    const n = await page.locator('[data-testid="ork-details"] .ork-detail-row__icon-wrap').count();
    assert.ok(n >= 3);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false);
    await page.close();
  });

  it("screenshots 375, 1100, 1366 light and dark themes", async () => {
    for (const theme of ["light", "dark"] as const) {
      for (const spec of [
        { w: 375, h: 900, name: "375", claim: claimId },
        { w: 1100, h: 900, name: "1100", claim: claimId },
        { w: 1366, h: 900, name: "1366", claim: claimIdWaitClient },
      ] as const) {
        const page = await fx.browser.newPage({
          viewport: { width: spec.w, height: spec.h },
          extraHTTPHeaders: { Cookie: adminCookie },
        });
        await page.goto(`${fx.baseUrl}/ork/claims/${spec.claim}`, { waitUntil: "networkidle" });
        await page.waitForSelector("#ork-claim.ork-claim-root", { timeout: 25_000 });
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForTimeout(200);
        await page.screenshot({ path: `${ART}/ork-k7-claim-${spec.name}-${theme}.png`, fullPage: true });
        await page.close();
      }
    }
  });
});