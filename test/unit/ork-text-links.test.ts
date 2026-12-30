import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);

type LinksUi = {
  linkifyDisplayText: (text: string, esc: (v: unknown) => string, opts?: { b24Url?: string | null }) => string;
  buildSubtaskB24Url: (b24Url: string, taskId: string | number) => string | null;
  b24InTaskLabelHtml: (b24Url: string | null, esc: (v: unknown) => string, label?: string) => string;
};

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function firstHref(html: string): string {
  const m = html.match(/href="([^"]*)"/);
  return m?.[1] ?? "";
}

const ui = require("../../public/ork-text-links.js") as LinksUi;

describe("ork-text-links", () => {
  it("escapes HTML before linking", () => {
    const out = ui.linkifyDisplayText('<script> & "x"', esc);
    assert.match(out, /&lt;script&gt;/);
    assert.doesNotMatch(out, /<script/i);
  });

  it("wraps https URL and leaves trailing period outside", () => {
    const out = ui.linkifyDisplayText("См. https://example.com/path.", esc);
    assert.match(out, /href="https:\/\/example\.com\/path"/);
    assert.match(out, /<\/a>\.$/);
  });

  it("escapes quotes inside URL for href and text", () => {
    const raw = 'https://example.com/a"b';
    const out = ui.linkifyDisplayText(raw, esc);
    assert.match(out, /href="https:\/\/example\.com\/a&quot;b"/);
    assert.match(out, />https:\/\/example\.com\/a&quot;b</);
  });

  it("strips quote and bracket HTML entities from href, keeps &amp; in query", () => {
    const quoted = ui.linkifyDisplayText('"https://a.ru/x"', esc);
    assert.equal(firstHref(quoted), "https://a.ru/x");
    assert.doesNotMatch(firstHref(quoted), /&quot/);

    const angled = ui.linkifyDisplayText("<https://a.ru/x>", esc);
    assert.equal(firstHref(angled), "https://a.ru/x");
    assert.doesNotMatch(firstHref(angled), /&gt/);

    const apos = ui.linkifyDisplayText("'https://a.ru'", esc);
    assert.equal(firstHref(apos), "https://a.ru");
    assert.doesNotMatch(firstHref(apos), /&#39/);

    const amp = ui.linkifyDisplayText("https://a.ru/q?x=1&y=2", esc);
    assert.equal(firstHref(amp), "https://a.ru/q?x=1&amp;y=2");
  });

  it("keeps balanced parenthesis inside URL (wikipedia path)", () => {
    const out = ui.linkifyDisplayText("(https://ru.wikipedia.org/wiki/A_(b)).", esc);
    assert.equal(firstHref(out), "https://ru.wikipedia.org/wiki/A_(b)");
    assert.match(out, /<\/a>\)\.$/);
  });

  it("does not link javascript: pseudo URLs", () => {
    const out = ui.linkifyDisplayText("javascript:alert(1)", esc);
    assert.doesNotMatch(out, /<a /);
    assert.match(out, /javascript:alert\(1\)/);
  });

  it("links B24 attachment line and subtask numbers when b24_url set", () => {
    const b24 = "https://portal.example.ru/company/personal/user/1/tasks/task/view/3100/";
    const body = "Исполнитель: ответ\nвложения в задаче Битрикс24";
    const out = ui.linkifyDisplayText(body, esc, { b24Url: b24 });
    assert.match(out, /вложения в задаче Битрикс24<\/a>/);
    assert.match(out, new RegExp('href="' + esc(b24).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"'));

    const sub = "Подзадача Б24 №9135099 назначена и подзадачу Б24 №42";
    const subOut = ui.linkifyDisplayText(sub, esc, { b24Url: b24 });
    assert.match(subOut, /Подзадача Б24 №<a[^>]+href="[^"]*\/view\/9135099\/"[^>]*>9135099<\/a>/);
    assert.match(subOut, /подзадачу Б24 №<a[^>]+href="[^"]*\/view\/42\/"[^>]*>42<\/a>/);
  });

  it("buildSubtaskB24Url supports short /tasks/ paths", () => {
    assert.equal(
      ui.buildSubtaskB24Url("https://b24.example/tasks/1400/", 99),
      "https://b24.example/tasks/99/",
    );
  });

  it("b24InTaskLabelHtml", () => {
    assert.equal(ui.b24InTaskLabelHtml(null, esc), "В задаче Битрикс24");
    const linked = ui.b24InTaskLabelHtml("https://b24.example/tasks/1/", esc);
    assert.match(linked, /^<a class="ork-text-link"/);
    assert.match(linked, />В задаче Битрикс24<\/a>$/);
  });
});