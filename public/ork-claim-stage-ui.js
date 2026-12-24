(function (global) {
  "use strict";

  var SLA_GROUPS = {
    client_reply: ["P1", "P2", "P3"],
    materials: ["M1", "M2", "M3", "M4", "M5"],
    decision: ["P4", "P5", "P6", "P7"],
    factory: ["F1", "F2", "F3", "F4", "F5"],
  };

  var STAGE_FULL = {
    P1: "Приём обращения",
    P2: "Классификация",
    P3: "Проверка",
    P4: "Решение по претензии",
    P5: "Исполнение решения",
    P6: "Контроль сроков",
    P7: "Закрытие",
  };

  /** Короткие названия шагов ветки (как scaleShort в каталоге этапов). */
  var STAGE_SUB_SHORT = {
    M1: "Где повредили",
    M2: "Склад / логистика",
    M3: "Чья вина",
    M4: "Списание",
    M5: "Оценка клиента",
    F1: "Запрос на фабрику",
    F2: "Ответ фабрики",
    F3: "Поставка",
    F4: "Рекламация фабрике",
    F5: "Возмещение получено",
  };

  var STAGE_DESCRIPTIONS = {
    P1: "Координатор принимает обращение, сверяет заказ и вложения. Если данных не хватает, задаёт вопросы клиенту.",
    P2: "Координатор определяет направление, тип и сумму, проверяет, не повторная ли это рекламация.",
    P3: "Эксперт по направлению изучает фото и документы и даёт заключение о причине.",
    BRANCH:
      "Ветка открывается после проверки, если без неё нельзя принять решение. M: механическое повреждение, выясняем, где повредили и чья вина. F: фабричный брак, запрос на фабрику и возмещение.",
    P4: "Координатор предлагает решение по претензии. Оно уходит на согласование по пути этой рекламации.",
    P5: "Решение исполняется: замена, скидка, возврат или ремонт. Клиент получает ответ.",
    P6: "Агент следит за сроками исполнения и напоминает ответственным.",
    P7: "Итог записывается в карточку, рекламация закрывается.",
  };

  var DECISION_LABELS = { ok: "Ок", no: "Нет", edit: "Правка" };

  function parseMs(v) {
    if (!v) return NaN;
    return new Date(v).getTime();
  }

  function slaKindForStageCode(code) {
    if (!code) return "client_reply";
    if (code.charAt(0) === "F") return "factory";
    if (code.charAt(0) === "M") return "materials";
    if (code === "P4" || code === "P5" || code === "P6" || code === "P7") return "decision";
    return "client_reply";
  }

  function normMsForKind(kind, slaNorms) {
    var n = slaNorms || {};
    if (kind === "client_reply") return (n.clientReplyHours || 0) * 3600000;
    if (kind === "materials") return (n.materialsDays || 0) * 86400000;
    if (kind === "decision") return (n.decisionDays || 0) * 86400000;
    if (kind === "factory") return (n.factoryDays || 0) * 86400000;
    return 0;
  }

  function normLabelForKind(kind, slaNorms) {
    var n = slaNorms || {};
    if (kind === "client_reply") return (n.clientReplyHours || 0) + " ч";
    if (kind === "materials") return (n.materialsDays || 0) + " дн";
    if (kind === "decision") return (n.decisionDays || 0) + " дн";
    if (kind === "factory") return (n.factoryDays || 0) + " дн";
    return "—";
  }

  function groupLabelForKind(kind) {
    if (kind === "client_reply") return "P1–P3";
    if (kind === "materials") return "M1–M5";
    if (kind === "decision") return "P4–P7";
    if (kind === "factory") return "F1–F5";
    return "";
  }

  function branchPrefix(step) {
    var v = step && step.branch ? step.branch.variant : "none";
    if (v === "M") return "M";
    if (v === "F") return "F";
    return "";
  }

  function branchSubCodes(step) {
    var b = step && step.branch;
    if (!b || !b.sub_codes || !b.sub_codes.length) {
      if (branchPrefix(step) === "M") return SLA_GROUPS.materials.slice();
      if (branchPrefix(step) === "F") return SLA_GROUPS.factory.slice();
      return [];
    }
    return b.sub_codes.slice();
  }

  /** Codes used to match history, approvals, events for a scale step. */
  function stageCodesForScaleStep(step) {
    if (!step) return [];
    if (step.kind === "branch") {
      var pref = branchPrefix(step);
      if (pref === "M") return branchSubCodes(step).length ? branchSubCodes(step) : SLA_GROUPS.materials.slice();
      if (pref === "F") return branchSubCodes(step).length ? branchSubCodes(step) : SLA_GROUPS.factory.slice();
      return SLA_GROUPS.materials.concat(SLA_GROUPS.factory);
    }
    return [step.code];
  }

  function isBranchSkipped(step) {
    return step && step.kind === "branch" && step.branch && step.branch.variant === "none" && step.state === "done";
  }

  function branchWasOpened(history, step) {
    if (!step || step.kind !== "branch") return false;
    var codes = new Set(stageCodesForScaleStep(step));
    return (history || []).some(function (h) { return codes.has(h.stage); });
  }

  function panelStateLabel(step) {
    if (!step) return "";
    if (isBranchSkipped(step)) return "Не понадобилась";
    if (step.kind === "branch") {
      if (step.state === "done") return "Пройдена";
      if (step.state === "current") return "Сейчас";
      return "Впереди";
    }
    if (step.state === "done") return "Пройден";
    if (step.state === "current") return "Сейчас";
    if (step.state === "pending") return "Впереди";
    return "";
  }

  function buildHistorySegments(history, closedAt, nowMs) {
    var sorted = (history || []).slice().sort(function (a, b) {
      return parseMs(a.reached_at) - parseMs(b.reached_at);
    });
    var endDefault = closedAt ? parseMs(closedAt) : (nowMs != null ? nowMs : Date.now());
    var out = [];
    for (var i = 0; i < sorted.length; i++) {
      var start = parseMs(sorted[i].reached_at);
      var end = i + 1 < sorted.length ? parseMs(sorted[i + 1].reached_at) : endDefault;
      if (!Number.isFinite(start)) continue;
      if (!Number.isFinite(end)) end = endDefault;
      out.push({ stage: sorted[i].stage, start: start, end: end, entry: sorted[i] });
    }
    return out;
  }

  function segmentsForStages(segments, stageCodes) {
    var set = new Set(stageCodes || []);
    return (segments || []).filter(function (s) { return set.has(s.stage); });
  }

  function sumSegmentDurationMs(segs) {
    var t = 0;
    (segs || []).forEach(function (s) {
      if (Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start) t += s.end - s.start;
    });
    return t;
  }

  function sumDurationForStageCodes(segments, stageCodes) {
    return sumSegmentDurationMs(segmentsForStages(segments, stageCodes));
  }

  function sumDurationForSlaKind(segments, kind) {
    return sumDurationForStageCodes(segments, SLA_GROUPS[kind] || []);
  }

  function visitEntries(history, stageCodes) {
    var set = new Set(stageCodes || []);
    return (history || []).filter(function (h) { return set.has(h.stage); });
  }

  function lastVisit(history, stageCodes) {
    var visits = visitEntries(history, stageCodes);
    if (!visits.length) return null;
    var best = visits[0];
    var bestT = parseMs(best.reached_at);
    for (var i = 1; i < visits.length; i++) {
      var t = parseMs(visits[i].reached_at);
      if (t >= bestT) {
        bestT = t;
        best = visits[i];
      }
    }
    return best;
  }

  function firstBranchOpenedAt(history, step) {
    var codes = stageCodesForScaleStep(step);
    var set = new Set(codes);
    var best = null;
    var bestT = Infinity;
    (history || []).forEach(function (h) {
      if (!set.has(h.stage)) return;
      var t = parseMs(h.reached_at);
      if (t < bestT) {
        bestT = t;
        best = h;
      }
    });
    return best;
  }

  function msInStageWindow(atMs, segments, stageCodes) {
    var set = new Set(stageCodes || []);
    for (var i = 0; i < (segments || []).length; i++) {
      var s = segments[i];
      if (!set.has(s.stage)) continue;
      if (atMs >= s.start && atMs < s.end) return true;
    }
    return false;
  }

  function formatDurationHuman(ms) {
    var totalMin = Math.max(0, Math.floor(ms / 60000));
    if (totalMin < 1) return "меньше минуты";
    if (totalMin < 60) return totalMin + " мин";
    var totalH = Math.floor(totalMin / 60);
    var min = totalMin % 60;
    var d = Math.floor(totalH / 24);
    var h = totalH % 24;
    if (d > 0) {
      if (h > 0) return d + " дн " + h + " ч";
      return d + " дн";
    }
    if (min > 0) return h + " ч " + min + " мин";
    return h + " ч";
  }

  function pluralVisitsRu(n) {
    var mod10 = n % 10;
    var mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 14) return "входили " + n + " раз";
    if (mod10 === 1) return "входили " + n + " раз";
    if (mod10 >= 2 && mod10 <= 4) return "входили " + n + " раза";
    return "входили " + n + " раз";
  }

  function stageSubTitle(code) {
    return STAGE_SUB_SHORT[code] || code;
  }

  function approvalMatchesStage(ap, stageCodes) {
    if (!ap) return false;
    var st = String(ap.stage || "").trim();
    var set = new Set(stageCodes || []);
    return set.has(st);
  }

  function approvalsForStage(approvals, stageCodes) {
    return (approvals || [])
      .filter(function (a) { return approvalMatchesStage(a, stageCodes); })
      .sort(function (a, b) { return parseMs(b.created_at) - parseMs(a.created_at); });
  }

  /** @returns {"none"|"pending"|"rejected"|"approved"} */
  function approvalBadgeState(approvals, stageCodes) {
    var list = approvalsForStage(approvals, stageCodes);
    if (!list.length) return "none";
    var hasPending = list.some(function (a) { return a.status === "pending"; });
    if (hasPending) return "pending";
    var hasNo = list.some(function (a) {
      if (a.decision === "no") return true;
      return (a.approvers || []).some(function (p) { return p.decision === "no"; });
    });
    if (hasNo) return "rejected";
    return "approved";
  }

  function approverLine(appr, approval) {
    var pending = !appr.decision && approval.status === "pending";
    var label = pending ? "Ждём" : DECISION_LABELS[appr.decision] || appr.decision || "Ждём";
    var when = "";
    if (appr.decidedAt) when = appr.decidedAt;
    else if (appr.decided_at) when = appr.decided_at;
    else if (pending && approval.due_at) when = approval.due_at;
    return { name: appr.name, role: appr.role, label: label, decision: appr.decision, when: when, pending: pending };
  }

  function findLastAgentLog(events, segments, stageCodes) {
    var best = null;
    var bestT = -1;
    (events || []).forEach(function (e) {
      if (e.kind !== "agent_log") return;
      var t = parseMs(e.created_at);
      if (!msInStageWindow(t, segments, stageCodes)) return;
      if (t > bestT) {
        bestT = t;
        best = e;
      }
    });
    return best;
  }

  function countWorkItemsInStage(timelineItems, segments, stageCodes) {
    var n = 0;
    (timelineItems || []).forEach(function (it) {
      var t = parseMs(it.at);
      if (msInStageWindow(t, segments, stageCodes)) n += 1;
    });
    return n;
  }

  function timelineKeysInStage(timelineItems, segments, stageCodes, keyFn) {
    var keys = [];
    (timelineItems || []).forEach(function (it) {
      var t = parseMs(it.at);
      if (!msInStageWindow(t, segments, stageCodes)) return;
      keys.push(keyFn(it));
    });
    return keys;
  }

  function slaKindForScaleStep(step) {
    if (!step) return "client_reply";
    if (step.kind === "branch") {
      var v = branchPrefix(step);
      if (v === "F") return "factory";
      return "materials";
    }
    return slaKindForStageCode(step.code);
  }

  function panelHeading(step, history) {
    if (!step) return "";
    if (step.kind === "branch") {
      if (branchWasOpened(history, step)) {
        var pref = branchPrefix(step);
        var code = step.code || (pref === "F" ? "F1–F5" : "M1–M5");
        var name = pref === "F" ? "Фабрика" : pref === "M" ? "Механика" : (step.title || "Ветка");
        return "Ветка " + code + " · " + name;
      }
      return "Ветка M / F";
    }
    var full = STAGE_FULL[step.code] || step.title || step.code;
    return step.code + " · " + full;
  }

  function stageDescriptionKey(step) {
    if (!step) return "";
    if (step.kind === "branch") return "BRANCH";
    return step.code;
  }

  function branchSubRows(step, history, segments) {
    if (!step || step.kind !== "branch" || !branchWasOpened(history, step)) return [];
    var codes = branchSubCodes(step);
    var current = step.branch && step.branch.current_sub;
    return codes.map(function (code) {
      var seg = segmentsForStages(segments, [code]);
      var opened = visitEntries(history, [code])[0];
      var dur = sumSegmentDurationMs(seg);
      var running = code === current && step.state === "current";
      var stateLabel = "не открывали";
      if (opened) {
        stateLabel = running ? "идёт " + formatDurationHuman(dur) : formatDurationHuman(dur);
      }
      return {
        code: code,
        title: stageSubTitle(code),
        opened_at: opened ? opened.reached_at : null,
        stateLabel: stateLabel,
        notOpened: !opened,
      };
    });
  }

  function branchAriaName(step, history) {
    if (!step || step.kind !== "branch") return "";
    if (branchWasOpened(history, step)) {
      var pref = branchPrefix(step);
      var code = step.code || (pref === "F" ? "F1–F5" : "M1–M5");
      var name = pref === "F" ? "Фабрика" : pref === "M" ? "Механика" : "Ветка";
      return "Ветка " + code + " " + name;
    }
    return "Ветка M / F";
  }

  function stepAriaLabel(step, history) {
    var state = panelStateLabel(step);
    var st = state ? ", " + state.toLowerCase() + "." : ".";
    if (step.kind === "branch") {
      return branchAriaName(step, history) + st + " Подробности этапа";
    }
    var name = STAGE_FULL[step.code] || step.title || step.code;
    return "Этап " + (step.code || "") + " " + name + st + " Подробности этапа";
  }

  function approvalIconHtml(badge, esc) {
    if (!badge || badge === "none") return "";
    var label =
      badge === "pending" ? "Согласование: ждём ответа" :
        badge === "rejected" ? "Согласование: был отказ" :
          "Согласование: согласовано";
    var cls =
      badge === "pending" ? " ork-stage-scale__appr--pending" :
        badge === "rejected" ? " ork-stage-scale__appr--rejected" :
          " ork-stage-scale__appr--approved";
    var inner =
      badge === "approved"
        ? '<span class="ork-stage-scale__appr-mark" aria-hidden="true"></span>'
        : badge === "pending"
          ? '<span class="ork-stage-scale__appr-mark ork-stage-scale__appr-mark--pending" aria-hidden="true"></span>'
          : '<span class="ork-stage-scale__appr-mark ork-stage-scale__appr-mark--no" aria-hidden="true"></span>';
    return (
      '<span class="ork-stage-scale__appr' +
      cls +
      '" title="' +
      esc(label) +
      '" aria-label="' +
      esc(label) +
      '">' +
      '<span class="ork-stage-scale__appr-dot" aria-hidden="true">' +
      inner +
      "</span></span>"
    );
  }

  function packedTimelineKeysInStage(packedRows, segments, stageCodes) {
    var keys = [];
    (packedRows || []).forEach(function (row) {
      var it = row.type === "single" ? row.item : row.lead;
      if (!it) return;
      var t = parseMs(it.at);
      if (!msInStageWindow(t, segments, stageCodes)) return;
      keys.push(row.type === "single" ? row.key : row.key + ":lead");
    });
    return keys;
  }

  function resolveHistoryAgent(entry, resolveTitle) {
    if (!entry) return resolveTitle ? resolveTitle(null) : null;
    if (entry.agent_title) return entry.agent_title;
    if (resolveTitle) {
      var fromCode = resolveTitle({ agent_code: entry.agent_code, stage: entry.stage });
      if (fromCode) return fromCode;
    }
    return resolveTitle ? resolveTitle({ stage: entry.stage }) : null;
  }

  var AGENT_STATUS_LABELS = {
    done: "Готово",
    working: "Работает",
    waiting: "Ждёт людей",
    stalled: "Не отвечает",
    stopped: "Не отвечает",
  };

  function agentRowStateLabel(status) {
    return AGENT_STATUS_LABELS[status] || "Работает";
  }

  function humanStateLabel(opts) {
    opts = opts || {};
    if (opts.decision) {
      var dl = DECISION_LABELS[opts.decision] || opts.decision;
      return opts.when ? dl + " · " + opts.when : dl;
    }
    if (opts.mine) return "Ход за вами";
    if (opts.pending) return "Ждём";
    return opts.label || "Ждём";
  }

  /**
   * @typedef {{ kind: 'agent'|'human', name: string, role: string, what: string, state: string, mine?: boolean }} WhoRow
   */

  /**
   * @param {{ phase: 'current'|'done'|'future', rows: WhoRow[], answeredCount?: number, noHumanNeeded?: boolean, emptyHint?: string }} input
   */
  function buildWhoDoesWhat(input) {
    input = input || {};
    var phase = input.phase || "current";
    var rows = input.rows || [];
    var answered = input.answeredCount || 0;
    if (input.noHumanNeeded && phase !== "done") {
      return {
        title: "Кто что делает",
        rows: rows,
        footer: "Человек на этом этапе не нужен, агент работает сам",
        answeredNote: answered > 0 ? "Уже ответили: " + answered : null,
      };
    }
    var footer = null;
    if (phase === "done") footer = rows.length ? null : input.emptyHint || "Итог этапа записан в ходе работы.";
    if (phase === "current" && answered > 0) footer = "Уже ответили: " + answered;
    return { title: phase === "done" ? "Итог этапа" : "Кто что делает", rows: rows, footer: footer, answeredNote: null };
  }

  function formatStageTimeLine(ctx) {
    if (!ctx || ctx.skipped) return "";
    if (ctx.isFuture) {
      return "Впереди · норма " + (ctx.normLabel || "—") + " на " + (ctx.groupLabel || "");
    }
    if (ctx.noTimestamps) return "Пройден без отдельной отметки";
    var dur = formatDurationHuman(ctx.durationMs);
    var running = ctx.isCurrent ? "Идёт " + dur : "Длился " + dur;
    var normPart = "норма " + (ctx.normLabel || "—");
    if (ctx.overNorm) return running + " · " + normPart + ", превышена";
    return running + " · " + normPart;
  }

  function buildPanelContext(input) {
    var step = input.step;
    var codes = stageCodesForScaleStep(step);
    var nowMs = input.nowMs != null ? input.nowMs : Date.now();
    var segments = buildHistorySegments(input.stage_history, input.closed_at, nowMs);
    var skipped = isBranchSkipped(step);
    var isFuture = step.state === "pending";
    var isCurrent = step.state === "current";
    var isBranch = step.kind === "branch";
    var visitCodes = isBranch ? [] : [step.code];
    var visits = isBranch ? [] : visitEntries(input.stage_history, visitCodes);
    var last = isBranch
      ? (firstBranchOpenedAt(input.stage_history, step) || lastVisit(input.stage_history, codes))
      : lastVisit(input.stage_history, visitCodes);
    var visitCount = visits.length;
    var durationMs = sumDurationForStageCodes(segments, codes);
    var kind = slaKindForScaleStep(step);
    var groupSpent = sumDurationForSlaKind(segments, kind);
    var normMs = normMsForKind(kind, input.sla_norms);
    var overNorm = normMs > 0 && groupSpent > normMs;
    var agentTitle = resolveHistoryAgent(last, input.resolveAgentTitle);
    if (!agentTitle && step.agent_title) agentTitle = step.agent_title;
    if (!agentTitle && input.resolveAgentTitle) agentTitle = input.resolveAgentTitle({ stage: step.code });
    var agentLog = !skipped && !isFuture ? findLastAgentLog(input.events, segments, codes) : null;
    var timelineItems = input.timelineItems || [];
    var keyFn = input.timelineItemKey || function () { return ""; };
    var packedRows = input.timelinePackedRows;
    var recordKeys = packedRows
      ? packedTimelineKeysInStage(packedRows, segments, codes)
      : timelineKeysInStage(timelineItems, segments, codes, keyFn);
    var recordCount = skipped ? 0 : recordKeys.length;
    var approvals = approvalsForStage(input.approvals, codes);
    var noTimestamps = !isBranch && step.state === "done" && visits.length === 0;
    return {
      step: step,
      skipped: skipped,
      isFuture: isFuture,
      isCurrent: isCurrent,
      noTimestamps: noTimestamps,
      visitCount: visitCount,
      lastReached: last,
      branchOpened: step.kind === "branch" ? firstBranchOpenedAt(input.stage_history, step) : null,
      durationMs: durationMs,
      agentTitle: agentTitle,
      slaKind: kind,
      normMs: normMs,
      normLabel: normLabelForKind(kind, input.sla_norms),
      groupLabel: groupLabelForKind(kind),
      groupSpentMs: groupSpent,
      overNorm: overNorm,
      agentLog: agentLog,
      recordCount: recordCount,
      recordKeys: recordKeys,
      approvals: approvals,
      branchRows: step.kind === "branch" ? branchSubRows(step, input.stage_history, segments) : [],
      segments: segments,
      stageCodes: codes,
    };
  }

  var api = {
    SLA_GROUPS: SLA_GROUPS,
    STAGE_DESCRIPTIONS: STAGE_DESCRIPTIONS,
    slaKindForStageCode: slaKindForStageCode,
    stageCodesForScaleStep: stageCodesForScaleStep,
    buildHistorySegments: buildHistorySegments,
    sumDurationForStageCodes: sumDurationForStageCodes,
    sumDurationForSlaKind: sumDurationForSlaKind,
    normMsForKind: normMsForKind,
    visitEntries: visitEntries,
    lastVisit: lastVisit,
    approvalBadgeState: approvalBadgeState,
    approvalsForStage: approvalsForStage,
    findLastAgentLog: findLastAgentLog,
    countWorkItemsInStage: countWorkItemsInStage,
    timelineKeysInStage: timelineKeysInStage,
    msInStageWindow: msInStageWindow,
    formatDurationHuman: formatDurationHuman,
    pluralVisitsRu: pluralVisitsRu,
    stageSubTitle: stageSubTitle,
    packedTimelineKeysInStage: packedTimelineKeysInStage,
    resolveHistoryAgent: resolveHistoryAgent,
    branchAriaName: branchAriaName,
    panelStateLabel: panelStateLabel,
    isBranchSkipped: isBranchSkipped,
    branchWasOpened: branchWasOpened,
    panelHeading: panelHeading,
    stageDescriptionKey: stageDescriptionKey,
    stepAriaLabel: stepAriaLabel,
    approvalIconHtml: approvalIconHtml,
    buildPanelContext: buildPanelContext,
    approverLine: approverLine,
    slaKindForScaleStep: slaKindForScaleStep,
    agentRowStateLabel: agentRowStateLabel,
    humanStateLabel: humanStateLabel,
    buildWhoDoesWhat: buildWhoDoesWhat,
    formatStageTimeLine: formatStageTimeLine,
  };

  global.OrkClaimStageUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);