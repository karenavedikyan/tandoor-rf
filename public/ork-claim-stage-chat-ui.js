(function (global) {
  "use strict";

  function stageUiRef() {
    if (global.OrkClaimStageUi) return global.OrkClaimStageUi;
    if (typeof require === "function") {
      try {
        return require("./ork-claim-stage-ui.js");
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  function parseMs(v) {
    if (!v) return NaN;
    return new Date(v).getTime();
  }

  function collapseWs(text) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function truncateSummary(text) {
    var s = collapseWs(text);
    if (s.length <= 140) return s;
    var cut = s.slice(0, 141);
    var sp = cut.lastIndexOf(" ");
    if (sp > 0) cut = cut.slice(0, sp);
    else cut = s.slice(0, 140);
    return cut + "…";
  }

  function formatDayMoscow(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
  }

  function isBranchSkipped(step) {
    return Boolean(
      step && step.kind === "branch" && step.branch && step.branch.variant === "none" && step.state === "done",
    );
  }

  function emptyBuckets(scale) {
    var out = {};
    (scale || []).forEach(function (step) {
      out[step.code] = [];
    });
    return out;
  }

  function historySource(history, chat) {
    var h = history || [];
    if (h.length) return h.slice();
    var stages = (chat && chat.stages) || [];
    return stages.map(function (s) {
      return { stage: s.stage, reached_at: s.reached_at };
    });
  }

  function buildPeriods(history, chat, nowMs) {
    var src = historySource(history, chat);
    src.sort(function (a, b) {
      return parseMs(a.reached_at) - parseMs(b.reached_at);
    });
    var endDefault = nowMs != null ? nowMs : Date.now();
    var periods = [];
    for (var i = 0; i < src.length; i++) {
      var start = parseMs(src[i].reached_at);
      var end = i + 1 < src.length ? parseMs(src[i + 1].reached_at) : endDefault;
      if (!Number.isFinite(start)) continue;
      if (!Number.isFinite(end)) end = endDefault;
      periods.push({ stage: src[i].stage, start: start, end: end });
    }
    return periods;
  }

  function findScaleStepByStageCode(scale, stageCode) {
    if (!stageCode) return null;
    var ui = stageUiRef();
    if (!ui) return null;
    for (var i = 0; i < (scale || []).length; i++) {
      var step = scale[i];
      var codes = ui.stageCodesForScaleStep(step);
      if (codes.indexOf(stageCode) >= 0) return step.code;
    }
    return null;
  }

  function stageCodeOnScale(scale, stageCode) {
    return Boolean(findScaleStepByStageCode(scale, stageCode));
  }

  function findScaleStepByTime(scale, periods, atMs) {
    if (!Number.isFinite(atMs) || !(scale || []).length) return null;
    if (!periods || !periods.length) return scale[0].code;
    if (atMs < periods[0].start) return scale[0].code;
    for (var i = 0; i < periods.length; i++) {
      var p = periods[i];
      if (atMs >= p.start && atMs < p.end) {
        var code = findScaleStepByStageCode(scale, p.stage);
        return code || scale[0].code;
      }
    }
    var last = periods[periods.length - 1];
    if (atMs >= last.start) {
      var c = findScaleStepByStageCode(scale, last.stage);
      return c || scale[0].code;
    }
    return scale[0].code;
  }

  function messageKind(m) {
    if (m.author_kind === "human") return "human";
    return "agent";
  }

  function feedAuthor(f) {
    if (f.agent_title) return f.agent_title;
    if (f.actor) return f.actor;
    return "Агент";
  }

  function textsMatch(a, b) {
    return collapseWs(a) === collapseWs(b);
  }

  function feedDuplicateOfMessage(feedItem, messages) {
    if (!messages || !messages.length) return false;
    var tFeed = parseMs(feedItem.at);
    if (!Number.isFinite(tFeed)) return false;
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (m.kind !== "agent") continue;
      var tMsg = parseMs(m.at);
      if (!Number.isFinite(tMsg)) continue;
      if (Math.abs(tFeed - tMsg) > 5000) continue;
      if (textsMatch(feedItem.text, m.text)) return true;
    }
    return false;
  }

  /**
   * @param {{scale:object[],history:object[],chat:object,viewerName?:string}} input
   */
  function groupByScaleStep(input) {
    input = input || {};
    var scale = input.scale || [];
    var history = input.history;
    var chat = input.chat || {};
    var buckets = emptyBuckets(scale);
    if (!scale.length) return buckets;

    var periods = buildPeriods(history, chat, Date.now());
    var rawMessages = [];

    (chat.messages || []).forEach(function (m) {
      var at = m.created_at;
      var stageCode = m.stage;
      var stepCode = null;
      if (stageCode && stageCodeOnScale(scale, stageCode)) {
        stepCode = findScaleStepByStageCode(scale, stageCode);
      } else {
        stepCode = findScaleStepByTime(scale, periods, parseMs(at));
      }
      if (!stepCode || !buckets[stepCode]) return;
      rawMessages.push({
        id: m.id,
        kind: messageKind(m),
        author: m.author_name || "",
        mine: Boolean(m.mine),
        text: m.text || "",
        at: at,
        _step: stepCode,
      });
    });

    var agentMessagesForDedup = rawMessages.filter(function (x) {
      return x.kind === "agent";
    });

    (chat.feed || []).forEach(function (f) {
      if (f.type !== "work") return;
      var at = f.created_at;
      var item = {
        id: f.id,
        kind: "work",
        author: feedAuthor(f),
        mine: false,
        text: f.text || "",
        at: at,
        _step: findScaleStepByTime(scale, periods, parseMs(at)),
      };
      if (!item._step || !buckets[item._step]) return;
      if (feedDuplicateOfMessage(item, agentMessagesForDedup)) return;
      rawMessages.push(item);
    });

    rawMessages.sort(function (a, b) {
      return parseMs(a.at) - parseMs(b.at);
    });

    rawMessages.forEach(function (row) {
      var step = row._step;
      if (!step || !buckets[step]) return;
      buckets[step].push({
        id: row.id,
        kind: row.kind,
        author: row.author,
        mine: row.mine,
        text: row.text,
        at: row.at,
      });
    });

    return buckets;
  }

  function lastAgentItem(items) {
    var last = null;
    var lastT = -1;
    (items || []).forEach(function (it) {
      if (it.kind !== "agent" && it.kind !== "work") return;
      var t = parseMs(it.at);
      if (!Number.isFinite(t)) return;
      if (t >= lastT) {
        lastT = t;
        last = it;
      }
    });
    return last;
  }

  function stageSummaryLine(step, items) {
    if (!step) return "";
    if (isBranchSkipped(step)) return "не понадобилась";
    var last = lastAgentItem(items);
    if (last) return truncateSummary(last.text);
    var title = step.agent_title;
    if (!title) return "";
    return "Вёл: " + title;
  }

  function stepEndDateIso(step, history) {
    var ui = stageUiRef();
    if (!ui || !step) return "";
    var codes = ui.stageCodesForScaleStep(step);
    var set = {};
    codes.forEach(function (c) {
      set[c] = true;
    });
    var sorted = (history || []).slice().sort(function (a, b) {
      return parseMs(a.reached_at) - parseMs(b.reached_at);
    });
    var lastIdx = -1;
    for (var i = 0; i < sorted.length; i++) {
      if (set[sorted[i].stage]) lastIdx = i;
    }
    if (lastIdx >= 0 && lastIdx + 1 < sorted.length) return sorted[lastIdx + 1].reached_at;
    if (step.reached_at) return step.reached_at;
    return "";
  }

  function branchPendingAhead(step) {
    if (!step || step.kind !== "branch") return false;
    if (step.state === "pending") return true;
    return false;
  }

  /** Номер подшага ветки 1–5 из branch.current_sub (код этапа, например M3). */
  function branchSubStepIndex(currentSub) {
    if (currentSub == null || currentSub === "") return null;
    var s = String(currentSub);
    var m = s.match(/(\d+)/);
    if (!m) return null;
    var n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n < 1 || n > 5) return null;
    return n;
  }

  function stepCaption(step, history, opts) {
    opts = opts || {};
    var long = Boolean(opts.long);
    if (!step) return "";

    if (isBranchSkipped(step)) {
      return long ? "не понадобилась" : "не понадобилась";
    }

    if (step.state === "current") {
      if (
        !long &&
        step.kind === "branch" &&
        step.branch &&
        step.branch.variant &&
        step.branch.variant !== "none"
      ) {
        var n = branchSubStepIndex(step.branch.current_sub);
        if (n != null) {
          return "сейчас · шаг " + n + " из 5";
        }
      }
      return "сейчас";
    }

    if (step.state === "done") {
      var day = formatDayMoscow(stepEndDateIso(step, history));
      if (!day) return "";
      return long ? "пройден " + day : day;
    }

    if (branchPendingAhead(step)) {
      if (step.branch && step.branch.variant === "none") {
        return long ? "если понадобится" : "если понадобится";
      }
      return long ? "если понадобится" : "если понадобится";
    }

    if (step.state === "pending") {
      return long ? "впереди" : "";
    }

    return "";
  }

  function defaultStepCode(scale) {
    var steps = scale || [];
    if (!steps.length) return "";
    for (var i = 0; i < steps.length; i++) {
      if (steps[i].state === "current") return steps[i].code;
    }
    return steps[steps.length - 1].code;
  }

  function canWriteOnStep(step, chat) {
    if (!step || step.state !== "current") return false;
    chat = chat || {};
    return Boolean(chat.can_write);
  }

  function renderStageChatFullLink(claimId, esc) {
    esc =
      esc ||
      function (x) {
        return String(x ?? "");
      };
    var icons = global.OrkClaimIconsUi;
    return (
      '<a class="ork-sc-full" href="/ork/chats?claim=' +
      esc(claimId) +
      '">' +
      (icons ? icons.svg("messages-square", 14) : "") +
      "Весь чат</a>"
    );
  }

  function textNeedsClamp(text) {
    var s = String(text || "");
    if (s.length > 170) return true;
    return s.split(/\n/).length > 3;
  }

  function authorAvatarHtml(it) {
    var icons = global.OrkClaimIconsUi;
    if (it.kind === "agent" && icons) return icons.svg("bot", 14);
    var label = it.mine ? "Вы" : String(it.author || "").trim();
  if (!label) return icons ? icons.svg("bot", 14) : "";
    if (label === "Вы") return '<span class="ork-sc-msg__initials">В</span>';
    var parts = label.split(/\s+/).filter(Boolean);
    var initials = "";
    if (parts.length >= 2) {
      initials = (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
    } else {
      initials = label.slice(0, 2).toUpperCase();
    }
    return '<span class="ork-sc-msg__initials">' + initials + "</span>";
  }

  function renderStageChatList(items, opts) {
    opts = opts || {};
    var esc =
      opts.esc ||
      function (x) {
        return String(x ?? "");
      };
    var formatStamp = opts.formatStamp || function () {
      return "";
    };
    var limit = opts.limit != null ? opts.limit : 0;
    var showAll = Boolean(opts.showAll);
    var expandedIds = opts.expandedIds || {};
    var stepState = opts.stepState || "";
    items = items || [];

    if (!items.length) {
      var emptyText =
        stepState === "current"
          ? "На этом этапе пока никто ничего не написал."
          : "На этом этапе ничего не писали.";
      return '<p class="ork-sc-empty" data-testid="ork-stage-chat">' + esc(emptyText) + "</p>";
    }

    var visible = items.slice();
    var total = visible.length;
    var footer = "";

    if (limit > 0 && total > limit && !showAll) {
      visible = items.slice(-limit);
      footer =
        '<button type="button" class="ork-sc-all" data-sc-all="1">' +
        esc("Показать все: " + total) +
        "</button>";
    } else if (limit > 0 && total > limit && showAll) {
      footer =
        '<button type="button" class="ork-sc-all" data-sc-all="1">' +
        esc("Показать последние три") +
        "</button>";
    }

    var rows = visible
      .map(function (it) {
        var id = String(it.id != null ? it.id : "");
        var expanded = Boolean(expandedIds[id]);
        var clamp = textNeedsClamp(it.text) && !expanded;
        var kindCls = it.kind === "human" ? "ork-sc-msg--human" : "ork-sc-msg--agent";
        var avatarHtml = authorAvatarHtml(it);
        var authorLabel = it.mine ? "Вы" : it.author || "";
        var toggleBtn = "";
        if (textNeedsClamp(it.text)) {
          toggleBtn =
            '<button type="button" class="ork-sc-expand" data-sc-expand="' +
            esc(id) +
            '" aria-expanded="' +
            (expanded ? "true" : "false") +
            '">' +
            esc(expanded ? "Свернуть" : "Показать полностью") +
            "</button>";
        }
        return (
          '<li class="ork-sc-msg ' +
          kindCls +
          '" data-testid="ork-stage-chat-msg" data-sc-msg-id="' +
          esc(id) +
          '">' +
          '<div class="ork-sc-msg__layout">' +
          '<span class="ork-sc-msg__icon" aria-hidden="true">' +
          avatarHtml +
          "</span>" +
          '<div class="ork-sc-msg__stack">' +
          '<div class="ork-sc-msg__meta"><strong class="ork-sc-msg__author">' +
          esc(authorLabel) +
          "</strong>" +
          '<span class="ork-sc-msg__meta-sep">, </span>' +
          '<time class="ork-sc-msg__time">' +
          esc(formatStamp(it.at)) +
          "</time></div>" +
          '<div class="ork-sc-msg__text' +
          (clamp ? " ork-sc-msg__text--clamp" : "") +
          '">' +
          (global.OrkTextLinks && global.OrkTextLinks.linkifyDisplayText
            ? global.OrkTextLinks.linkifyDisplayText(it.text, esc)
            : esc(it.text)) +
          "</div>" +
          toggleBtn +
          "</div></div></li>"
        );
      })
      .join("");

    var list =
      '<ul class="ork-sc-list" data-testid="ork-stage-chat">' +
      rows +
      "</ul>";
    if (opts.scrollWrap) {
      list =
        '<div class="ork-sc-list-wrap" tabindex="0" aria-label="Чат по этапу: сообщения">' +
        list +
        "</div>";
    }
    return list + footer;
  }

  var api = {
    groupByScaleStep: groupByScaleStep,
    stageSummaryLine: stageSummaryLine,
    stepCaption: stepCaption,
    defaultStepCode: defaultStepCode,
    canWriteOnStep: canWriteOnStep,
    renderStageChatList: renderStageChatList,
    renderStageChatFullLink: renderStageChatFullLink,
    textNeedsClamp: textNeedsClamp,
    formatDayMoscow: formatDayMoscow,
  };

  global.OrkClaimStageChatUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);