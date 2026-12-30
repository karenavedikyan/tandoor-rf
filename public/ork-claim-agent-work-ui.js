(function (global) {
  "use strict";

  function pluralAgents(n) {
    var m10 = n % 10;
    var m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return n + " агент";
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return n + " агента";
    return n + " агентов";
  }

  function pluralWorking(n) {
    if (n % 10 === 1 && n % 100 !== 11) return n + " работает";
    return n + " работают";
  }

  function pluralWaiting(n) {
    if (n % 10 === 1 && n % 100 !== 11) return n + " ждёт людей";
    return n + " ждут людей";
  }

  function pluralStalled(n) {
    if (n % 10 === 1 && n % 100 !== 11) return n + " не отвечает";
    return n + " не отвечают";
  }

  function pluralStopped(n) {
    if (n % 10 === 1 && n % 100 !== 11) return n + " остановлен";
    return n + " остановлены";
  }

  function pluralDone(n) {
    return n + " готово";
  }

  var STATUS_META = {
    working: { label: "Работает", chip: "ork-chip--neutral" },
    done: { label: "Готово", chip: "ork-chip--ok" },
    waiting: { label: "Ждёт людей", chip: "ork-chip--warn" },
    stalled: { label: "Не отвечает", chip: "ork-chip--no" },
    stopped: { label: "Остановлен", chip: "ork-chip--muted" },
  };

  function textNeedsClamp(text) {
    var s = String(text || "");
    if (s.length > 170) return true;
    var lines = s.split(/\n/);
    return lines.length > 3;
  }

  function buildSummaryText(summary) {
    if (!summary || !summary.total) return "";
    var parts = [pluralAgents(summary.total)];
    if (summary.done) parts.push(pluralDone(summary.done));
    if (summary.working) parts.push(pluralWorking(summary.working));
    if (summary.waiting) parts.push(pluralWaiting(summary.waiting));
    if (summary.stalled) parts.push(pluralStalled(summary.stalled));
    if (summary.stopped) parts.push(pluralStopped(summary.stopped));
    return parts.join(" · ");
  }

  function needLineHtml(n, esc) {
    var whoPart;
    if (n.mine) {
      whoPart = "вас";
    } else {
      var who = esc(n.who || "");
      whoPart = "<b>" + who + "</b>" + (n.role ? ", " + esc(n.role) : "");
    }
    return "Нужно от: " + whoPart + " · " + esc(n.what || "");
  }

  function textLineLabel(row) {
    if (row.text_label === "question") return "Вопрос";
    if (row.kind === "proposal" || row.text_label === "proposal") return "Предложение";
    return "Вывод";
  }

  /**
   * @param {{summary:object,rows:Array}} agentWork
   * @param {(s:string)=>string} esc
   * @param {(iso:string|null)=>string} fmtTimeShort
   * @param {Record<string,boolean>} expandedByAgent
   */
  function renderAgentWorkSection(agentWork, esc, fmtTimeShort, expandedByAgent) {
    var work = agentWork || {};
    var rows = work.rows || [];
    if (!rows.length) return "";
    var summaryText = buildSummaryText(work.summary || {});
    var inner = rows
      .map(function (row) {
        return renderAgentWorkRow(row, esc, fmtTimeShort, expandedByAgent);
      })
      .join("");
    return (
      '<section class="ork-claim-card ork-agent-work" id="ork-claim-agents">' +
      '<header class="ork-agent-work__head">' +
      '<h2 class="ork-h2 ork-agent-work__title"><span class="ork-agent-work__title-icon ork-now__icon ork-now__icon--bot" aria-hidden="true"></span>Работа агентов</h2>' +
      (summaryText ? '<p class="ork-agent-work__summary">' + esc(summaryText) + "</p>" : "") +
      "</header>" +
      '<div class="ork-agent-work__list">' +
      inner +
      "</div></section>"
    );
  }

  function renderAgentWorkRow(row, esc, fmtTimeShort, expandedByAgent) {
    var meta = STATUS_META[row.status] || STATUS_META.working;
    var waitClass = row.status === "waiting" ? " ork-agent-work-row--waiting" : "";
    var text = row.text ? String(row.text) : "";
    var code = row.agent_code || "";
    var expanded = Boolean(expandedByAgent && expandedByAgent[code]);
    var clamp = text && textNeedsClamp(text) && !expanded;
    var textBody = "";
    if (text) {
      var label = textLineLabel(row);
      textBody =
        '<div class="ork-agent-work-row__text">' +
        '<div class="ork-agent-work-row__text-flow' +
        (clamp ? " ork-agent-work-row__text-flow--clamp" : "") +
        '"><span class="ork-agent-work-row__text-label">' +
        esc(label) +
        ':</span> <span class="ork-agent-work-row__text-body">' +
        (global.OrkTextLinks && global.OrkTextLinks.linkifyDisplayText
          ? global.OrkTextLinks.linkifyDisplayText(text, esc)
          : esc(text)) +
        "</span></div>";
      if (textNeedsClamp(text)) {
        textBody +=
          '<button type="button" class="ork-agent-work-row__text-toggle" data-agent-work-text="' +
          esc(code) +
          '" aria-expanded="' +
          (expanded ? "true" : "false") +
          '">' +
          (expanded ? "Свернуть" : "Показать полностью") +
          "</button>";
      }
      textBody += "</div>";
    }
    var taskLine = row.task
      ? '<p class="ork-agent-work-row__task">Поручено: ' + esc(row.task) + "</p>"
      : "";
    var needsHtml = "";
    if (row.needs && row.needs.length) {
      needsHtml =
        '<ul class="ork-agent-work-row__needs" aria-label="Что нужно от людей">' +
        row.needs
          .map(function (n) {
            return (
              '<li class="ork-agent-work-row__need">' +
              '<span class="ork-agent-work-row__need-icon" aria-hidden="true"></span>' +
              '<span class="ork-agent-work-row__need-text">' +
              needLineHtml(n, esc) +
              "</span></li>"
            );
          })
          .join("") +
        "</ul>";
    }
    var chipCls = "ork-chip " + (meta.chip || "ork-chip--neutral");
    return (
      '<article class="ork-agent-work-row' +
      waitClass +
      '" data-agent-code="' +
      esc(code) +
      '">' +
      '<header class="ork-agent-work-row__head">' +
      '<span class="ork-agent-work-row__icon ork-agent-tile__icon" aria-hidden="true"></span>' +
      '<div class="ork-agent-work-row__title-wrap">' +
      '<span class="ork-agent-work-row__name">' +
      esc(row.title || "Агент") +
      "</span>" +
      '<span class="ork-agent-work-row__status ' +
      chipCls +
      '">' +
      esc(meta.label) +
      "</span></div>" +
      '<time class="ork-agent-work-row__time">' +
      esc(fmtTimeShort(row.at) || "") +
      "</time></header>" +
      taskLine +
      textBody +
      needsHtml +
      "</article>"
    );
  }

  var api = {
    buildSummaryText: buildSummaryText,
    pluralAgents: pluralAgents,
    pluralWorking: pluralWorking,
    pluralWaiting: pluralWaiting,
    textNeedsClamp: textNeedsClamp,
    renderAgentWorkSection: renderAgentWorkSection,
    STATUS_META: STATUS_META,
    textLineLabel: textLineLabel,
  };

  global.OrkClaimAgentWorkUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);