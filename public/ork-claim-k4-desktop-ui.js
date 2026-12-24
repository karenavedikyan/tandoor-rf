(function (global) {
  "use strict";

  function summaryToneClass(tone) {
    if (tone === "mine") return "ork-sum__who-val--mine";
    if (tone === "wait") return "ork-sum__who-val--wait";
    if (tone === "agent") return "ork-sum__who-val--agent";
    if (tone === "bad") return "ork-sum__who-val--bad";
    return "";
  }

  function fitSummaryWhoNames(root) {
    if (!root) return;
    var minPx = 14;
    var maxPx = 17;
    root.querySelectorAll(".ork-sum__who-val").forEach(function (el) {
      el.style.fontSize = maxPx + "px";
      el.style.whiteSpace = "normal";
      el.style.overflow = "visible";
      el.style.textOverflow = "clip";
      el.style.wordBreak = "normal";
      el.style.overflowWrap = "break-word";

      var text = (el.textContent || "").trim();
      var singleToken = text.length > 0 && text.indexOf(" ") < 0;
      if (!singleToken) return;

      var size = maxPx;
      el.style.whiteSpace = "nowrap";
      el.style.overflowWrap = "normal";
      for (var guard = 0; guard < 24 && el.scrollWidth > el.clientWidth + 1 && size > minPx; guard += 1) {
        size -= 0.5;
        el.style.fontSize = size + "px";
      }
      if (el.scrollWidth > el.clientWidth + 1) {
        el.style.whiteSpace = "normal";
        el.style.wordBreak = "break-word";
        el.style.overflowWrap = "anywhere";
      }
    });
  }

  function summaryStripeClass(tone) {
    if (tone === "mine") return "ork-sum--stripe-mine";
    if (tone === "wait") return "ork-sum--stripe-wait";
    if (tone === "agent") return "ork-sum--stripe-agent";
    if (tone === "bad") return "ork-sum--stripe-bad";
    return "ork-sum--stripe-calm";
  }

  function renderSummaryBar(summary, esc, opts) {
    opts = opts || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    summary = summary || {};
    var icon = String(summary.icon || "bot").replace(/[^a-z0-9_-]/gi, "");
    var icons = global.OrkClaimIconsUi;
    var iconInner = icons && icons.summaryIcon ? icons.summaryIcon(icon, 15) : "";
    var ringTone = summary.tone === "mine" ? " ork-sum__icon-ring--mine" : summary.tone === "wait" ? " ork-sum__icon-ring--wait" : summary.tone === "agent" ? " ork-sum__icon-ring--agent" : summary.tone === "bad" ? " ork-sum__icon-ring--bad" : "";
    var whoTone = summaryToneClass(summary.tone);
    var notes = (summary.notes || [])
      .map(function (n) {
        return '<p class="ork-sum__note">' + esc(n) + "</p>";
      })
      .join("");
    var nextVal = summary.next ? esc(summary.next) : "—";
    var inlineBtn = opts.inlineActionHtml || "";
    var inlineQuote = opts.inlineQuoteHtml || "";
    var inlineTail = opts.inlineTailHtml || "";
    return (
      '<section class="ork-claim-card ork-sum ' +
      summaryStripeClass(summary.tone) +
      '" data-testid="ork-sum" aria-label="Что происходит с рекламацией">' +
      '<div class="ork-sum__grid">' +
      '<div class="ork-sum__cell" data-testid="ork-sum-who">' +
      '<span class="ork-sum__label">' +
      esc(summary.whoLabel || "") +
      "</span>" +
      '<h2 class="ork-sum__who ' +
      whoTone +
      '"><span class="ork-sum__icon-ring' +
      ringTone +
      '" aria-hidden="true">' +
      iconInner +
      '</span><span class="ork-sum__who-val ' +
      whoTone +
      '">' +
      esc(summary.who || "—") +
      "</span></h2></div>" +
      '<div class="ork-sum__cell" data-testid="ork-sum-what">' +
      '<span class="ork-sum__label">' +
      esc(summary.whatLabel || "") +
      "</span>" +
      '<p class="ork-sum__what">' +
      esc(summary.what || "") +
      "</p>" +
      notes +
      inlineQuote +
      inlineTail +
      inlineBtn +
      "</div>" +
      '<div class="ork-sum__cell" data-testid="ork-sum-next">' +
      '<span class="ork-sum__label">Что дальше</span>' +
      '<p class="ork-sum__next">' +
      nextVal +
      "</p></div></div></section>"
    );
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

  function renderHorizontalStages(ctx, esc) {
    ctx = ctx || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var scale = ctx.scale || [];
    if (!scale.length) return "";
    var k3 = global.OrkClaimK3StagesUi;
    var scUi = global.OrkClaimStageChatUi;
    var stUi = global.OrkClaimStageUi;
    var openCode = ctx.openStepCode || "";
    var steps = scale
      .map(function (step) {
        var code = step.code;
        var state = dotState(step);
        var pressed = openCode === code;
        var title = k3 ? k3.stepTitleShort(step, global.OrkClaimNowUi) : step.title || code;
        var apprHtml = "";
        if (stUi && state === "done") {
          var codes = stUi.stageCodesForScaleStep(step);
          var badge = stUi.approvalBadgeState(ctx.approvals || [], codes);
          if (badge === "approved") apprHtml = stUi.approvalIconHtml(badge, esc);
        }
        var caption = "";
        var accentTone = currentStepAccentTone(ctx, step);
        if (state === "current" && !ctx.claimClosed) caption = "сейчас";
        else if (state === "done" && scUi) caption = scUi.stepCaption(step, ctx.history || [], { long: false });
        else if (step.kind === "branch" && step.branch && step.branch.variant === "none" && step.state === "done") {
          caption = "не понадобилась";
        } else if (step.kind === "branch" && state === "pending") caption = "если понадобится";
        var capCls = accentTone && caption === "сейчас" ? " ork-hstage__cap--" + accentTone : "";
        return (
          '<button type="button" class="ork-hstage__step' +
          (state === "done" ? " ork-hstage__step--done" : "") +
          (state === "current" ? " ork-hstage__step--current" : "") +
          (accentTone ? " ork-hstage__step--accent-" + accentTone : "") +
          (pressed ? " ork-hstage__step--selected" : "") +
          '" data-testid="ork-stage-' +
          esc(code) +
          '" data-stage-code="' +
          esc(code) +
          '" aria-pressed="' +
          (pressed ? "true" : "false") +
          '">' +
          '<span class="ork-hstage__dot ork-hstage__dot--' +
          esc(state) +
          (accentTone && state === "current" ? " ork-hstage__dot--accent-" + accentTone : "") +
          '" aria-hidden="true">' +
          dotInnerSvg(state) +
          "</span>" +
          '<span class="ork-hstage__label">' +
          esc(title) +
          apprHtml +
          "</span>" +
          (caption ? '<span class="ork-hstage__cap' + capCls + '">' + esc(caption) + "</span>" : "") +
          "</button>"
        );
      })
      .join("");
    return (
      '<section class="ork-claim-card ork-hstages" data-testid="ork-stages" aria-label="Этапы рекламации">' +
      '<div class="ork-hstages__track">' +
      steps +
      "</div></section>"
    );
  }

  function renderActionCard(title, innerHtml, esc) {
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    if (!innerHtml) return "";
    return (
      '<section class="ork-claim-card ork-k4-act" data-testid="ork-act">' +
      '<header class="ork-k4-card__head"><span class="ork-k4-card__icon ork-k4-card__icon--hand" aria-hidden="true">' +
      (global.OrkClaimIconsUi ? global.OrkClaimIconsUi.svg("hand", 16) : "") +
      "</span>" +
      '<h2 class="ork-k4-card__title">' +
      esc(title || "") +
      "</h2></header>" +
      '<div class="ork-k4-act__body">' +
      innerHtml +
      "</div></section>"
    );
  }

  function renderStageCard(title, cap, innerHtml, esc, opts) {
    opts = opts || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var icons = global.OrkClaimIconsUi;
    var fullChat = opts.fullChatHtml || "";
    var headCap = opts.headCap || "";
    var headCapTone = opts.headCapTone ? " ork-k4-card__now--" + opts.headCapTone : "";
    var headIcon = icons ? icons.svg("messages-square", 15) : "";
    return (
      '<section class="ork-claim-card ork-k4-stage-card" data-testid="ork-stage-card">' +
      '<header class="ork-k4-card__head ork-k4-card__head--stage">' +
      '<div class="ork-k4-stage-head__row">' +
      '<span class="ork-k4-card__icon ork-k4-card__icon--stage" aria-hidden="true">' +
      headIcon +
      "</span>" +
      '<h2 class="ork-k4-card__title">' +
      esc(title || "") +
      "</h2>" +
      (headCap
        ? '<span class="ork-k4-card__now' + headCapTone + '">' + esc(headCap) + "</span>"
        : cap
          ? '<span class="ork-k4-card__cap">' + esc(cap) + "</span>"
          : "") +
      "</div>" +
      '<div class="ork-k4-stage-head__sub">' +
      '<span class="ork-sc-heading">Чат по этапу</span>' +
      fullChat +
      "</div></header>" +
      '<div class="ork-k4-stage-card__body" data-testid="ork-stage-body">' +
      (innerHtml || "") +
      "</div></section>"
    );
  }

  function renderCardsRow(actionHtml, stageHtml, opts) {
    opts = opts || {};
    var single = Boolean(opts.singleColumn);
    return (
      '<div class="ork-k4-cards' +
      (single ? " ork-k4-cards--single" : "") +
      '">' +
      (actionHtml || "") +
      stageHtml +
      "</div>"
    );
  }

  function renderStageMoreStrip(code, title, panelHtml, esc) {
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    if (!panelHtml) return "";
    var panelId = "ork-stage-more-panel-" + code;
    return (
      '<section class="ork-claim-card ork-k4-stage-more" data-testid="ork-stage-more" id="ork-stage-more">' +
      '<div class="ork-k4-stage-more__head">' +
      '<h2 class="ork-k4-stage-more__title">Подробнее об этапе: ' +
      esc(title || "") +
      '</h2><button type="button" class="pc-link ork-k4-stage-more__close" data-stage-more-close="' +
      esc(code) +
      '">Свернуть</button></div>' +
      '<div class="ork-k4-stage-more__body" id="' +
      esc(panelId) +
      '">' +
      panelHtml +
      "</div></section>"
    );
  }

  function renderDesktopStack(parts, esc) {
    parts = parts || {};
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    return (
      '<div class="ork-k4-stack">' +
      (parts.summaryHtml || "") +
      (parts.stagesHtml || "") +
      (parts.cardsHtml || "") +
      (parts.stageMoreHtml || "") +
      (parts.detailsHtml || "") +
      "</div>"
    );
  }

  var api = {
    renderSummaryBar: renderSummaryBar,
    renderHorizontalStages: renderHorizontalStages,
    renderActionCard: renderActionCard,
    renderStageCard: renderStageCard,
    renderCardsRow: renderCardsRow,
    renderStageMoreStrip: renderStageMoreStrip,
    renderDesktopStack: renderDesktopStack,
    summaryToneClass: summaryToneClass,
    dotState: dotState,
    fitSummaryWhoNames: fitSummaryWhoNames,
  };

  global.OrkClaimK4DesktopUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);