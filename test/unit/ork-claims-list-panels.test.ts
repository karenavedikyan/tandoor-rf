import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

type OrkClaimsListApi = {
  buildFieldsContext: (me: { user?: { orkRoles?: string[]; expertCategoryLabels?: string[] } } | null) => {
    fields: Record<string, { id: string; group: string; type: string; hidden?: boolean }>;
    isExpert: boolean;
    expertCats: string[] | null;
  };
  fieldKeys: (fields: Record<string, unknown>, opts?: { type?: string }) => string[];
  testUi: (patch: Record<string, unknown>) => void;
  filterPanelHtml: (
    ctx: { esc: (s: string) => string },
    state: Record<string, unknown>,
    fields: Record<string, unknown>,
    fieldsCtx: { expertCats: string[] | null },
    rows: unknown[],
    store: Record<string, unknown>,
  ) => string;
  colsPanelHtml: (
    ctx: { esc: (s: string) => string },
    state: { cols: string[] },
    fields: Record<string, unknown>,
  ) => string;
};

function loadOrkClaimsList(dom: JSDOM) {
  const file = path.join(process.cwd(), "public/ork-claims-list.js");
  const w = dom.window as Window & typeof globalThis;
  (globalThis as { window?: Window }).window = w;
  (globalThis as { document?: Document }).document = w.document;
  w.eval(readFileSync(file, "utf8"));
  return w.OrkClaimsList as OrkClaimsListApi;
}

describe("ork claims list panels", () => {
  it("builds filter and columns HTML for ORK head and project expert", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://127.0.0.1/ork/claims",
  });
  const api = loadOrkClaimsList(dom);
  const ctx = { esc: (s: string) => s };
  const state = { cond: { stage: "P4" }, sort: "due", rev: false, cols: ["claim", "client", "stage", "due", "status"] };
  const store = { views: [] };

  for (const me of [
    { user: { orkRoles: ["ork_head"] } },
    { user: { orkRoles: ["project_expert"], expertCategoryLabels: ["ВХ"] } },
  ]) {
    const fieldsCtx = api.buildFieldsContext(me);
    const { fields } = fieldsCtx;
    assert.ok(!("_expertCats" in fields));
    assert.ok(!("_isExpert" in fields));
    api.testUi({ panel: "filters", fpGroupsOpen: true, colsDraft: null, fpSearch: "", fpFieldPick: null });
    const filters = api.filterPanelHtml(ctx, state, fields, fieldsCtx, [], store);
    assert.match(filters, /Фильтры/);
    assert.match(filters, /Сохранить вид/);
    assert.match(filters, /Добавить условие/);
    assert.doesNotMatch(filters, /data-fp-pick-field="claim"/);

    api.testUi({ panel: "cols", colsDraft: state.cols });
    const cols = api.colsPanelHtml(ctx, state, fields);
    assert.match(cols, /Колонки/);
    assert.match(cols, /Выбрать все/);
    assert.match(cols, /data-overlay="cols"/);
    assert.match(cols, /ork-cp-hint/);
    assert.match(cols, /Рекламация · закреплена/);
    assert.match(cols, /data-cp-ok/);
    assert.doesNotMatch(cols, /data-cp-close/);
    assert.match(cols, /ork-cp-check/);
    if (me.user.orkRoles && me.user.orkRoles[0] === "project_expert") {
      assert.doesNotMatch(cols, /ИНН/);
      assert.doesNotMatch(cols, /Телефон/);
      assert.doesNotMatch(cols, />Ответственный</);
    }

    const listFields = api.fieldKeys(fields, { type: "list" });
    assert.ok(listFields.length > 5);
    listFields.forEach((k) => {
      const f = fields[k];
      assert.ok(f && f.group && f.type);
    });
  }
  });
});