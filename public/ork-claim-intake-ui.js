(function (global) {
  "use strict";

  function intakeSectionTitle(intake) {
    intake = intake || {};
    var sub = intake.section_subtitle || "";
    return sub ? "Данные рекламации · " + sub : "Данные рекламации";
  }

  function intakeBannerText(intake) {
    intake = intake || {};
    if (!intake.missing || !intake.missing.length) {
      return "Все обязательные поля заполнены.";
    }
    return (
      "Этап «Приём» нельзя закрыть, пока есть поля «Не хватает». Поле можно заполнить самому или отметить «Данных нет» с причиной."
    );
  }

  function intakeFieldStateLabel(item) {
    if (item.state === "missing") return "Не хватает";
    if (item.state === "no_data") return "Данных нет";
    return "";
  }

  function renderIntakeSection(data, esc) {
    esc = esc || function (s) { return String(s ?? ""); };
    var intake = data.intake || { items: [], missing: [] };
    var canEdit = Boolean(data.can_edit_intake);
    var waiting = data.claim && data.claim.waiting_client;
    var rows = (intake.items || [])
      .map(function (item) {
        var st = intakeFieldStateLabel(item);
        var meta = "";
        if (item.state === "missing") {
          var parts = [];
          if (item.note) parts.push(item.note);
          if (waiting) parts.push("Запрошено у клиента.");
          else if (!item.note) parts.push("Агент собирает данные.");
          meta = parts.join(" ");
        }
        if (item.state === "filled" && item.filled_by_name) {
          meta = "заполнил: " + item.filled_by_name;
        }
        if (item.state === "no_data" && item.no_data) {
          meta = item.no_data.reason + " · " + item.no_data.by_name;
        }
        var actions = "";
        if (canEdit && item.state === "missing") {
          var btn =
            item.key === "photo"
              ? '<button type="button" class="workspace-button workspace-button--secondary ork-intake-file" data-intake-key="' +
                esc(item.key) +
                '">Приложить файл</button>'
              : '<button type="button" class="workspace-button workspace-button--secondary ork-intake-fill" data-intake-key="' +
                esc(item.key) +
                '">Заполнить</button>';
          actions =
            btn +
            '<button type="button" class="workspace-button workspace-button--secondary ork-intake-nodata" data-intake-key="' +
            esc(item.key) +
            '">Данных нет</button>';
        }
        return (
          '<div class="ork-intake-row" data-intake-row="' +
          esc(item.key) +
          '"><div class="ork-intake-row__main"><span class="ork-intake-state ork-intake-state--' +
          esc(item.state) +
          '" aria-hidden="true"></span><div class="ork-intake-row__text"><div class="ork-intake-row__name">' +
          esc(item.label) +
          (st
            ? ' <span class="ork-intake-tag' +
              (item.state === "missing" ? " ork-intake-tag--missing" : "") +
              '">' +
              esc(st) +
              "</span>"
            : "") +
          '</div><div class="ork-intake-row__value">' +
          esc(item.value_text) +
          "</div>" +
          (meta ? '<div class="ork-muted ork-intake-row__meta">' + esc(meta) + "</div>" : "") +
          '</div></div><div class="ork-intake-row__actions">' +
          actions +
          "</div></div>"
        );
      })
      .join("");
    return (
      '<p class="ork-muted ork-intake-banner">' +
      esc(intakeBannerText(intake)) +
      '</p><div class="ork-intake-list">' +
      rows +
      "</div>"
    );
  }

  global.OrkClaimIntakeUi = {
    intakeSectionTitle: intakeSectionTitle,
    intakeBannerText: intakeBannerText,
    intakeFieldStateLabel: intakeFieldStateLabel,
    renderIntakeSection: renderIntakeSection,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = global.OrkClaimIntakeUi;
  }
})(typeof window !== "undefined" ? window : globalThis);