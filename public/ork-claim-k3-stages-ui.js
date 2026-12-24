(function (global) {
  "use strict";

  function stepTitleShort(step, nowUi) {
    if (!step) return "";
    if (step.kind === "branch") {
      if (step.branch && step.branch.variant === "F") return "Фабрика";
      if (step.branch && step.branch.variant === "M") return "Механика";
      return "Ветка M / F";
    }
    if (nowUi && nowUi.STAGE_MAIN_SHORT && nowUi.STAGE_MAIN_SHORT[step.code]) {
      return nowUi.STAGE_MAIN_SHORT[step.code];
    }
    return step.title || step.code || "";
  }

  function turnSublineForCurrent(pres, summary, step, nowUi, esc) {
    if (!pres || !summary) return "";
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var toneCls =
      summary.tone === "mine"
        ? "ork-vstage__turn--mine"
        : summary.tone === "wait"
          ? "ork-vstage__turn--wait"
          : summary.tone === "agent"
            ? "ork-vstage__turn--agent"
            : summary.tone === "bad"
              ? "ork-vstage__turn--bad"
              : "";
    var text = pres.headline || summary.who || "";
    if (step && step.kind === "branch" && step.branch && step.branch.variant && step.branch.variant !== "none") {
      var sub = step.branch.current_sub || "";
      var n = sub.length > 1 ? parseInt(sub.slice(1), 10) : 0;
      if (Number.isFinite(n) && n > 0) text += " · шаг " + n + " из 5";
    }
    return '<span class="ork-vstage__turn ' + toneCls + '">' + esc(text) + "</span>";
  }

  function dotState(step) {
    if (!step) return "empty";
    if (step.kind === "branch" && step.branch && step.branch.variant === "none" && step.state === "done") {
      return "skipped";
    }
    if (step.state === "done") return "done";
    if (step.state === "current") return "current";
    return "pending";
  }

  function dotInnerSvg(state) {
    var icons = global.OrkClaimIconsUi;
    if (!icons || !icons.svg) return "";
    if (state === "done") return icons.svg("check", 14);
    if (state === "skipped") return icons.svg("minus", 14);
    return "";
  }

  function currentStepAccentTone(ctx, step) {
    if (!step || step.state !== "current" || ctx.claimClosed) return "";
    var tone = ctx.summary && ctx.summary.tone;
    if (tone === "mine") return "mine";
    if (tone === "wait") return "wait";
    return "";
  }

  /**
   * @param {object} ctx
   * @param {function} esc
   */
  function renderVerticalStages(ctx, esc) {
    ctx = ctx || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var scale = ctx.scale || [];
    var scUi = global.OrkClaimStageChatUi;
    var stageUi = global.OrkClaimStageUi;
    var nowUi = global.OrkClaimNowUi;
    var approvals = ctx.approvals || [];
    if (!scale.length) return "";

    var openCode = ctx.openStepCode || "";
    var items = scale
      .map(function (step) {
        var code = step.code;
        var state = dotState(step);
        var open = openCode === code;
        var title = stepTitleShort(step, nowUi);
        var accentTone = currentStepAccentTone(ctx, step);
        var caption = "";
        if (state === "current" && !ctx.claimClosed) caption = "сейчас";
        else if (state === "done" && scUi) caption = scUi.stepCaption(step, ctx.history || [], { long: true });
        var sub = "";
        if (state === "done" && scUi) {
          var bucket = (ctx.chatBuckets && ctx.chatBuckets[code]) || [];
          sub = scUi.stageSummaryLine(step, bucket);
        } else if (state === "current") {
          sub = turnSublineForCurrent(ctx.pres, ctx.summary, step, nowUi, esc);
        } else if (
          step.kind === "branch" &&
          step.branch &&
          step.branch.variant === "none" &&
          (state === "skipped" || step.state === "done")
        ) {
          sub = "не понадобилась";
        } else if (step.kind === "branch" && state === "pending") {
          sub = "если понадобится";
        }
        var apprHtml = "";
        if (stageUi && state === "done") {
          var stageCodes = stageUi.stageCodesForScaleStep(step);
          var apprBadge = stageUi.approvalBadgeState(approvals, stageCodes);
          if (apprBadge === "approved") {
            apprHtml = stageUi.approvalIconHtml(apprBadge, esc);
            if (!sub) sub = "Согласовано";
            else if (sub.indexOf("Согласовано") < 0) sub = sub + " · Согласовано";
          }
        }
        var subHtml = "";
        if (sub) subHtml = '<span class="ork-vstage__sub">' + (state === "current" ? sub : esc(sub)) + "</span>";
        var bodyId = "ork-stage-body-" + code;
        var body = open ? (ctx.stepBodyHtml && ctx.stepBodyHtml[code] ? ctx.stepBodyHtml[code] : "") : "";
        var capCls = accentTone && caption === "сейчас" ? " ork-vstage__cap--" + accentTone : "";
        return (
          '<li class="ork-vstage__item ork-vstage__item--' +
          esc(state) +
          (accentTone ? " ork-vstage__item--accent-" + accentTone : "") +
          (open ? " ork-vstage__item--open" : "") +
          '">' +
          '<button type="button" class="ork-vstage__btn" data-testid="ork-stage-' +
          esc(code) +
          '" data-stage-code="' +
          esc(code) +
          '" aria-expanded="' +
          (open ? "true" : "false") +
          '" aria-controls="' +
          esc(bodyId) +
          '">' +
          '<span class="ork-vstage__rail"><span class="ork-vstage__dot ork-vstage__dot--' +
          esc(state) +
          (accentTone && state === "current" ? " ork-vstage__dot--accent-" + accentTone : "") +
          '" aria-hidden="true">' +
          dotInnerSvg(state) +
          "</span></span>" +
          '<span class="ork-vstage__main">' +
          '<span class="ork-vstage__title">' +
          esc(title) +
          apprHtml +
          "</span>" +
          subHtml +
          "</span>" +
          (caption ? '<span class="ork-vstage__cap' + capCls + '">' + esc(caption) + "</span>" : "") +
          '<span class="ork-vstage__chev" aria-hidden="true"></span></button>' +
          (open
            ? '<div class="ork-vstage__body" id="' +
              esc(bodyId) +
              '" data-testid="ork-stage-body">' +
              body +
              "</div>"
            : "") +
          "</li>"
        );
      })
      .join("");

    return (
      '<section class="ork-claim-card ork-vstages" data-testid="ork-stages">' +
      '<h2 class="ork-vstages__heading">Этапы</h2>' +
      '<ol class="ork-vstage__list">' +
      items +
      "</ol></section>"
    );
  }

  var api = {
    stepTitleShort: stepTitleShort,
    turnSublineForCurrent: turnSublineForCurrent,
    renderVerticalStages: renderVerticalStages,
  };

  global.OrkClaimK3StagesUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);