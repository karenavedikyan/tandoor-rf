import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, it } from "node:test";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);

type ShellModule = {
  mountAuthenticatedShell: (active: string, onReady: (user: { role: string } | null) => void) => void;
};

function loadShell(actor: { role: string; status?: string; fullName?: string }) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body class="legacy-body">
      <div class="legacy-app">
        <div id="workspace-sidebar"></div>
        <div class="legacy-frame"><div id="workspace-topbar"></div><main></main></div>
      </div>
    </body></html>`,
    { url: "http://localhost/kb/mine" },
  );
  const { window } = dom;
  (globalThis as { window?: Window }).window = window as unknown as Window;
  (globalThis as { document?: Document }).document = window.document;
  (globalThis as { localStorage?: Storage }).localStorage = window.localStorage;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("1024"),
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;

  window.TandoorRf = {
    apiRequest: async (path: string) => {
      if (path === "/api/auth/me") {
        return { response: { status: 200, ok: true }, data: { user: actor } };
      }
      if (path === "/api/clients/presentation") {
        return { response: { status: 200, ok: true }, data: { presentation: { clientsHref: "/clients" } } };
      }
      return { response: { status: 200, ok: true }, data: {} };
    },
    extractErrorMessage: () => "",
    mapRequestError: () => "",
    REQUEST_TIMEOUT_MS: 10000,
  };

  delete require.cache[require.resolve("../../public/brand/shell-icons.js")];
  delete require.cache[require.resolve("../../public/clients-shell.js")];
  require("../../public/brand/shell-icons.js");
  const shell = require("../../public/clients-shell.js") as ShellModule;
  return { document: window.document, shell };
}

describe("KB sidebar navigation", () => {
  beforeEach(() => {
    if (typeof localStorage !== "undefined") localStorage.clear();
  });

  afterEach(() => {
    if (typeof localStorage !== "undefined") localStorage.clear();
  });

  it("shows «Мои знания» for staff without «База знаний»", async () => {
    const { document, shell } = loadShell({ role: "manager", status: "active", fullName: "Сотрудник" });
    await new Promise<void>((resolve) => {
      shell.mountAuthenticatedShell("kb-mine", () => resolve());
    });
    assert.ok(document.querySelector('a[href="/kb/mine"]'));
    assert.equal(document.querySelector('a[href="/kb"]'), null);
  });

  it("shows both KB links for administrator", async () => {
    const { document, shell } = loadShell({ role: "admin", status: "active", fullName: "Админ" });
    await new Promise<void>((resolve) => {
      shell.mountAuthenticatedShell("kb", () => resolve());
    });
    assert.ok(document.querySelector('a[href="/kb/mine"]'));
    assert.ok(document.querySelector('a[href="/kb"]'));
  });
});