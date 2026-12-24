import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const require = createRequire(import.meta.url);
require("../../public/ork-claim-stage-ui.js");
const ui = require("../../public/ork-claim-stage-chat-ui.js") as {
  groupByScaleStep: (input: Record<string, unknown>) => Record<string, Array<{ id: unknown; kind: string; text: string }>>;
  stageSummaryLine: (step: Record<string, unknown>, items: Array<{ kind: string; text: string; at?: string }>) => string;
  stepCaption: (step: Record<string, unknown>, history: Array<{ stage: string; reached_at: string }>, opts?: { long?: boolean }) => string;
  defaultStepCode: (scale: Array<{ code: string; state: string }>) => string;
  canWriteOnStep: (step: Record<string, unknown>, chat: Record<string, unknown>) => boolean;
  renderStageChatList: (
    items: Array<Record<string, unknown>>,
    opts: Record<string, unknown>,
  ) => string;
  textNeedsClamp: (text: string) => boolean;
};

const t = (iso: string) => iso;

function baseScale(): Array<Record<string, unknown>> {
  return [
    { code: "P1", kind: "main", state: "done", title: "Приём", agent_title: "Координатор" },
    { code: "P2", kind: "main", state: "done", title: "Классификация", agent_title: "Координатор" },
    { code: "P3", kind: "main", state: "done", title: "Проверка", agent_title: "Эксперт" },
    {
      code: "M1–M5",
      kind: "branch",
      state: "done",
      title: "Ветка",
      agent_title: "Логист",
      branch: { variant: "M", sub_codes: ["M1", "M2", "M3", "M4", "M5"], current_sub: "M3" },
    },
    { code: "P4", kind: "main", state: "current", title: "Решение", agent_title: "Координатор" },
    { code: "P5", kind: "main", state: "pending", title: "Исполнение", agent_title: "Координатор" },
    { code: "P6", kind: "main", state: "pending", title: "Контроль", agent_title: "Агент сроков" },
    { code: "P7", kind: "main", state: "pending", title: "Закрытие", agent_title: "Координатор" },
  ];
}

const historyMain = [
  { stage: "P1", reached_at: t("2026-12-01T08:00:00.000Z") },
  { stage: "P2", reached_at: t("2026-12-01T10:00:00.000Z") },
  { stage: "P3", reached_at: t("2026-12-01T12:00:00.000Z") },
  { stage: "M2", reached_at: t("2026-12-01T14:00:00.000Z") },
  { stage: "P3", reached_at: t("2026-12-02T08:00:00.000Z") },
  { stage: "P4", reached_at: t("2026-12-02T10:00:00.000Z") },
];

