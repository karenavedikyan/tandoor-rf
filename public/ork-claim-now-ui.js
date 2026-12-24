(function (global) {
  "use strict";

  var STAGE_MAIN_SHORT = {
    P1: "Приём",
    P2: "Классификация",
    P3: "Проверка",
    P4: "Решение",
    P5: "Исполнение",
    P6: "Контроль сроков",
    P7: "Закрытие",
  };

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

  var MAIN_CODES = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"];

  function dotSentence(text) {
    var x = String(text || "").replace(/[.\s]+$/, "").trim();
    if (!x) return "";
    return /[?!]$/.test(x) ? x : x + ".";
  }

  function parseMs(v) {
    if (!v) return NaN;
    return new Date(v).getTime();
  }

  function stageSubTitle(code) {
    return STAGE_SUB_SHORT[code] || code || "";
  }

  function findCurrentScaleStep(scale, stageCode) {
    if (!scale || !scale.length) return null;
    var onBranch = stageCode && (stageCode.charAt(0) === "M" || stageCode.charAt(0) === "F");
    for (var i = 0; i < scale.length; i++) {
      var s = scale[i];
      if (s.state === "current") return s;
      if (onBranch && s.kind === "branch" && s.branch && s.branch.current_sub) return s;
    }
    if (stageCode) {
      for (var j = 0; j < scale.length; j++) {
        if (scale[j].code === stageCode) return scale[j];
      }
    }
    return null;
  }

  function mainStepIndex(code) {
    var idx = MAIN_CODES.indexOf(code);
    return idx >= 0 ? idx + 1 : 0;
  }

  function branchStepIndex(code) {
    if (!code || code.length < 2) return 0;
    var n = parseInt(code.slice(1), 10);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * @param {Array<{code:string,kind?:string,branch?:{variant:string,current_sub:string|null,sub_codes?:string[]}}>} scale
   * @param {string|null} stageCode
   * @returns {string|null}
   */
  function buildNowSectionTitle(scale, stageCode) {
    var line = buildStageLine(scale, stageCode);
    if (!line) return "Сейчас";
    var main = line.match(/Этап (\d+) из 7 · (.+)/);
    if (main) return "Сейчас · Этап " + main[1] + " из 7 · " + main[2];
    var branch = line.match(/(Механика|Фабрика) · шаг (\d+) из 5 · (.+)/);
    if (branch) return "Сейчас · " + branch[1] + " · шаг " + branch[2] + " из 5 · " + branch[3];
    return "Сейчас · " + line;
  }

  function buildStageLine(scale, stageCode) {
    if (!scale || !scale.length || !stageCode) return null;
    if (stageCode.charAt(0) === "M" || stageCode.charAt(0) === "F") {
      var branchName = stageCode.charAt(0) === "M" ? "Механика" : "Фабрика";
      var subN = branchStepIndex(stageCode);
      var subTitle = stageSubTitle(stageCode);
      return branchName + " · шаг " + subN + " из 5 · " + subTitle;
    }
    var step = findCurrentScaleStep(scale, stageCode);
    var mainCode = step && step.kind === "branch" && step.branch && step.branch.current_sub
      ? step.branch.current_sub
      : stageCode;
    if (mainCode.charAt(0) === "M" || mainCode.charAt(0) === "F") {
      return buildStageLine(scale, mainCode);
    }
    var n = mainStepIndex(mainCode);
    if (!n) return null;
    var short = STAGE_MAIN_SHORT[mainCode] || (step && step.title) || mainCode;
    return "Этап " + n + " из 7 · " + short;
  }

  function shouldOmitStageLine(input) {
    var lc = input.lifecycleMode;
    if (lc === "archived" || lc === "deleted") return true;
    var claim = input.claim || {};
    if (claim.closed_at || input.closedAt) return true;
    return false;
  }

  function shouldShowClaimDueHead(lifecycleMode, closedAt) {
    if (lifecycleMode === "archived" || lifecycleMode === "deleted") return true;
    if (closedAt) return false;
    return true;
  }

  function formatClaimPageTitle(claimNo, clientName) {
    var base = "№" + String(claimNo || "");
    var client = String(clientName || "").trim();
    return client ? base + " · " + client : base;
  }

  function mskDateParts(ms) {
    var d = new Date(ms);
    var msk = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    return { day: msk.toDateString(), date: msk };
  }

  /**
   * @param {{ due?: string|null, slaState?: string, lifecycleMode?: string, closed?: boolean, nowMs?: number }} input
   * @returns {{ variant: "empty"|"chip"|"due", full?: string, short?: string, badge?: string, tone?: string, chipKind?: string }}
   */
  function buildClaimDueHeadLabels(input) {
    input = input || {};
    var lifecycleMode = input.lifecycleMode || "active";
    var closed = Boolean(input.closed);
    var nowMs = typeof input.nowMs === "number" ? input.nowMs : Date.now();
    if (lifecycleMode === "archived") return { variant: "chip", full: "Архив", short: "Архив", chipKind: "muted" };
    if (lifecycleMode === "deleted") return { variant: "chip", full: "Удалена", short: "Удалена", chipKind: "danger" };
    if (closed) return { variant: "empty" };
    var due = input.due;
    if (!due) return { variant: "due", full: "Срок не задан", short: "Без срока", tone: "neutral" };
    var d = new Date(due);
    if (isNaN(d.getTime())) {
      var raw = String(due);
      return { variant: "due", full: raw, short: raw, tone: "neutral" };
    }
    var slaState = input.slaState;
    var over = slaState === "overdue" || d.getTime() < nowMs;
    var hm = d.toLocaleString("ru-RU", {
      timeZone: "Europe/Moscow",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    if (over) {
      var overdueDays = Math.max(1, Math.ceil((nowMs - d.getTime()) / 86400000));
      return {
        variant: "due",
        full: "Просрочено на " + overdueDays + " дн",
        short: "\u2212" + overdueDays + " дн",
        badge: "Просрочено",
        tone: "overdue",
      };
    }
    var warn = slaState === "warn";
    var left = d.getTime() - nowMs;
    if ((warn || slaState === "ok") && left > 0 && left < 48 * 3600000) {
      var hrs = Math.max(1, Math.ceil(left / 3600000));
      if (hrs < 24) {
        return {
          variant: "due",
          full: "Осталось " + hrs + " ч",
          short: hrs + " ч",
          tone: "warn",
        };
      }
      var days = Math.ceil(hrs / 24);
      return {
        variant: "due",
        full: "Осталось " + days + " дн",
        short: days + " дн",
        tone: "warn",
      };
    }
    var nowParts = mskDateParts(nowMs);
    var dueParts = mskDateParts(d.getTime());
    if (dueParts.day === nowParts.day) {
      return { variant: "due", full: hm, short: "Сегодня", tone: "ok" };
    }
    var dayOnly = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
    return { variant: "due", full: hm, short: dayOnly, tone: "ok" };
  }

  function trimTrailingDots(text) {
    return String(text || "").trim().replace(/\.+$/, "");
  }

  function lifecycleStamp(prefix, day, personName) {
    if (!day) return prefix ? dotSentence(prefix) : null;
    if (!personName) return prefix + day + ".";
    return prefix + day + ", " + trimTrailingDots(personName) + ".";
  }

  function closedWhatLine(closedDay, outcome) {
    var parts = [];
    if (closedDay) parts.push("Закрыта " + closedDay);
    if (outcome) parts.push(trimTrailingDots(outcome));
    if (!parts.length) return null;
    if (parts.length === 1) return dotSentence(parts[0]);
    return parts[0] + ". " + parts[1] + ".";
  }

  function hasPendingDraftForViewer(input) {
    var d = input.pendingDraftAction;
    return Boolean(d && input.canEditClaimActions && !d.linked_approval_id);
  }

  function expertTurnForViewer(input) {
    var ex = input.openExpertRequest;
    if (!ex || ex.closed_at) return false;
    return ex.expert_user_id === input.viewerUserId;
  }

  function textNeedsClamp(text, threshold) {
    var s = String(text || "");
    var lim = typeof threshold === "number" ? threshold : 110;
    return s.length > lim;
  }

  function daysBetween(fromMs, toMs) {
    return Math.max(0, Math.ceil((toMs - fromMs) / 86400000));
  }

  function firstNameFromList(label) {
    if (!label) return "";
    return String(label).split(",")[0].trim();
  }

  /**
   * @returns {{
   *   state: string,
   *   accent: boolean,
   *   icon: string,
   *   headline: string,
   *   headlineHint: string|null,
   *   whatLine: string|null,
   *   noteLine: string|null,
   *   idleNote: boolean,
   *   stageLine: string|null,
   *   showRestore: boolean,
   * }}
   */
  function resolveNowPresentation(input) {
    input = input || {};
    var lc = input.lifecycleMode || "active";
    var banner = input.lifecycleBanner || {};
    var ml = input.manualLead || {};
    var wait = input.waitingOn || {};
    var claim = input.claim || {};
    var stageLine = shouldOmitStageLine(input) ? null : buildStageLine(input.stageScale, claim.stage || null);

    function base(extra) {
      return Object.assign(
        {
          state: "idle",
          accent: false,
          icon: "bot",
          headline: "",
          headlineHint: null,
          whatLine: null,
          noteLine: null,
          idleNote: false,
          stageLine: stageLine,
          showRestore: false,
        },
        extra || {},
      );
    }

    if (lc === "deleted") {
      var purgeMs = banner.at ? parseMs(banner.at) + 30 * 86400000 : NaN;
      var purgeDay = Number.isFinite(purgeMs) ? input.formatDayShort(new Date(purgeMs).toISOString()) : "";
      var delDay = banner.at ? input.formatDayShort(banner.at) : "";
      var delHm = banner.at ? input.formatTimeShort(banner.at) : "";
      var leftDays = banner.at ? daysBetween(Date.now(), parseMs(banner.at) + 30 * 86400000) : 0;
      return base({
        state: "deleted",
        icon: "trash",
        headline: "Рекламация удалена",
        whatLine: (function () {
          var base = "Удалена " + delDay + (delHm ? " в " + delHm : "");
          if (!banner.by) return base + ".";
          return base + ", " + trimTrailingDots(banner.by) + ".";
        })(),
        noteLine: purgeDay ? "Удалится окончательно " + purgeDay + ", через " + leftDays + " дн." : null,
        showRestore: Boolean(input.canManageDeleted),
      });
    }

    if (lc === "archived") {
      var archDay = banner.at ? input.formatDayShort(banner.at) : "";
      return base({
        state: "archived",
        icon: "archive",
        headline: "Рекламация в архиве",
        whatLine: archDay
          ? banner.by
            ? "В архиве с " + archDay + ", " + trimTrailingDots(banner.by) + "."
            : "В архиве с " + archDay + "."
          : null,
        noteLine: "Только для просмотра.",
        showRestore: Boolean(input.canArchive),
      });
    }

    if (claim.closed_at) {
      var closedDay = input.formatDayShort(claim.closed_at);
      var outcome = input.closeOutcome || "";
      return base({
        state: "closed",
        icon: "check",
        headline: "Рекламация закрыта",
        whatLine: closedWhatLine(closedDay, outcome),
        noteLine: null,
      });
    }

    if (expertTurnForViewer(input)) {
      return base({
        state: "your_turn_expert",
        accent: true,
        icon: "hand",
        headline: "Ход за вами",
        headlineHint: "ответить на запрос ОРК",
        whatLine: "Ответьте на запрос ОРК.",
      });
    }

    var aq = input.agentQuestion;
    if (aq && aq.status === "open" && aq.can_answer) {
      var clientText = aq.kind === "client_text";
      // Админ может ответить за другого: показываем, на ком вопрос.
      if (aq.is_addressee === false && aq.addressee && aq.addressee.name) {
        var waitName = trimTrailingDots(aq.addressee.name);
        return base({
          state: clientText ? "your_turn_client_text" : "your_turn_agent_question",
          icon: "hourglass",
          headline: "Ждём ответа: " + waitName,
          headlineHint: "ждём ответа: " + waitName,
          whatLine: null,
        });
      }
      return base({
        state: clientText ? "your_turn_client_text" : "your_turn_agent_question",
        accent: true,
        icon: "hand",
        headline: "Ход за вами",
        headlineHint: clientText ? "выбрать текст для клиента" : "ответить на вопрос агента",
        whatLine: clientText ? "Выберите текст для клиента." : "Ответьте на вопрос агента.",
      });
    }

    if (hasPendingDraftForViewer(input)) {
      var d = input.pendingDraftAction;
      var draftLabel = input.draftLabelForKind(d.kind) || d.kind || "Черновик";
      return base({
        state: "your_turn_draft",
        accent: true,
        icon: "hand",
        headline: "Ход за вами",
        headlineHint: "согласовать черновик «" + draftLabel + "»",
        whatLine: "Согласуйте черновик «" + draftLabel + "».",
      });
    }

    if (input.mineApprovalsCount > 0) {
      return base({
        state: "your_turn_approval",
        accent: true,
        icon: "hand",
        headline: "Ход за вами",
        headlineHint: "принять решение по согласованию",
        whatLine: "Примите решение по согласованию.",
      });
    }

    var ex = input.openExpertRequest;
    if (ex && !ex.closed_at && ex.expert_user_id !== input.viewerUserId) {
      var exName = ex.expert_name || "эксперт";
      return base({
        state: "wait_expert",
        icon: "hourglass",
        headline: "Ждём: " + exName,
        whatLine: "Эксперт. Нужно ответить на запрос ОРК.",
        idleNote: true,
      });
    }

    if (wait.kind === "client") {
      var since = wait.due_at ? input.formatDayShort(wait.due_at) + " " + input.formatTimeShort(wait.due_at) : "";
      return base({
        state: "wait_client",
        icon: "hourglass",
        headline: "Ждём: клиент",
        whatLine: wait.note || null,
        noteLine: since
          ? "Письмо отправлено " + since.trim() + ". Когда клиент ответит, агент заполнит данные и продолжит"
          : "Когда клиент ответит, агент заполнит данные и продолжит",
        idleNote: true,
      });
    }

    if (wait.kind === "approval" && wait.label) {
      var who = firstNameFromList(wait.label);
      return base({
        state: "wait_approval",
        icon: "hourglass",
        headline: "Ждём: " + who,
        whatLine: "Ждём согласования.",
        idleNote: true,
      });
    }

    if (wait.kind === "agent_question" && wait.label) {
      var aqWait = input.agentQuestion;
      if (!(aqWait && aqWait.status === "open" && aqWait.can_answer)) {
        var addr = firstNameFromList(wait.label);
        return base({
          state: "wait_agent_question",
          icon: "hourglass",
          headline: "Ждём: " + addr,
          whatLine: null,
          noteLine: "От вас ничего не требуется.",
          idleNote: false,
        });
      }
    }

    if (aq && aq.status === "answered") {
      return base({
        state: "agent_question_answered",
        icon: "bot",
        headline: "Работает агент",
        whatLine: null,
        idleNote: false,
      });
    }

    if (ml.failure_agent_lead && lc === "active") {
      var agentName = claim.agent_title || "Агент";
      var st = ml.agent_stopped_stage || claim.stage_name || claim.stage || "—";
      return base({
        state: "agent_stalled",
        icon: "alert",
        headline: "Агент не отвечает",
        whatLine: dotSentence(agentName + " остановился на этом этапе"),
      });
    }

    if (ml.active) {
      var selfLead = input.viewerUserId && ml.manual_user_id && ml.manual_user_id === input.viewerUserId;
      if (selfLead) {
        return base({
          state: "manual_self",
          icon: "hand",
          headline: "Вы ведёте вручную",
          whatLine: null,
        });
      }
      var leadName = ml.executor_label || ml.manual_user_name || claim.responsible_name || "—";
      return base({
        state: "manual_other",
        icon: "hand",
        headline: "Ведёт вручную: " + leadName,
        whatLine: null,
      });
    }

    if (wait.kind === "agent" && wait.label) {
      var status = ml.status_label || claim.status_label || "в работе";
      return base({
        state: "agent",
        icon: "bot",
        headline: "Работает агент",
        whatLine: dotSentence("Агент «" + wait.label + "»: " + status),
        idleNote: true,
      });
    }

    return base({
      state: "idle",
      icon: "bot",
      headline: "Работает агент",
      whatLine: wait.label ? dotSentence("Агент «" + wait.label + "»") : null,
      idleNote: true,
    });
  }

  function buildAlsoWaitingLabels(input) {
    input = input || {};
    var list = [];
    var wait = input.waitingOn || {};
    var ex = input.openExpertRequest;
    var pres = resolveNowPresentation(input);
    if (pres.state === "wait_expert" || pres.state === "your_turn_expert") {
      /* primary already expert */
    } else if (ex && !ex.closed_at && pres.state !== "wait_expert") {
      list.push((ex.expert_name || "Эксперт") + " · ответ эксперта");
    }
    if (wait.kind === "approval" && wait.label) {
      list = list.concat(approvalWaitingAlsoNames(wait.label, pres.state === "wait_approval"));
    }
    var aq = input.agentQuestion;
    if (
      wait.kind === "agent_question" &&
      wait.label &&
      pres.state !== "wait_agent_question" &&
      pres.state !== "your_turn_agent_question" &&
      pres.state !== "your_turn_client_text"
    ) {
      var name = firstNameFromList(wait.label);
      if (name) list.push(name + " · вопрос агента");
    } else if (
      aq &&
      aq.status === "open" &&
      aq.addressee &&
      aq.addressee.name &&
      pres.state !== "wait_agent_question" &&
      pres.state !== "your_turn_agent_question" &&
      pres.state !== "your_turn_client_text"
    ) {
      list.push(trimTrailingDots(aq.addressee.name) + " · вопрос агента");
    }
    return list;
  }

  function approvalWaitingAlsoNames(label, skipFirst) {
    if (!label) return [];
    var names = String(label)
      .split(",")
      .map(function (x) { return x.trim(); })
      .filter(Boolean);
    if (skipFirst && names.length) names = names.slice(1);
    return names.map(function (name) { return name + " · согласование"; });
  }

  var NEXT_BY_STAGE = {
    P1: "классификация, Координатор определит направление и тип",
    P2: "проверка у эксперта по направлению",
    P3: "решение по претензии; ветка M или F открывается, только если без неё решить нельзя",
    P4: "исполнение: ответ клиенту и задача менеджеру",
    P5: "контроль сроков исполнения",
    P6: "закрытие претензии",
    P7: "рекламация закрывается",
    M: "после ветки механики решение по претензии",
    F: "после ответа фабрики решение по претензии",
  };

  function nextStageTableKey(stage) {
    var code = String(stage || "");
    if (/^P[1-7]$/.test(code)) return code;
    if (/^M[1-5]$/.test(code)) return "M";
    if (/^F[1-5]$/.test(code)) return "F";
    return "";
  }

  function capitalizeFirstChar(text) {
    var s = String(text || "").trim();
    if (!s) return "";
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function stageNextTableText(input) {
    var key = nextStageTableKey((input.claim || {}).stage);
    return key ? NEXT_BY_STAGE[key] || "" : "";
  }

  function collapseWhitespace(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function truncateAnswerNote(text, maxLen) {
    var s = collapseWhitespace(text);
    var lim = typeof maxLen === "number" ? maxLen : 160;
    if (s.length <= lim) return s;
    var cut = s.slice(0, lim);
    var sp = cut.lastIndexOf(" ");
    if (sp > 0) cut = cut.slice(0, sp);
    return cut + "\u2026";
  }

  function headlineWithoutPrefix(headline, prefix) {
    var h = String(headline || "");
    if (h.indexOf(prefix) === 0) return h.slice(prefix.length).trim();
    return h;
  }

  function filterSummaryDetailLines(detailLines, what, notes) {
    var out = [];
    var seen = {};
    var whatStr = String(what || "");
    (detailLines || []).forEach(function (line) {
      var s = String(line || "").trim();
      if (!s || seen[s]) return;
      if (whatStr.indexOf(s) >= 0) return;
      for (var i = 0; i < notes.length; i++) {
        if (notes[i].indexOf(s) >= 0 || s.indexOf(notes[i]) >= 0) return;
      }
      seen[s] = true;
      out.push(s);
    });
    return out;
  }

  function buildNextLine(input, pres) {
    input = input || {};
    pres = pres || {};
    var state = pres.state;

    if (state === "closed") return "Работа по рекламации завершена.";
    if (state === "archived") return "Только для просмотра.";
    if (state === "deleted") return pres.noteLine || "";

    var aq = input.agentQuestion;
    if (aq && aq.status === "open") {
      if (aq.kind === "client_text") {
        return "Клиент увидит текст в ЛК, агент запишет его в задачу Б24 и продолжит этап.";
      }
      var tableRaw = stageNextTableText(input);
      var lead = "Агент получит ответ и продолжит этап.";
      if (!tableRaw) return lead;
      var thenText = tableRaw.trim();
      if (!/[.!?]$/.test(thenText)) thenText += ".";
      return lead + " Затем: " + thenText;
    }

    var tableRaw = stageNextTableText(input);
    if (!tableRaw) return "";
    return dotSentence(capitalizeFirstChar(tableRaw));
  }

  function buildNowSummary(input, pres, opts) {
    input = input || {};
    pres = pres || {};
    opts = opts || {};
    var claim = input.claim || {};
    var aq = input.agentQuestion;
    var ex = input.openExpertRequest;
    var wait = input.waitingOn || {};
    var notes = [];
    var whoLabel = "Кого ждём";
    var who = "";
    var tone = "calm";
    var whatLabel = "Что происходит";
    var what = pres.whatLine || "";
    var icon = pres.icon || "bot";
    var state = pres.state;

    function pushNothingRequired() {
      notes.push("От вас ничего не требуется.");
    }

    function applyMineYourTurn() {
      whoLabel = "Кого ждём";
      who = "Вас";
      tone = "mine";
      whatLabel = "Что нужно сделать";
      what = pres.whatLine || "";
    }

    if (
      state === "your_turn_expert" ||
      state === "your_turn_draft" ||
      state === "your_turn_approval"
    ) {
      applyMineYourTurn();
    } else if (state === "your_turn_agent_question" || state === "your_turn_client_text") {
      if (aq && aq.is_addressee === false) {
        who = trimTrailingDots((aq.addressee && aq.addressee.name) || "");
        tone = "wait";
        var clientTextKind = state === "your_turn_client_text" || aq.kind === "client_text";
        if (opts.answerSelf) {
          whatLabel = "Что происходит";
          what = "Вы отвечаете сами. У сотрудника вопрос закроется.";
        } else {
          whatLabel = "Чего ждём";
          what = clientTextKind
            ? "Нужно выбрать текст для клиента."
            : "Нужно ответить на вопрос агента.";
          if (aq.created_at && input.formatTimeShort) {
            what += " Ждём с " + input.formatTimeShort(aq.created_at) + ".";
          }
          pushNothingRequired();
        }
      } else {
        applyMineYourTurn();
      }
    } else if (state === "wait_agent_question") {
      who = firstNameFromList(wait.label);
      tone = "wait";
      whatLabel = "Чего ждём";
      var waitClientText = aq && aq.kind === "client_text";
      what = waitClientText
        ? "Нужно выбрать текст для клиента."
        : "Нужно ответить на вопрос агента.";
      if (aq && aq.created_at && input.formatTimeShort) {
        what += " Ждём с " + input.formatTimeShort(aq.created_at) + ".";
      }
      pushNothingRequired();
    } else if (state === "wait_expert") {
      who = headlineWithoutPrefix(pres.headline, "Ждём: ");
      tone = "wait";
      whatLabel = "Чего ждём";
      what = pres.whatLine || "";
      if (ex && ex.requested_at && input.formatTimeShort) {
        what = (what ? what + " " : "") + "Ждём с " + input.formatTimeShort(ex.requested_at) + ".";
      }
      pushNothingRequired();
    } else if (state === "wait_approval") {
      who = headlineWithoutPrefix(pres.headline, "Ждём: ");
      tone = "wait";
      whatLabel = "Чего ждём";
      what = "Ждём согласования.";
      pushNothingRequired();
    } else if (state === "wait_client") {
      who = "Клиента";
      tone = "wait";
      whatLabel = "Чего ждём";
      what = pres.whatLine || "Ждём ответа клиента.";
      if (pres.noteLine) notes.push(pres.noteLine);
      pushNothingRequired();
    } else if (state === "agent" || state === "idle") {
      who = "Агента";
      tone = "agent";
      what = pres.whatLine || "Агент работает над этапом.";
      pushNothingRequired();
    } else if (state === "agent_question_answered") {
      who = "Агента";
      tone = "agent";
      what = "Агент получил ответ и продолжает этап.";
      if (aq && aq.answer_text) {
        notes.push("Ответ: " + truncateAnswerNote(aq.answer_text));
      }
    } else if (state === "agent_stalled") {
      whoLabel = "Состояние";
      who = "Агент не отвечает";
      tone = "bad";
      what = pres.whatLine || "";
    } else if (state === "manual_self") {
      whoLabel = "Состояние";
      who = "Вы ведёте вручную";
      tone = "calm";
      what = claim.status_label ? dotSentence(claim.status_label) : "";
    } else if (state === "manual_other") {
      whoLabel = "Ведёт вручную";
      who = headlineWithoutPrefix(pres.headline, "Ведёт вручную: ");
      tone = "calm";
      what = claim.status_label ? dotSentence(claim.status_label) : "";
    } else if (state === "closed") {
      whoLabel = "Состояние";
      who = "Рекламация закрыта";
      tone = "calm";
      whatLabel = "Итог";
      what = pres.whatLine || "";
    } else if (state === "archived") {
      whoLabel = "Состояние";
      who = "Рекламация в архиве";
      tone = "calm";
      what = pres.whatLine || "";
    } else if (state === "deleted") {
      whoLabel = "Состояние";
      who = "Рекламация удалена";
      tone = "calm";
      what = pres.whatLine || "";
    } else {
      whoLabel = "Состояние";
      who = pres.headline || "";
      tone = "calm";
      what = pres.whatLine || "";
    }

    var next = buildNextLine(input, pres);
    var details = filterSummaryDetailLines(opts.detailLines, what, notes);
    var actionTitle = tone === "mine" ? "Ваше действие" : "Что можно сделать";

    return {
      whoLabel: whoLabel,
      who: who,
      tone: tone,
      icon: icon,
      whatLabel: whatLabel,
      what: what,
      notes: notes,
      details: details,
      next: next,
      actionTitle: actionTitle,
    };
  }

  function actionCardMode(parts) {
    parts = parts || {};
    var buttons = parts.buttons;
    var count = Array.isArray(buttons) ? buttons.length : typeof buttons === "number" ? buttons : 0;
    if (parts.hasFields) return "card";
    if (count >= 2) return "card";
    if (count === 1 && parts.hasQuote) return "card";
    if (count === 1) return "inline";
    return "none";
  }

  var api = {
    STAGE_MAIN_SHORT: STAGE_MAIN_SHORT,
    STAGE_SUB_SHORT: STAGE_SUB_SHORT,
    buildStageLine: buildStageLine,
    buildNowSectionTitle: buildNowSectionTitle,
    resolveNowPresentation: resolveNowPresentation,
    textNeedsClamp: textNeedsClamp,
    dotSentence: dotSentence,
    buildAlsoWaitingLabels: buildAlsoWaitingLabels,
    hasPendingDraftForViewer: hasPendingDraftForViewer,
    expertTurnForViewer: expertTurnForViewer,
    stageSubTitle: stageSubTitle,
    shouldOmitStageLine: shouldOmitStageLine,
    shouldShowClaimDueHead: shouldShowClaimDueHead,
    formatClaimPageTitle: formatClaimPageTitle,
    buildClaimDueHeadLabels: buildClaimDueHeadLabels,
    approvalWaitingAlsoNames: approvalWaitingAlsoNames,
    closedWhatLine: closedWhatLine,
    NEXT_BY_STAGE: NEXT_BY_STAGE,
    buildNextLine: buildNextLine,
    buildNowSummary: buildNowSummary,
    actionCardMode: actionCardMode,
  };

  global.OrkClaimNowUi = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);