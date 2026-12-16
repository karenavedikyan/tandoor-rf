import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ORK_CLAIM_STAGE_CODES,
  ORK_AGENT_FALLBACK_TITLES,
  defaultAgentCodeForStage,
  expertAgentCodeForCategory,
  formatOrkStageAgentLine,
  isKnownOrkAgentCode,
  orkStageScaleShortTitle,
  orkStageTitle,
  orkAgentTitleLooksLikeStage,
  resolveOrkAgentTitle,
  resolveStageAgentCode,
} from "../../src/ork/stage-catalog";

describe("ork stage catalog", () => {
  it("covers every claim stage code with a title", () => {
    for (const code of ORK_CLAIM_STAGE_CODES) {
      assert.ok(orkStageTitle(code).length > 2, code);
    }
    assert.match(orkStageTitle("M5_KEY"), /Лояльное решение/);
    assert.match(orkStageTitle("M5_REGULAR"), /отказ/i);
  });

  it("maps category to expert agent and respects explicit agent_code", () => {
    assert.equal(expertAgentCodeForCategory("MK"), "expert_mk");
    assert.equal(expertAgentCodeForCategory("VH"), "expert_vh");
    assert.equal(expertAgentCodeForCategory("HW"), "expert_hw");
    assert.equal(expertAgentCodeForCategory("NP"), "expert_hw");
    assert.equal(expertAgentCodeForCategory(null), null);
    assert.equal(
      resolveStageAgentCode({ stage: "P3", category: "VH", agent_code: "coordinator" }),
      "coordinator",
    );
    assert.equal(resolveStageAgentCode({ stage: "P3", category: null }), null);
    assert.equal(defaultAgentCodeForStage("P1", null), "coordinator");
  });

  it("resolves agent display title from fallback when DB title is code", () => {
    assert.equal(resolveOrkAgentTitle("expert_vh", []), ORK_AGENT_FALLBACK_TITLES.expert_vh);
    assert.equal(resolveOrkAgentTitle("expert_vh", [{ code: "expert_vh", title: "expert_vh" }]), ORK_AGENT_FALLBACK_TITLES.expert_vh);
    assert.equal(resolveOrkAgentTitle("expert_vh", [{ code: "expert_vh", title: "Коваленко И." }]), "Коваленко И.");
    assert.ok(isKnownOrkAgentCode("mechanics"));
  });

  it("uses role fallback when DB title looks like a stage label", () => {
    assert.ok(orkAgentTitleLooksLikeStage("① Приём"));
    assert.ok(orkAgentTitleLooksLikeStage("③ Проверка"));
    assert.ok(orkAgentTitleLooksLikeStage("проверка"));
    assert.equal(
      resolveOrkAgentTitle("coordinator", [{ code: "coordinator", title: "① Приём" }]),
      ORK_AGENT_FALLBACK_TITLES.coordinator,
    );
    assert.equal(
      resolveOrkAgentTitle("expert_vh", [{ code: "expert_vh", title: "③ Проверка" }]),
      ORK_AGENT_FALLBACK_TITLES.expert_vh,
    );
    assert.equal(
      resolveOrkAgentTitle("custom_bot", [{ code: "custom_bot", title: "① Приём" }]),
      null,
    );
  });

  it("uses prototype scaleShort labels on card stage scale", () => {
    assert.equal(orkStageScaleShortTitle("P6"), "Контроль сроков");
    assert.equal(orkStageScaleShortTitle("F1"), "Запрос на фабрику");
    assert.equal(orkStageScaleShortTitle("M5"), "Оценка клиента");
    assert.equal(orkStageScaleShortTitle("F5"), "Возмещение получено");
    assert.equal(orkStageScaleShortTitle("P1"), "Приём");
    assert.equal(orkStageTitle("P6"), "⑥ Контроль сроков и исполнения");
  });

  it("formats stage line with agent", () => {
    const line = formatOrkStageAgentLine({
      stage: "F1",
      category: "VH",
      catalog: [],
    });
    assert.match(line.stage_title, /Ф1/);
    assert.equal(line.agent_title, ORK_AGENT_FALLBACK_TITLES.expert_vh);
    assert.equal(line.stage_name, `${line.stage_title} — ${line.agent_title}`);
  });
});