describe("ork claim stage chat ui", () => {
  it("places P2 message in Классификация step and branch codes in branch step", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({
      scale,
      history: historyMain,
      chat: {
        messages: [
          { id: 1, stage: "P2", author_kind: "agent", author_name: "Коор.", text: "Классифицирую", created_at: t("2026-12-01T10:30:00.000Z") },
          { id: 2, stage: "M3", author_kind: "agent", author_name: "Лог.", text: "Чья вина", created_at: t("2026-12-01T15:00:00.000Z") },
        ],
        feed: [],
      },
    });
    assert.ok(grouped.P2!.some((r) => r.text === "Классифицирую"));
    assert.ok(grouped["M1–M5"]!.some((r) => r.text === "Чья вина"));
  });

  it("places F2 message in factory branch step", () => {
    const scale = baseScale().map((s) =>
      s.code === "M1–M5"
        ? {
            ...s,
            code: "F1–F5",
            branch: { variant: "F", sub_codes: ["F1", "F2", "F3", "F4", "F5"] },
          }
        : s,
    );
    const grouped = ui.groupByScaleStep({
      scale,
      history: [
        { stage: "P1", reached_at: t("2026-12-01T08:00:00.000Z") },
        { stage: "F2", reached_at: t("2026-12-01T12:00:00.000Z") },
      ],
      chat: {
        messages: [{ id: "f", stage: "F2", author_kind: "agent", author_name: "A", text: "Ответ фабрики", created_at: t("2026-12-01T13:00:00.000Z") }],
        feed: [],
      },
    });
    assert.ok(grouped["F1–F5"]!.some((r) => r.text === "Ответ фабрики"));
  });

  it("assigns feed work by time including second P3 visit", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({
      scale,
      history: historyMain,
      chat: {
        messages: [],
        feed: [
          {
            id: "w1",
            type: "work",
            agent_title: "Эксперт",
            text: "Повторная проверка",
            created_at: t("2026-12-02T09:00:00.000Z"),
          },
        ],
      },
    });
    assert.deepEqual(
      grouped.P3!.map((r) => r.text),
      ["Повторная проверка"],
    );
    assert.equal(grouped["M1–M5"]!.length, 0);
  });

  it("before first period, missing stage, and skips system feed", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({
      scale,
      history: [{ stage: "P2", reached_at: t("2026-12-01T10:00:00.000Z") }],
      chat: {
        messages: [
          { id: "e", author_kind: "human", author_name: "Клиент", text: "Рано", created_at: t("2026-12-01T08:00:00.000Z") },
          { id: "n", author_kind: "human", author_name: "Клиент", text: "Без этапа", created_at: t("2026-12-01T10:30:00.000Z") },
        ],
        feed: [
          { id: "s", type: "system", text: "skip", created_at: t("2026-12-01T10:31:00.000Z") },
          { id: "w", type: "work", text: "Работа", created_at: t("2026-12-01T10:32:00.000Z") },
        ],
      },
    });
    assert.ok(grouped.P1!.some((r) => r.text === "Рано"));
    assert.ok(grouped.P2!.some((r) => r.text === "Без этапа"));
    assert.ok(grouped.P2!.some((r) => r.text === "Работа"));
    assert.ok(!JSON.stringify(grouped).includes("skip"));
  });

  it("dedupes feed work when agent message matches within 5 seconds", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({
      scale,
      history: [{ stage: "P4", reached_at: t("2026-12-02T10:00:00.000Z") }],
      chat: {
        messages: [
          {
            id: "m",
            stage: "P4",
            author_kind: "agent",
            author_name: "Коор.",
            text: "Одинаковый текст",
            created_at: t("2026-12-02T11:00:00.000Z"),
          },
        ],
        feed: [
          {
            id: "f",
            type: "work",
            text: "Одинаковый текст",
            created_at: t("2026-12-02T11:00:02.000Z"),
          },
        ],
      },
    });
    assert.equal(grouped.P4!.length, 1);
    assert.equal(grouped.P4![0]!.kind, "agent");
  });

  it("expert view: empty feed and stages, messages by stage field only", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({
      scale,
      history: [],
      chat: {
        messages: [
          { id: 1, stage: "P2", author_kind: "human", author_name: "X", text: "Hi", created_at: t("2026-12-01T10:00:00.000Z") },
        ],
        feed: [],
        stages: [],
      },
    });
    assert.equal(grouped.P2!.length, 1);
    assert.equal(grouped.P1!.length, 0);
  });

  it("tolerates empty chat and scale buckets", () => {
    const scale = baseScale();
    const grouped = ui.groupByScaleStep({ scale, history: [], chat: null as unknown as Record<string, unknown> });
    assert.equal(grouped.P1!.length, 0);
    const empty = ui.groupByScaleStep({ scale: [], history: [], chat: {} });
    assert.deepEqual(empty, {});
  });

  it("stage summary: last agent, truncate, led by, branch skipped", () => {
    const long = `${"слово ".repeat(40)}конец`;
    assert.match(ui.stageSummaryLine({ agent_title: "A" }, [{ kind: "agent", text: long, at: t("2026-12-01T10:00:00.000Z") }]), /…$/);
    assert.ok(ui.stageSummaryLine({ agent_title: "A" }, [{ kind: "agent", text: long, at: t("2026-12-01T10:00:00.000Z") }])!.length <= 141);
    assert.equal(
      ui.stageSummaryLine(
        { agent_title: "Координатор" },
        [
          { kind: "human", text: "h", at: t("2026-12-01T09:00:00.000Z") },
          { kind: "work", text: "последняя работа", at: t("2026-12-01T10:00:00.000Z") },
        ],
      ),
      "последняя работа",
    );
    assert.equal(ui.stageSummaryLine({ agent_title: "Координатор" }, []), "Вёл: Координатор");
    assert.equal(ui.stageSummaryLine({ agent_title: "" }, []), "");
    assert.equal(
      ui.stageSummaryLine(
        { kind: "branch", state: "done", branch: { variant: "none" }, agent_title: "X" },
        [],
      ),
      "не понадобилась",
    );
  });

  it("step captions short and long for all states", () => {
    const hist = historyMain;
    assert.equal(ui.stepCaption({ code: "P4", kind: "main", state: "current" }, hist), "сейчас");
    const branchCurrent = {
      code: "M1–M5",
      kind: "branch",
      state: "current",
      branch: { variant: "M", current_sub: "M3" },
    };
    const capM3 = ui.stepCaption(branchCurrent, hist);
    assert.equal(capM3, "сейчас · шаг 3 из 5");
    assert.doesNotMatch(capM3, /[MF]/);
    const capF2 = ui.stepCaption(
      { code: "F1–F5", kind: "branch", state: "current", branch: { variant: "F", current_sub: "F2" } },
      hist,
    );
    assert.equal(capF2, "сейчас · шаг 2 из 5");
    assert.doesNotMatch(capF2, /[MF]/);
    assert.equal(
      ui.stepCaption(
        { code: "M1–M5", kind: "branch", state: "current", branch: { variant: "M", current_sub: null } },
        hist,
      ),
      "сейчас",
    );
    assert.equal(
      ui.stepCaption(
        { code: "M1–M5", kind: "branch", state: "current", branch: { variant: "M", current_sub: "" } },
        hist,
      ),
      "сейчас",
    );
    assert.equal(ui.stepCaption({ ...branchCurrent, branch: { variant: "M", current_sub: "M3" } }, hist, { long: true }), "сейчас");
    assert.equal(
      ui.stepCaption({ code: "P2", kind: "main", state: "done", reached_at: t("2026-12-01T10:00:00.000Z") }, hist),
      "01.12",
    );
    assert.equal(
      ui.stepCaption({ code: "P2", kind: "main", state: "done", reached_at: t("2026-12-01T10:00:00.000Z") }, hist, {
        long: true,
      }),
      "пройден 01.12",
    );
    assert.equal(ui.stepCaption({ code: "P5", kind: "main", state: "pending" }, hist), "");
    assert.equal(ui.stepCaption({ code: "P5", kind: "main", state: "pending" }, hist, { long: true }), "впереди");
    assert.equal(
      ui.stepCaption({ code: "M1–M5", kind: "branch", state: "pending", branch: { variant: "none" } }, hist),
      "если понадобится",
    );
    assert.equal(
      ui.stepCaption(
        { kind: "branch", state: "done", branch: { variant: "none" } },
        hist,
        { long: true },
      ),
      "не понадобилась",
    );
  });

  it("render list: Вы, escape, clamp, show all, empty texts", () => {
    const esc = (s: string) =>
      String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    const htmlMine = ui.renderStageChatList(
      [{ id: "1", kind: "human", author: "Иван", mine: true, text: "ok", at: t("2026-12-01T10:00:00.000Z") }],
      { esc, formatStamp: () => "10:00", stepState: "current" },
    );
    assert.match(htmlMine, /Вы/);
    assert.doesNotMatch(htmlMine, /Иван/);

    const evil = ui.renderStageChatList(
      [{ id: "x", kind: "agent", author: "A", mine: false, text: "<script>alert(1)</script>", at: t("2026-12-01T10:00:00.000Z") }],
      { esc, formatStamp: () => "", stepState: "done" },
    );
    assert.match(evil, /&lt;script&gt;/);
    assert.doesNotMatch(evil, /<script>alert/);

    const longText = "а".repeat(200);
    const clamped = ui.renderStageChatList(
      [{ id: "L", kind: "agent", author: "B", mine: false, text: longText, at: t("2026-12-01T10:00:00.000Z") }],
      { esc, formatStamp: () => "", stepState: "current", expandedIds: {} },
    );
    assert.match(clamped, /ork-sc-msg__text--clamp/);
    assert.match(clamped, /Показать полностью/);
    assert.match(clamped, /data-sc-expand="L"/);

    const many = Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      kind: "human",
      author: "U",
      mine: false,
      text: `m${i}`,
      at: t(`2026-12-01T1${i}:00:00.000Z`),
    }));
    const limited = ui.renderStageChatList(many, { esc, formatStamp: () => "", limit: 3, stepState: "current" });
    assert.equal((limited.match(/data-testid="ork-stage-chat-msg"/g) || []).length, 3);
    assert.match(limited, /Показать все: 5/);
    assert.match(limited, /data-sc-all/);

    const all = ui.renderStageChatList(many, { esc, formatStamp: () => "", limit: 3, showAll: true, stepState: "current" });
    assert.equal((all.match(/data-testid="ork-stage-chat-msg"/g) || []).length, 5);
    assert.match(all, /Показать последние три/);

    const emptyCur = ui.renderStageChatList([], { esc, stepState: "current" });
    assert.match(emptyCur, /пока никто ничего не написал/);
    const emptyDone = ui.renderStageChatList([], { esc, stepState: "done" });
    assert.match(emptyDone, /ничего не писали/);
  });

  it("defaultStepCode and canWriteOnStep", () => {
    const open = baseScale();
    assert.equal(ui.defaultStepCode(open as Array<{ code: string; state: string }>), "P4");
    const closed = open.map((s) => ({ ...s, state: "done" }));
    assert.equal(ui.defaultStepCode(closed as Array<{ code: string; state: string }>), "P7");
    assert.equal(ui.canWriteOnStep({ state: "current" }, { can_write: true }), true);
    assert.equal(ui.canWriteOnStep({ state: "done" }, { can_write: true }), false);
    assert.equal(ui.canWriteOnStep({ state: "current" }, { can_write: false }), false);
  });
});