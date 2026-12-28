import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const ARTIFACTS = "/opt/cursor/artifacts";
const ORK_KEY = "ork-agent-api-key-32-chars-minimum-xx";
const AGENT_MULTILINE = "строка один\nстрока два\nстрока три";

describe("agent chat screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";

  before(async () => {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-agent-chat",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: ORK_KEY,
        KB_AGENT_API_KEY: "kb-agent-api-key-32-chars-minimum-xx",
      },
    });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ac-browser-admin@test.local",
      password: fx.password,
      fullName: "Админ Чат",
      role: "admin",
    });
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ac-browser-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    await seedCopyFixture();
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function adminJson(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("Content-Type", "application/json");
    headers.set("Origin", fx.baseUrl);
    headers.set("Cookie", adminCookie);
    return fetch(`${fx.baseUrl}${path}`, { ...init, headers });
  }

  async function seedCopyFixture() {
    await adminJson("/api/admin/agent-chat/messages", {
      method: "POST",
      body: JSON.stringify({ agent: "ork", text: "Админское для копирования" }),
    });
    for (let i = 0; i < 18; i += 1) {
      await adminJson("/api/admin/agent-chat/messages", {
        method: "POST",
        body: JSON.stringify({ agent: "ork", text: `Паддинг ${i + 1}: ${"x".repeat(40)}` }),
      });
    }
    const agentPost = await fetch(`${fx.baseUrl}/api/agent-chat/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ORK_KEY}`,
        Origin: fx.baseUrl,
      },
      body: JSON.stringify({ channel: "dm", text: AGENT_MULTILINE }),
    });
    assert.equal(agentPost.status, 201);

    await adminJson("/api/admin/agent-chat/messages", {
      method: "POST",
      body: JSON.stringify({ room: "general", text: "Групповое от админа" }),
    });
    await adminJson("/api/admin/agent-chat/messages", {
      method: "POST",
      body: JSON.stringify({ room: "general", text: "Ок" }),
    });
    await fetch(`${fx.baseUrl}/api/agent-chat/v1/messages?after_id=0`, {
      headers: { Authorization: `Bearer ${ORK_KEY}`, Origin: fx.baseUrl },
    });
    await adminJson("/api/admin/agent-chat/messages", {
      method: "POST",
      body: JSON.stringify({ agent: "ork", text: "Свой текст для копирования" }),
    });
  }

  async function withPage(
    theme: "light" | "dark",
    width: number,
    fn: (page: import("playwright").Page) => Promise<void>,
    opts?: { clipboard?: boolean; clipboardReject?: boolean; execCommandOk?: boolean },
  ) {
    const context = await fx.browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
    });
    if (opts?.clipboardReject) {
      const execOk = Boolean(opts.execCommandOk);
      await context.addInitScript((ok: boolean) => {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error("clipboard denied")) },
        });
        document.execCommand = () => ok;
      }, execOk);
    } else if (opts?.clipboard === false) {
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
        document.execCommand = () => false;
      });
    } else {
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: fx.baseUrl });
    }
    await context.addCookies([
      { name: adminCookie.split("=")[0]!, value: adminCookie.split("=")[1]!, url: fx.baseUrl },
    ]);
    const page = await context.newPage();
    try {
      await fn(page);
    } finally {
      await context.close();
    }
  }

  async function openDmOrk(page: import("playwright").Page) {
    await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForSelector("[data-testid=ac-root]:not(.clients-hidden)", { timeout: 20_000 });
    await page.click('[data-ac-sel="dm:ork"]');
    await page.waitForSelector("#ac-log .ac-msg", { timeout: 15_000 });
    if (page.viewportSize()!.width < 761) {
      await page.waitForSelector(".ac-shell.is-chat");
    }
    await page.waitForTimeout(400);
  }

  async function assertFootTimeWhole(page: import("playwright").Page, msgLocator: import("playwright").Locator) {
    const time = msgLocator.locator(".ac-foot .ac-time");
    const timeText = (await time.innerText()).trim();
    assert.match(timeText, /^\d{1,2}:\d{2}$/);
    const metrics = await time.evaluate((el) => {
      const foot = el.closest(".ac-foot") as HTMLElement | null;
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        width: el.getBoundingClientRect().width,
        footFits: !!foot && foot.scrollWidth <= foot.clientWidth + 1,
      };
    });
    assert.ok(metrics.width > 0);
    assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1);
    assert.equal(metrics.footFits, true);
    const log = page.locator("#ac-log");
    const overflow = await log.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    assert.equal(overflow, false);
  }

  async function openGroupGeneral(page: import("playwright").Page) {
    await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
    await page.waitForSelector("[data-ac-sel^='group:']", { timeout: 20_000 });
    await page.click('[data-ac-sel="group:general"]');
    await page.waitForSelector("#ac-log .ac-msg", { timeout: 15_000 });
  }

  it("renders messenger shell for admin at 1366 and 375", async () => {
    for (const theme of ["light", "dark"] as const) {
      await withPage(theme, 1366, async (page) => {
        await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
        await page.waitForSelector("[data-testid=ac-root]:not(.clients-hidden)", { timeout: 20_000 });
        await page.waitForSelector(".ac-shell", { timeout: 10_000 });
        await page.waitForSelector(".ac-row", { timeout: 10_000 });
        const shot = path.join(ARTIFACTS, `agent-chat-1366-${theme}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        assert.ok(fs.statSync(shot).size > 10_000);
      });
      await withPage(theme, 375, async (page) => {
        await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
        await page.waitForSelector(".ac-shell.is-list", { timeout: 20_000 });
        const shot = path.join(ARTIFACTS, `agent-chat-375-${theme}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        assert.ok(fs.statSync(shot).size > 8_000);
      });
    }
  });

  it("keeps focus in input and modal through background refresh at 375px", async () => {
    await withPage("light", 375, async (page) => {
      await page.goto(`${fx.baseUrl}/admin/agent-chat?acTestHooks=1`, { waitUntil: "load", timeout: 60_000 });
      await page.waitForSelector("[data-ac-sel]", { timeout: 20_000 });
      await page.click('[data-ac-sel^="dm:"]');
      await page.waitForSelector("#ac-in", { timeout: 10_000 });
      await page.click("#ac-in");
      await page.keyboard.type("тест фокуса");
      await page.evaluate(async () => {
        const hooks = (window as unknown as { __agentChatTestHooks?: { refreshBackground: () => Promise<void> } })
          .__agentChatTestHooks;
        if (!hooks) throw new Error("missing __agentChatTestHooks");
        await hooks.refreshBackground();
      });
      const ta = await page.evaluate(() => {
        const el = document.activeElement as HTMLTextAreaElement | null;
        return el && el.id === "ac-in"
          ? { id: el.id, value: el.value, start: el.selectionStart, end: el.selectionEnd }
          : null;
      });
      assert.ok(ta);
      assert.match(ta.value, /тест фокуса/);
      assert.equal(ta.start, ta.end);
      assert.ok(ta.start >= 4);

      await page.click('[data-ac-back="1"]');
      await page.waitForSelector(".ac-shell.is-list");
      await page.click("[data-ac-gnew]");
      await page.waitForSelector("#ac-gname");
      await page.click("#ac-gname");
      await page.keyboard.type("Группа X");
      await page.evaluate(async () => {
        const hooks = (window as Window & { __agentChatTestHooks?: { refreshBackground: () => Promise<void> } })
          .__agentChatTestHooks;
        await hooks!.refreshBackground();
      });
      const gname = await page.evaluate(() => {
        const el = document.activeElement as HTMLInputElement | null;
        return el && el.id === "ac-gname" ? { id: el.id, value: el.value } : null;
      });
      assert.ok(gname);
      assert.match(gname.value, /Группа X/);
    });
  });

  it("opens add-agent modal from list", async () => {
    await withPage("light", 1366, async (page) => {
      await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
      await page.click("[data-ac-add]");
      await page.waitForSelector(".ac-win", { timeout: 5000 });
      await page.fill("#ac-name", "");
      await page.click('.ac-win button[type="submit"]');
      await page.waitForSelector(".ac-err", { timeout: 3000 });
      const err = await page.locator(".ac-err").innerText();
      assert.match(err, /Введите имя/i);
      await page.fill("#ac-name", "Технолог браузер");
      await page.fill("#ac-role", "Проверяет брак по фото");
      await page.fill("#ac-when", "Когда есть фото дефекта");
      await page.click('.ac-win button[type="submit"]');
      await page.waitForSelector("[data-testid=ac-key]", { timeout: 5000 });
      assert.match(await page.locator("#ac-instr").inputValue({ timeout: 5000 }), /Технолог браузер/);
    });
  });

  it("shows copy on each message, not on system rows", async () => {
    for (const width of [1366, 375] as const) {
      await withPage("light", width, async (page) => {
        await openDmOrk(page);
        const counts = await page.evaluate(() => {
          const msgs = document.querySelectorAll("#ac-log .ac-msg").length;
          const copies = document.querySelectorAll("#ac-log .ac-msg [data-ac-msgcopy]").length;
          const sysCopy = document.querySelectorAll("#ac-log .ac-sys [data-ac-msgcopy]").length;
          return { msgs, copies, sysCopy };
        });
        assert.ok(counts.msgs > 2);
        assert.equal(counts.copies, counts.msgs);
        assert.equal(counts.sysCopy, 0);
      });
      await withPage("light", width, async (page) => {
        await openGroupGeneral(page);
        const counts = await page.evaluate(() => ({
          msgs: document.querySelectorAll("#ac-log .ac-msg").length,
          copies: document.querySelectorAll("#ac-log .ac-msg [data-ac-msgcopy]").length,
        }));
        assert.equal(counts.copies, counts.msgs);
      });
    }
  });

  it("copies agent multiline text and toggles copied label", async () => {
    await withPage("light", 1366, async (page) => {
      await openDmOrk(page);
      const copyId = await page
        .locator(".ac-msg:not(.is-me)", { hasText: "строка один" })
        .locator("[data-ac-msgcopy]")
        .getAttribute("data-ac-msgcopy");
      assert.ok(copyId);
      const sel = `[data-ac-msgcopy="${copyId}"]`;
      const scrollBefore = await page.evaluate((id) => {
        const btn = document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLElement | null;
        btn?.scrollIntoView({ block: "center" });
        return document.getElementById("ac-log")!.scrollTop;
      }, copyId);
      await page.evaluate((id) => {
        (document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLButtonElement | null)?.click();
      }, copyId);
      await page.waitForSelector(`${sel}.is-done`, { timeout: 3000 });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(clip, AGENT_MULTILINE);
      assert.match(await page.locator(`${sel}.is-done`).innerText(), /Скопировано/);
      const scrollAfter = await page.evaluate(() => document.getElementById("ac-log")!.scrollTop);
      assert.equal(scrollAfter, scrollBefore);
      await page.waitForTimeout(2100);
      assert.match(await page.locator(sel).innerText(), /Копировать/);
    });
  });

  it("copies own admin message text", async () => {
    await withPage("light", 1366, async (page) => {
      await openDmOrk(page);
      const mine = page.locator('.ac-msg.is-me:has-text("Свой текст для копирования") [data-ac-msgcopy]');
      await mine.click();
      await page.waitForSelector('.ac-msg.is-me:has-text("Свой текст для копирования") .ac-copy.is-done', {
        timeout: 3000,
      });
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      assert.equal(clip, "Свой текст для копирования");
    });
  });

  it("does not scroll log when copying a non-last message", async () => {
    await withPage("light", 1366, async (page) => {
      await openDmOrk(page);
      const scrolled = await page.evaluate(() => {
        const lg = document.getElementById("ac-log")!;
        lg.scrollTop = 200;
        return { top: lg.scrollTop, canScroll: lg.scrollHeight > lg.clientHeight + 40 };
      });
      assert.equal(scrolled.canScroll, true);
      assert.ok(scrolled.top > 10);
      const copyId = await page
        .locator('.ac-msg:has-text("Админское для копирования")')
        .locator("[data-ac-msgcopy]")
        .getAttribute("data-ac-msgcopy");
      assert.ok(copyId);
      const sel = `[data-ac-msgcopy="${copyId}"]`;
      const beforeClick = await page.evaluate((id) => {
        const btn = document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLElement | null;
        btn?.scrollIntoView({ block: "center" });
        return document.getElementById("ac-log")!.scrollTop;
      }, copyId);
      await page.evaluate((id) => {
        (document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLButtonElement | null)?.click();
      }, copyId);
      const afterClick = await page.evaluate(() => document.getElementById("ac-log")!.scrollTop);
      assert.equal(afterClick, beforeClick);
    });
  });

  it("keeps copied label through background refresh with focus and draft", async () => {
    await withPage("light", 375, async (page) => {
      await page.goto(`${fx.baseUrl}/admin/agent-chat?acTestHooks=1`, { waitUntil: "load", timeout: 60_000 });
      await page.click('[data-ac-sel="dm:ork"]');
      await page.waitForSelector("#ac-in");
      await page.click("#ac-in");
      await page.keyboard.type("черновик");
      const copyId = await page
        .locator('.ac-msg:has-text("Админское для копирования")')
        .locator("[data-ac-msgcopy]")
        .getAttribute("data-ac-msgcopy");
      assert.ok(copyId);
      const sel = `[data-ac-msgcopy="${copyId}"]`;
      await page.locator(sel).click();
      await page.waitForSelector(`${sel}.is-done`);
      await page.click("#ac-in");
      await page.evaluate(async () => {
        await (window as Window & { __agentChatTestHooks?: { refreshBackground: () => Promise<void> } }).__agentChatTestHooks!
          .refreshBackground();
      });
      assert.match(await page.locator(`${sel}.is-done`).innerText(), /Скопировано/);
      assert.match(await page.inputValue("#ac-in"), /черновик/);
      const focused = await page.evaluate(() => document.activeElement?.id === "ac-in");
      assert.equal(focused, true);
    });
  });

  it("shows toast when writeText rejects and execCommand fails", async () => {
    await withPage(
      "light",
      1366,
      async (page) => {
        await openDmOrk(page);
        const copyId = await page.locator(".ac-msg [data-ac-msgcopy]").nth(5).getAttribute("data-ac-msgcopy");
        assert.ok(copyId);
        const sel = `[data-ac-msgcopy="${copyId}"]`;
        const scrollBefore = await page.evaluate(() => {
          const lg = document.getElementById("ac-log")!;
          lg.scrollTop = 150;
          return lg.scrollTop;
        });
        assert.ok(scrollBefore > 10);
        await page.evaluate((id) => {
          (document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLButtonElement | null)?.click();
        }, copyId);
        await page.waitForSelector("#ac-toast");
        const toast = await page.locator("#ac-toast").innerText();
        assert.match(toast, /Не удалось скопировать/);
        assert.equal(await page.locator(`${sel}.is-done`).count(), 0);
        const scrollAfter = await page.evaluate(() => document.getElementById("ac-log")!.scrollTop);
        assert.equal(scrollAfter, scrollBefore);
      },
      { clipboard: false },
    );
  });

  it("shows copied when writeText rejects but execCommand succeeds", async () => {
    await withPage(
      "light",
      1366,
      async (page) => {
        await openDmOrk(page);
        await page.evaluate(
          new Function(`
          window.__acWriteTextCalls = 0;
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              writeText: function () {
                window.__acWriteTextCalls = (window.__acWriteTextCalls || 0) + 1;
                return Promise.reject(new Error("clipboard denied"));
              },
            },
          });
          document.execCommand = function (cmd) { return cmd === "copy"; };
        `) as () => void,
        );
        const copyId = await page.locator(".ac-msg [data-ac-msgcopy]").nth(3).getAttribute("data-ac-msgcopy");
        assert.ok(copyId);
        const sel = `[data-ac-msgcopy="${copyId}"]`;
        await page.evaluate((id) => {
          (document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLButtonElement | null)?.click();
        }, copyId);
        await page.waitForSelector(`${sel}.is-done`, { timeout: 3000 });
        const calls = await page.evaluate(() => (window as unknown as { __acWriteTextCalls?: number }).__acWriteTextCalls);
        assert.ok((calls ?? 0) >= 1);
        assert.equal(await page.locator("#ac-toast").count(), 0);
        assert.match(await page.locator(`${sel}.is-done`).innerText(), /Скопировано/);
      },
    );
  });

  it("keeps full time visible on short group admin message at 360 and 375", async () => {
    for (const width of [360, 375] as const) {
      await withPage("light", width, async (page) => {
        await openGroupGeneral(page);
        const short = page.locator('.ac-msg.is-me:has-text("Ок")');
        await assertFootTimeWhole(page, short);
        const copyId = await short.locator("[data-ac-msgcopy]").getAttribute("data-ac-msgcopy");
        assert.ok(copyId);
        const sel = `[data-ac-msgcopy="${copyId}"]`;
        await page.evaluate((id) => {
          (document.querySelector(`[data-ac-msgcopy="${id}"]`) as HTMLButtonElement | null)?.click();
        }, copyId);
        await page.waitForSelector(`${sel}.is-done`, { timeout: 3000 });
        await assertFootTimeWhole(page, short);
        assert.match(await page.locator(sel).innerText(), /Скопировано/);
      });
    }
  });

  it("copy control meets touch target and layout constraints", async () => {
    for (const width of [360, 375, 1366] as const) {
      await withPage("light", width, async (page) => {
        await openDmOrk(page);
        const layout = await page.evaluate(() => {
          const log = document.getElementById("ac-log")!;
          const btn = document.querySelector(".ac-msg.is-me [data-ac-msgcopy]") as HTMLElement | null;
          const foot = btn?.closest(".ac-foot") as HTMLElement | null;
          const rect = btn?.getBoundingClientRect();
          return {
            logOverflow: log.scrollWidth > log.clientWidth + 1,
            bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
            btnH: rect?.height ?? 0,
            footH: foot?.offsetHeight ?? 0,
          };
        });
        assert.ok(layout.btnH >= 44);
        assert.ok(layout.footH <= 24, `foot height ${layout.footH} at ${width}px`);
        assert.equal(layout.logOverflow, false);
        assert.equal(layout.bodyOverflow, false);
      });
      await withPage("light", width, async (page) => {
        await openGroupGeneral(page);
        const layout = await page.evaluate(() => {
          const log = document.getElementById("ac-log")!;
          return log.scrollWidth <= log.clientWidth + 1;
        });
        assert.equal(layout, true);
      });
    }
  });

  it("screenshots copy states for PR at 375 and 1366", async () => {
    for (const theme of ["light", "dark"] as const) {
      for (const width of [375, 1366] as const) {
        await withPage(theme, width, async (page) => {
          await openDmOrk(page);
          const shotCopy = path.join(ARTIFACTS, `agent-chat-copy-dm-${width}-${theme}.png`);
          await page.screenshot({ path: shotCopy });
          assert.ok(fs.statSync(shotCopy).size > 5_000);
          await page.locator(".ac-msg:not(.is-me) [data-ac-msgcopy]").first().click();
          await page.waitForSelector(".ac-copy.is-done");
          const shotDone = path.join(ARTIFACTS, `agent-chat-copied-dm-${width}-${theme}.png`);
          await page.screenshot({ path: shotDone });
          assert.ok(fs.statSync(shotDone).size > 5_000);
        });
        await withPage(theme, width, async (page) => {
          await openGroupGeneral(page);
          const shotCopy = path.join(ARTIFACTS, `agent-chat-copy-group-${width}-${theme}.png`);
          await page.screenshot({ path: shotCopy });
          assert.ok(fs.statSync(shotCopy).size > 3_000);
          await page.locator(".ac-msg [data-ac-msgcopy]").last().click();
          await page.waitForSelector(".ac-copy.is-done");
          const shotDone = path.join(ARTIFACTS, `agent-chat-copied-group-${width}-${theme}.png`);
          await page.screenshot({ path: shotDone });
          assert.ok(fs.statSync(shotDone).size > 3_000);
        });
      }
    }
  });
});