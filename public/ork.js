(function () {
  "use strict";

  // Minimal MVP screens for "Рекламации". The final UX is agreed in the prototype first.
  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var view = document.body.getAttribute("data-ork-view");
  var stateEl = document.getElementById("ork-state");
  var appEl = document.getElementById("ork-app");

  var DRAFT_LABELS = {
    client_reply: "Ответ клиенту",
    factory_request: "Запрос на фабрику",
    warehouse_request: "Запрос складу / логистике",
    manager_task: "Задача менеджеру",
  };
  var DECISION_LABELS = { ok: "Согласовано", no: "Отказ", edit: "На правку" };
  var REASON_LABELS = {
    requested: "по запросу агента",
    threshold: "сумма выше порога",
    top_key: "ТОП/ключевой клиент",
    repeat: "повторная претензия",
    stage: "этап требует РОП",
  };
  var CATEGORY_LABELS = { VH: "ВХ", MK: "МК", HW: "Фурнитура", NP: "НП", SRV: "Доставка и установка" };
  var APPROVAL_CATEGORY_CODES = ["VH", "MK", "NP", "HW", "SRV"];
  var claimApprovalsTab = "requests";
  var claimApprovalRouteCache = null;
  var claimRoutePicker = null;
  var claimRouteRowFeedback = null;
  var claimStageRoutePicker = null;
  var claimStageRouteRowFeedback = null;
  var claimHandoffAssigneesCache = null;
  var settingsCategoryOpen = {};
  var TYPE_LABELS = { defect: "брак", mechanical: "механика", unclear: "неясно" };

  function esc(v) {
    return shell.escapeHtml(v === null || v === undefined ? "" : String(v));
  }

  /** HTML escape for read-only claim-card text; keeps surname + initials on one line. */
  function escDisp(v) {
    var s = v === null || v === undefined ? "" : String(v);
    var pn = window.OrkPersonNameDisplay;
    if (pn && typeof pn.gluePersonNamesInDisplayText === "function") {
      s = pn.gluePersonNamesInDisplayText(s);
    }
    return esc(s);
  }

  function escLink(v, opts) {
    var tl = window.OrkTextLinks;
    if (tl && typeof tl.linkifyDisplayText === "function") {
      return tl.linkifyDisplayText(v, esc, opts || null);
    }
    return esc(v);
  }

  function b24InTaskLabelHtml(c) {
    var tl = window.OrkTextLinks;
    if (tl && typeof tl.b24InTaskLabelHtml === "function") {
      return tl.b24InTaskLabelHtml(c && c.b24_url, esc);
    }
    return esc("В задаче Битрикс24");
  }

  function bindOrkTextLinkStop(root) {
    if (!root || root.dataset.orkTextLinkBound === "1") return;
    root.dataset.orkTextLinkBound = "1";
    root.addEventListener("click", function (ev) {
      var a = ev.target && ev.target.closest && ev.target.closest("a.ork-text-link");
      if (a) ev.stopPropagation();
    });
  }

  function claimIco(name, size) {
    var ui = window.OrkClaimIconsUi;
    return ui && ui.svg ? ui.svg(name, size) : "";
  }

  function orkActBtnInner(icon, label) {
    var ico = "";
    if (icon) {
      if (icon === "check") ico = claimIco("check", 16);
      else if (icon === "user-plus") ico = claimIco("user-plus", 16);
      else ico = '<span class="ork-act-btn-ico ork-act-btn-ico--' + icon + '" aria-hidden="true"></span>';
    }
    return '<span class="ork-act-btn__inner">' + ico + "<span>" + esc(label) + "</span></span>";
  }

  function fmtDate(v) {
    if (!v) return "—";
    var d = new Date(v);
    if (isNaN(d.getTime())) return esc(v);
    return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function fmtRub(v) {
    if (v === null || v === undefined || !(Number(v) > 0)) return "—";
    return Number(v).toLocaleString("ru-RU") + " ₽";
  }

  function waited(v) {
    var ms = Date.now() - new Date(v).getTime();
    if (!(ms > 0)) return "—";
    var h = Math.floor(ms / 3600000);
    if (h < 1) return Math.max(1, Math.floor(ms / 60000)) + " мин";
    if (h < 48) return h + " ч";
    return Math.floor(h / 24) + " дн";
  }

  function showState(title, text) {
    appEl.classList.add("clients-hidden");
    shell.setPanelMessage(stateEl, "error", title, text, "");
  }

  function request(path, options) {
    options = options || {};
    if (options.body === undefined && options.method && /^(POST|PUT|PATCH)$/i.test(options.method)) {
      options.body = {};
    }
    return api.apiRequest(path, options).then(function (r) {
      if (!r.response.ok) {
        var err = new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
        err.status = r.response.status;
        if (r.data && r.data.error && typeof r.data.error === "object" && r.data.error.code) err.code = r.data.error.code;
        throw err;
      }
      if (options.method && /^(POST|PUT|PATCH)$/i.test(options.method)) {
        window.dispatchEvent(new Event("tandoor:lk-bell-refresh"));
      }
      return r.data;
    });
  }

  function decide(approvalId, decision, comment, editedDraft) {
    var body = { decision: decision, comment: comment || "" };
    if (editedDraft !== null && editedDraft !== undefined) body.edited_draft_text = editedDraft;
    return request("/api/ork/approvals/" + encodeURIComponent(approvalId) + "/decision", { method: "POST", body: body });
  }

  /* ---------------------------------------------------------- decision UI */

  function metaLine(a) {
    var stageText = a.stage_name || a.stage_title || a.stage || "—";
    var stage = '<span title="' + esc(a.stage || "") + '">' + esc(stageText) + "</span>";
    var cat = esc(CATEGORY_LABELS[a.category] || a.category || "");
    var typ = esc(TYPE_LABELS[a.claim_type] || a.claim_type || "");
    var tags = [cat, typ].filter(Boolean).join(", ");
    return stage + " · №" + esc(a.claim_no) + " · " + esc(a.client_name || "—") + (tags ? " · " + tags : "") + " · " + fmtRub(a.amount);
  }

  function dueHtml(due) {
    if (!due) return '<span class="ork-muted">Срок не задан</span>';
    var d = new Date(due);
    if (isNaN(d.getTime())) return esc(String(due));
    var over = d.getTime() < Date.now();
    var msk = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    var nowMsk = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    var day = msk.toDateString();
    var today = nowMsk.toDateString();
    var tomorrow = new Date(nowMsk);
    tomorrow.setDate(tomorrow.getDate() + 1);
    var hm = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });
    var dayOnly = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
    var label = day === today ? "сегодня до " + hm : day === tomorrow.toDateString() ? "завтра до " + hm : dayOnly;
    return over ? '<span class="ork-overdue">Просрочено · до ' + hm + "</span>"
      : '<span class="ork-due' + (day === today || day === tomorrow.toDateString() ? " ork-due--soon" : "") + '">' + label + "</span>";
  }

  function claimDueHtml(due, slaState) {
    var icon = '<span class="ork-due-badge__icon" aria-hidden="true"></span>';
    if (!due) return '<span class="ork-due-badge ork-due-badge--neutral">' + icon + '<span>Срок не задан</span></span>';
    var d = new Date(due);
    if (isNaN(d.getTime())) return '<span class="ork-due-badge ork-due-badge--neutral">' + icon + esc(String(due)) + "</span>";
    var over = slaState === "overdue" || d.getTime() < Date.now();
    var warn = slaState === "warn";
    var msk = new Date(d.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    var nowMsk = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    var day = msk.toDateString();
    var today = nowMsk.toDateString();
    var tomorrow = new Date(nowMsk);
    tomorrow.setDate(tomorrow.getDate() + 1);
    var hm = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });
    var dayOnly = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
    var label = over ? "Просрочено · до " + hm
      : day === today ? "сегодня до " + hm : day === tomorrow.toDateString() ? "завтра до " + hm : dayOnly;
    var tone = over ? " ork-due-badge--overdue" : warn ? " ork-due-badge--warn" : day === today ? " ork-due-badge--today" : " ork-due-badge--neutral";
    return '<span class="ork-due-badge' + tone + '">' + icon + "<span>" + esc(label) + "</span></span>";
  }

  function fmtDayShort(v) {
    if (!v) return "";
    var d = new Date(v);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
  }

  var ROLE_LABELS = {
    ork_specialist: "Специалист ОРК", ork_head: "Специалист ОРК", ork_executor: "Специалист ОРК",
    rop: "РОП", sales_head: "РОП", director: "Директор", logistic: "Логист",
    regional_manager: "Региональный менеджер", manager: "Менеджер", client_manager: "Менеджер",
  };

  function decisionControls(a, withDraft) {
    var opts = a.options || ["ok", "no", "edit"];
    var draft = withDraft && a.draft_text !== null && a.draft_text !== undefined
      ? '<div class="ork-draft-box"><div class="ork-draft-box__head"><span>' +
        esc(DRAFT_LABELS[a.draft_kind] || "Ответ клиенту") +
        '</span><button type="button" class="pc-link" data-role="draft-edit">Изменить</button></div>' +
        '<div class="ork-draft-box__text" data-role="draft-preview">' + escLink(a.draft_text) + "</div>" +
        '<textarea class="ork-textarea clients-hidden" data-role="draft" rows="5">' + esc(a.draft_text) + "</textarea></div>"
      : "";
    return (
      '<div class="ork-decision" data-approval="' + esc(a.id) + '">' +
      draft +
      '<div class="ork-actions ork-actions--decision">' +
      (opts.indexOf("ok") >= 0
        ? '<button type="button" class="workspace-button workspace-button--primary" data-decision="ok">' +
          orkActBtnInner("check", "Ок") +
          "</button>"
        : "") +
      (opts.indexOf("edit") >= 0
        ? '<button type="button" class="workspace-button workspace-button--secondary" data-decision="edit">' +
          orkActBtnInner("pencil", "Правка") +
          "</button>"
        : "") +
      (opts.indexOf("no") >= 0 ? '<button type="button" class="workspace-button workspace-button--secondary" data-decision="no">Нет</button>' : "") +
      "</div>" +
      '<div class="ork-comment" hidden>' +
      '<textarea class="ork-textarea" data-role="comment" rows="2" placeholder="Текст правки или причина"></textarea>' +
      '<div class="ork-actions"><button type="button" class="workspace-button workspace-button--primary" data-role="send">Отправить</button>' +
      '<button type="button" class="pc-link" data-role="cancel">Отмена</button></div></div>' +
      '<p class="ork-status" role="status"></p>' +
      "</div>"
    );
  }

  function bindDecisions(root, onDone) {
    root.querySelectorAll(".ork-decision").forEach(function (box) {
      var id = box.getAttribute("data-approval");
      var commentBox = box.querySelector(".ork-comment");
      var status = box.querySelector(".ork-status");
      var draftEl = box.querySelector('[data-role="draft"]');
      var pending = null;
      function submit(decision, comment) {
        status.textContent = "Сохраняем…";
        box.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
        decide(id, decision, comment, draftEl ? draftEl.value : null)
          .then(function (res) {
            status.textContent = res && res.result === "partial" ? "Ваше «Ок» сохранено. Ждём второго согласующего." : "Решение сохранено и отправлено агенту.";
            if (onDone) onDone();
          })
          .catch(function (err) {
            status.textContent = err.message;
            box.querySelectorAll("button").forEach(function (b) { b.disabled = false; });
          });
      }
      box.querySelectorAll("[data-decision]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var d = btn.getAttribute("data-decision");
          if (d === "ok") return submit("ok", "");
          pending = d;
          commentBox.hidden = false;
          commentBox.querySelector("textarea").placeholder = d === "edit" ? "Текст правки (обязательно)" : "Причина отказа (можно пропустить)";
          commentBox.querySelector("textarea").focus();
        });
      });
      box.querySelector('[data-role="send"]').addEventListener("click", function () {
        var text = commentBox.querySelector("textarea").value.trim();
        if (pending === "edit" && !text) {
          status.textContent = "Напишите текст правки.";
          return;
        }
        submit(pending, text);
      });
      box.querySelector('[data-role="cancel"]').addEventListener("click", function () {
        commentBox.hidden = true;
        pending = null;
      });
      var draftEdit = box.querySelector('[data-role="draft-edit"]');
      var draftPreview = box.querySelector('[data-role="draft-preview"]');
      var draftTa = box.querySelector('[data-role="draft"]');
      if (draftEdit && draftTa && draftPreview) {
        draftEdit.addEventListener("click", function () {
          draftPreview.classList.add("clients-hidden");
          draftTa.classList.remove("clients-hidden");
          draftTa.focus();
        });
      }
    });
  }

  var meCache = null;
  var currentSection = "approvals";

  function pageFromPath() {
    var p = window.location.pathname;
    if (/\/ork\/claims\/[^/]+/.test(p)) return "claim";
    if (p.indexOf("/ork/claims") === 0) return "claims";
    if (p.indexOf("/ork/dash") === 0) return "dash";
    if (p.indexOf("/ork/agents") === 0) return "agents";
    if (p.indexOf("/ork/settings") === 0) return "settings";
    return "approvals";
  }

  function showPanel(name) {
    document.querySelectorAll("[data-ork-panel]").forEach(function (el) {
      el.classList.toggle("clients-hidden", el.getAttribute("data-ork-panel") !== name);
    });
    var titles = {
      approvals: "Согласования",
      claims: "Рекламации",
      dash: "Дашборд рекламаций",
      agents: "Агенты",
      settings: "Настройка рекламаций",
    };
    var subs = {
      agents: "Зона ответственности и рекламации каждого агента",
      settings: settingsTabSubtitle(settingsTab),
    };
    var pageTitle = titles[name] || "Согласования";
    if (name === "settings") pageTitle = "Настройка рекламаций";
    document.title = pageTitle + " | Тандор";
    var titleEl = document.getElementById("ork-page-title");
    if (titleEl && titleEl.firstChild) titleEl.firstChild.textContent = pageTitle + " ";
    var subEl = document.getElementById("ork-page-subtitle");
    if (subEl) {
      var sub = subs[name] || "";
      subEl.textContent = sub;
      subEl.classList.toggle("clients-hidden", !sub);
    }
    var bannerEl = document.getElementById("ork-agent-banner");
    if (bannerEl && name !== "agents") {
      bannerEl.classList.add("clients-hidden");
      bannerEl.hidden = true;
      bannerEl.innerHTML = "";
    }
  }

  function renderManualLeadLinkBanner(link) {
    var el = document.getElementById("ork-agent-banner");
    if (!el || !link) {
      if (el) { el.classList.add("clients-hidden"); el.hidden = true; }
      return;
    }
    if (link.executor === "cowork" || link.healthy) {
      el.classList.add("clients-hidden");
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.classList.remove("clients-hidden");
    el.hidden = false;
    el.classList.toggle("ork-agent-banner--warn", true);
    el.classList.toggle("ork-agent-banner--ok", false);
    el.classList.toggle("ork-agent-banner--delivery", true);
    var since = link.failedSince ? fmtTimeShort(link.failedSince) : "";
    var title = since ? "Агенты не отвечают с " + since : "Агенты не отвечают";
    var subtitle =
      "Рекламации можно вести вручную: откройте карточку и нажмите «Взять в работу».";
    var retryBtn = link.canRetry
      ? '<button type="button" class="workspace-button workspace-button--secondary" id="ork-agent-retry">Повторить сейчас</button>'
      : "";
    el.innerHTML =
      '<div class="ork-agent-banner__main"><p class="ork-agent-banner__text">' +
      '<span class="ork-status-dot ork-status-dot--nolink" aria-hidden="true"></span>' +
      '<span class="ork-agent-banner__copy"><strong class="ork-agent-banner__title">' + esc(title) +
      '</strong><span class="ork-agent-banner__subtitle">' + esc(subtitle) + "</span></span></p></div>" + retryBtn;
    var btn = document.getElementById("ork-agent-retry");
    if (btn) btn.addEventListener("click", function () {
      request("/api/ork/agent-link/retry", { method: "POST", body: {} }).then(loadHub);
    });
  }

  window.orkRenderManualLeadLinkBanner = renderManualLeadLinkBanner;

  function renderAgentBanner(link) {
    var el = document.getElementById("ork-agent-banner");
    if (!el || !link) {
      if (el) { el.classList.add("clients-hidden"); el.hidden = true; }
      return;
    }
    el.classList.remove("clients-hidden");
    el.hidden = false;
    var cowork = link.executor === "cowork";
    el.classList.toggle("ork-agent-banner--warn", !cowork && !link.healthy);
    el.classList.toggle("ork-agent-banner--ok", cowork || link.healthy);
    el.classList.toggle("ork-agent-banner--delivery", true);
    var dotCls = cowork || link.healthy ? "ork-status-dot--works" : "ork-status-dot--nolink";
    var title = esc(link.title || link.message || "");
    var subtitle = link.subtitle ? '<span class="ork-agent-banner__subtitle">' + esc(link.subtitle) + "</span>" : "";
    var settingsLink = cowork
      ? '<a class="pc-link ork-agent-banner__settings" href="/ork/settings">Настройка</a>'
      : "";
    var retryBtn = link.canRetry
      ? '<button type="button" class="workspace-button workspace-button--secondary" id="ork-agent-retry">Повторить сейчас</button>'
      : "";
    el.innerHTML =
      '<div class="ork-agent-banner__main">' +
      '<p class="ork-agent-banner__text">' +
      '<span class="ork-status-dot ' + dotCls + '" aria-hidden="true"></span>' +
      '<span class="ork-agent-banner__copy"><strong class="ork-agent-banner__title">' + title + "</strong>" + subtitle + "</span></p>" +
      settingsLink +
      "</div>" + retryBtn;
    var btn = document.getElementById("ork-agent-retry");
    if (btn) btn.addEventListener("click", function () {
      request("/api/ork/agent-link/retry", { method: "POST", body: {} }).then(loadHub);
    });
  }

  var APPROVAL_TAB_EMPTY = {
    waiting_me: "Сейчас нет запросов, которые ждут вашего ответа.",
    waiting_second: "Нет запросов, где вы уже ответили и ждёте второго согласующего.",
    decided_today: "Сегодня решённых вами запросов пока нет.",
    copies: "Копий уведомлений пока нет.",
  };

  function renderReminderFeed(reminders) {
    if (!reminders || !reminders.length) return "";
    return '<div class="ork-reminder-feed">' + reminders.slice(0, 8).map(function (r) {
      var href = r.claim_id ? '/ork/claims/' + encodeURIComponent(r.claim_id) : "/ork/approvals";
      return '<p class="ork-reminder-line"><a class="pc-link" href="' + href + '">' + esc(r.summary || "Напоминание") + "</a></p>";
    }).join("") + "</div>";
  }

  function renderApprovals(tab, items, counts, reminders) {
    var el = document.getElementById("ork-approvals");
    counts = counts || {};
    var tabs = '<div class="ork-subtabs ork-subtabs--approvals">' +
      ['waiting_me', 'waiting_second', 'decided_today', 'copies'].map(function (t) {
        var labels = { waiting_me: "Ждут меня", waiting_second: "Ждут второго", decided_today: "Решено сегодня", copies: "Копии" };
        var n = counts[t];
        var badge = typeof n === "number" && n > 0 ? '<span class="ork-tab-count">' + n + "</span>" : "";
        if (t === "copies" && !(meCache && meCache.user && (meCache.user.receivesAdminCopies || meCache.user.isAdmin))) return "";
        return '<button type="button" data-tab="' + t + '" class="ork-subtabs__btn' + (tab === t ? " ork-subtabs__btn--active" : "") + '">' +
          labels[t] + badge + "</button>";
      }).join("") + "</div>";
    if (!items.length) {
      el.innerHTML = tabs + renderReminderFeed(reminders) + '<p class="ork-muted ork-empty">' + esc(APPROVAL_TAB_EMPTY[tab] || "Запросов нет.") + "</p>";
    } else if (tab === "copies") {
      el.innerHTML = tabs + '<ul class="ork-audit">' + items.map(function (a) {
        return "<li><span class=\"ork-muted\">" + fmtDate(a.created_at) + "</span> " + esc(a.summary || "") + "</li>";
      }).join("") + "</ul>";
    } else {
      el.innerHTML = tabs + renderReminderFeed(reminders) + items.map(function (a, i) {
        var open = i === 0 && tab === "waiting_me" ? " open" : "";
        var secondLabel = tab === "waiting_second" ? "Ждёт второго" : "Нужен второй ответ";
        var second = a.has_second
          ? '<p class="ork-second-line">' + esc(secondLabel) +
            (a.second_approver_name ? ": " + esc(a.second_approver_name) : "") + "</p>"
          : "";
        return '<details class="ork-approval-card"' + open + ">" +
          '<summary class="ork-approval-card__summary">' +
          '<div class="ork-approval-card__summary-top"><div class="ork-approval-card__q">' + esc(a.question) + "</div>" +
          '<span class="ork-approval-card__due-side">' + dueHtml(a.due_at) + "</span></div>" +
          '<div class="ork-approval-card__meta-collapsed">' + metaLine(a) + "</div></summary>" +
          '<div class="ork-approval-card__body">' +
          '<div class="ork-row__meta">Срок ответа: ' + dueHtml(a.due_at) + "</div>" +
          second +
          decisionControls(a, !!a.draft_text) +
          '<p class="ork-open-claim"><a class="pc-link" href="/ork/claims/' + esc(a.claim_id) + '">Открыть рекламацию</a></p></div></details>';
      }).join("");
      bindDecisions(el, function () { setTimeout(function () { loadApprovals(tab); }, 800); });
    }
    el.querySelectorAll("[data-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () { loadApprovals(btn.getAttribute("data-tab")); });
    });
  }

  function loadApprovals(tab) {
    tab = tab || "waiting_me";
    var reqs = [
      request("/api/ork/approvals?tab=" + encodeURIComponent(tab)),
      request("/api/ork/approvals?tab=waiting_me"),
      request("/api/ork/approvals?tab=waiting_second"),
      request("/api/ork/approvals?tab=decided_today"),
    ];
    if (meCache && meCache.user && (meCache.user.receivesAdminCopies || meCache.user.isAdmin)) {
      reqs.push(request("/api/ork/approvals?tab=copies"));
    }
    return Promise.all(reqs).then(function (parts) {
      var counts = {
        waiting_me: parts[1].items.length,
        waiting_second: parts[2].items.length,
        decided_today: parts[3].items.length,
      };
      if (parts[4]) counts.copies = parts[4].items.length;
      renderApprovals(tab, parts[0].items, counts, (parts[1].reminders || parts[0].reminders || []));
    });
  }

  function stageScale(uiIdx) {
    var on = uiIdx < 0 ? -1 : Math.min(3, Math.max(0, uiIdx));
    var parts = [];
    for (var i = 0; i < 4; i += 1) {
      parts.push('<span class="ork-scale-dot' + (i <= on ? " ork-scale-dot--on" : "") + '"></span>');
    }
    return '<span class="ork-scale" aria-hidden="true">' + parts.join("") + "</span>";
  }

  function claimStatusHtml(status) {
    var map = {
      "Ждёт вас": "ork-status ork-status--waiting-you",
      "Ждёт второго": "ork-status ork-status--waiting-second",
      "Просрочена": "ork-status ork-status--overdue",
      "В работе": "ork-status ork-status--progress",
    };
    var cls = map[status] || "ork-status ork-status--progress";
    return '<span class="' + cls + '">' + esc(status || "В работе") + "</span>";
  }

  function stageAgentHtml(c) {
    var title = c.stage_agent_title || c.agent_title;
    if (!title) return "";
    return '<span class="ork-agent-title"><span class="ork-agent-title__icon" aria-hidden="true"></span>' + esc(title) + "</span>";
  }

  function cellStack(primary, meta) {
    return '<div class="ork-cell-stack"><div class="ork-cell-stack__line">' + primary + "</div>" +
      (meta ? '<div class="ork-cell-stack__meta">' + meta + "</div>" : "") + "</div>";
  }

  function loadDash() {
    if (!window.OrkDash) return Promise.resolve();
    return Promise.all([
      window.OrkDash.load({ request: request }),
      request("/api/ork/agent-link"),
    ]).then(function (parts) {
      renderManualLeadLinkBanner(parts[1]);
    });
  }

  function loadClaims() {
    if (!window.OrkClaimsList) return Promise.resolve();
    return window.OrkClaimsList.load({
      request: request,
      esc: esc,
      fmtRub: fmtRub,
      meCache: meCache,
      shell: shell,
    });
  }

  function claimsCountLabel(n) {
    var num = Number(n) || 0;
    if (num === 0) return "Нет рекламаций в работе";
    var mod10 = num % 10;
    var mod100 = num % 100;
    if (mod10 === 1 && mod100 !== 11) return num + " рекламация в работе";
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return num + " рекламации в работе";
    return num + " рекламаций в работе";
  }

  function agentStateDot(state) {
    if (state === "failure" || state === "no_link" || state === "disabled") return "ork-status-dot--nolink";
    if (state === "idle") return "ork-status-dot--idle";
    if (state === "waiting_you" || state === "waiting_reply") return "ork-status-dot--wait";
    return "ork-status-dot--works";
  }

  function agentCategoriesLabel(codes) {
    if (!codes || !codes.length) return "Все категории";
    var map = { VH: "ВХ", MK: "МК", HW: "ФУРНИТУРА", NP: "НП", SRV: "Доставка и установка" };
    return codes.map(function (c) { return map[c] || c; }).join(", ");
  }

  function agentStagePills(agentRow) {
    var labels = (agentRow && agentRow.stage_labels && agentRow.stage_labels.length)
      ? agentRow.stage_labels
      : (agentRow && agentRow.stages) || [];
    if (!labels.length) return '<span class="ork-muted">—</span>';
    return labels.map(function (s) {
      return '<span class="ork-agent-stage-pill">' + esc(s) + "</span>";
    }).join("");
  }

  function agentMetaRow(label, valueHtml) {
    return '<div class="ork-agent-card__row"><span class="ork-agent-card__row-label">' + esc(label) +
      '</span><span class="ork-agent-card__row-value">' + valueHtml + "</span></div>";
  }

  function agentClaimPills(claims) {
    if (!claims || !claims.length) return '<p class="ork-muted ork-agent-card__no-claims">Сейчас нет рекламаций</p>';
    return '<div class="ork-agent-card__claims">' + claims.map(function (c) {
      var stageLabel = c.stage_label || c.stage_name || "";
      var stage = stageLabel
        ? '<span class="ork-agent-claim-pill__stage" title="' + esc(c.stage || "") + '">' + esc(stageLabel) + "</span>"
        : "";
      return '<a class="ork-agent-claim-pill" href="/ork/claims/' + esc(c.claim_id) + '">' +
        "<strong>№" + esc(c.claim_no) + "</strong>" + stage + "</a>";
    }).join("") + "</div>";
  }

  function agentLeadsNowRow(count, overdue) {
    var n = Number(count) || 0;
    var over = Number(overdue) || 0;
    var overHtml = over > 0 ? ' <span class="ork-agent-overdue">' + over + " просрочено</span>" : "";
    return String(n) + overHtml;
  }

  function renderAgentCard(a, opts) {
    opts = opts || {};
    var title = opts.title || a.title || a.code;
    var zone = opts.zone || a.responsibility || "";
    var stages = opts.stages != null ? opts.stages : a.stages;
    var categories = opts.categories != null ? opts.categories : a.categories;
    var claims = opts.claims != null ? opts.claims : a.claims;
    var count = opts.claims_count != null ? opts.claims_count : a.claims_count;
    var overdue = opts.overdue_count != null ? opts.overdue_count : a.overdue_count;
    var state = opts.state || a.state;
    var stateLabel = opts.state_label || a.state_label || "—";
    var extraCls = opts.extraClass ? " " + opts.extraClass : "";
    return '<article class="ork-agent-card' + extraCls + '">' +
      '<div class="ork-agent-card__head">' +
      '<span class="ork-agent-card__icon" aria-hidden="true"></span>' +
      '<div class="ork-agent-card__head-main">' +
      '<strong class="ork-agent-card__title">' + esc(title) + "</strong>" +
      (zone ? '<p class="ork-agent-card__zone">' + esc(zone) + "</p>" : "") +
      "</div>" +
      '<div class="ork-agent-card__status">' +
      '<span class="ork-status-dot ' + agentStateDot(state) + '" aria-hidden="true"></span>' +
      "<span>" + esc(stateLabel) + "</span></div></div>" +
      '<div class="ork-agent-card__meta">' +
      agentMetaRow("Этапы", agentStagePills(a)) +
      agentMetaRow("Категории", esc(agentCategoriesLabel(categories))) +
      agentMetaRow("Ведёт сейчас", agentLeadsNowRow(count, overdue)) +
      "</div>" +
      agentClaimPills(claims) +
      "</article>";
  }

  function renderAgents(data) {
    var el = document.getElementById("ork-agents");
    renderManualLeadLinkBanner(data.link);
    if (data.executor === "cowork") {
      var coworkClaims = data.cowork_claims || [];
      el.innerHTML =
        '<div class="ork-agents-grid">' +
        renderAgentCard({
          title: "Cowork",
          responsibility: "Исполнитель ОРК",
          stages: [],
          categories: [],
          claims: coworkClaims,
          claims_count: coworkClaims.length,
          overdue_count: 0,
          state: "works",
          state_label: "Работает",
        }, { extraClass: "ork-agent-card--cowork", zone: "Исполнитель ОРК" }) +
        "</div>" +
        '<p class="ork-muted ork-agents-foot">Состав команды приходит от агентов: новый агент появится здесь сам.</p>';
      return;
    }
    var manualSelf = data.manual_lead_self || [];
    var manualCard = manualSelf.length
      ? '<article class="ork-agent-card ork-agent-card--manual-lead"><div class="ork-agent-card__head">' +
        '<div><h3 class="ork-agent-card__title">Вы, вручную</h3>' +
        '<p class="ork-agent-card__zone">Рекламации, которые ведёте сами</p></div>' +
        '<span class="ork-status-dot ork-status-dot--works" aria-hidden="true"></span></div>' +
        '<p class="ork-agent-card__manual-links">' + manualSelf.map(function (c) {
          return '<a class="pc-link" href="/ork/claims/' + encodeURIComponent(c.claim_id) + '">№' + esc(c.claim_no) + "</a>";
        }).join(" · ") + '</p><p class="ork-muted">В работе</p></article>'
      : "";
    var rows = (data.items || []).map(function (a) {
      return renderAgentCard(a);
    }).join("");
    el.innerHTML =
      '<div class="ork-agents-grid">' + manualCard +
      (rows || '<p class="ork-muted ork-agents-empty">Агенты появятся после первой синхронизации состава.</p>') +
      "</div>" +
      '<p class="ork-muted ork-agents-foot">Состав команды приходит от агентов: новый агент появится здесь сам.</p>';
  }

  var settingsBundle = { data: null, options: null, audit: [], connectionAudit: [], stages: null };
  var settingsTab = "approvals";
  var settingsEmployeesQuery = "";
  var settingsEmployeeEditId = null;
  var settingsEmployeeAddOpen = false;
  var settingsJournalFilter = "all";
  var stagesEditorState = { mode: "list", editing: null, creating: false };
  var SETTINGS_TAB_KEYS = ["approvals", "employees", "stages", "connection", "journal"];
  var SETTINGS_TAB_LABELS = {
    approvals: "Согласования",
    employees: "Сотрудники",
    stages: "Этапы",
    connection: "Подключение",
    journal: "Журнал",
  };
  var WEBHOOK_EVENT_LABELS = {
    ping: "Проверка связи",
    "approval.decided": "Решение по согласованию",
    "approval.overdue": "Просрочено согласование",
    "approval.cancelled": "Согласование отменено",
    "approval.requested_by_human": "Запрос согласования от сотрудника",
    "claim.created": "Рекламация создана",
    "claim.assigned": "Назначен ответственный",
    "claim.taken": "Рекламация взята в работу",
    "claim.released": "Рекламация возвращена агенту",
    "claim.stage_changed": "Смена этапа",
    "claim.updated": "Обновление рекламации",
    "claim.updated_by_human": "Рекламация изменена сотрудником",
    "claim.draft_decided": "Решение по черновику",
    "claim.expert_requested": "Запрос эксперту",
    "claim.expert_answered": "Эксперт ответил",
    "claim.comment": "Комментарий в рекламации",
    "claim.archived": "Рекламация в архиве",
    "claim.unarchived": "Рекламация возвращена из архива",
    "claim.deleted": "Рекламация удалена",
    "claim.restored": "Рекламация восстановлена",
  };
  var LK_ROLE_LABELS = {
    admin: "Администратор ЛК",
    director: "Директор",
    rop: "РОП",
    manager: "Менеджер",
    regional_manager: "Региональный менеджер",
    logistic: "Логист",
    specialist: "Специалист",
  };

  function settingsTabSubtitle(tab) {
    var map = {
      approvals: "Кто подтверждает действия агента",
      employees: "Кто работает с рекламациями и что видит в меню",
      stages: "Названия этапов и агенты по умолчанию",
      connection: "Кто ведёт рекламации и как доходят решения",
      journal: "Кто и что менял в настройках",
    };
    return map[tab] || map.approvals;
  }

  function normalizeSettingsTab(raw) {
    var t = String(raw || "approvals");
    return SETTINGS_TAB_KEYS.indexOf(t) >= 0 ? t : "approvals";
  }

  function readSettingsTabFromUrl() {
    return normalizeSettingsTab(new URLSearchParams(window.location.search).get("tab"));
  }

  function pushSettingsTabToUrl(tab) {
    var u = new URL(window.location.href);
    if (tab === "approvals") u.searchParams.delete("tab");
    else u.searchParams.set("tab", tab);
    var qs = u.searchParams.toString();
    window.history.replaceState(null, "", u.pathname + (qs ? "?" + qs : ""));
  }

  var STAGE_GROUP_LABELS = { P: "Процесс (P)", M: "Механика (M)", F: "Фабрика (F)", action: "Действия согласования" };

  var ORK_AGENT_FALLBACK_TITLES = {
    coordinator: "Координатор",
    expert_mk: "Эксперт по межкомнатным дверям",
    expert_vh: "Эксперт по входным дверям",
    expert_hw: "Эксперт по фурнитуре",
    expert_floor: "Эксперт по полам",
    mechanics: "Механик: повреждения и вина",
    client_analyst: "Аналитик клиента",
    deadline_control: "Контроль сроков",
  };

  function resolveOrkAgentTitle(agentCode, agents) {
    if (agentCode === "category_expert") return "Эксперт по группе товара";
    var code = String(agentCode || "").trim();
    if (!code) return "—";
    var row = (agents || []).find(function (a) { return a.code === code; });
    var fromDb = row && row.title ? String(row.title).trim() : "";
    if (fromDb && fromDb !== code) return fromDb;
    return ORK_AGENT_FALLBACK_TITLES[code] || fromDb || code;
  }

  function defaultAgentOptions(agents, selected) {
    var seen = {};
    var codes = ["category_expert"];
    (agents || []).forEach(function (a) {
      if (a && a.code && !seen[a.code]) { seen[a.code] = true; codes.push(a.code); }
    });
    Object.keys(ORK_AGENT_FALLBACK_TITLES).forEach(function (c) {
      if (!seen[c]) codes.push(c);
    });
    return codes.map(function (code) {
      return '<option value="' + esc(code) + '"' + (selected === code ? " selected" : "") + ">" +
        esc(resolveOrkAgentTitle(code, agents)) + "</option>";
    }).join("");
  }

  function stageScaleShort(stage, title, scaleShort) {
    if (scaleShort && String(scaleShort).trim()) return String(scaleShort).trim();
    if (title && String(title).trim()) return String(title).trim();
    return stage && stage.code ? stage.code : "…";
  }

  function orderedStagesInGroup(pack, group) {
    return (pack.items || []).filter(function (s) { return s.group === group; })
      .sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
  }

  function renderStagesPreviewMiniScale(pack, ctx) {
    var group = ctx.group || "P";
    var chain = orderedStagesInGroup(pack, group);
    var left = null;
    var currentShort = stageScaleShort(null, ctx.title, ctx.scale_short);
    var right = null;
    if (ctx.mode === "edit" && ctx.code) {
      var idx = chain.findIndex(function (s) { return s.code === ctx.code; });
      if (idx >= 0) {
        left = idx > 0 ? chain[idx - 1] : null;
        currentShort = stageScaleShort(chain[idx], ctx.title, ctx.scale_short);
        right = idx < chain.length - 1 ? chain[idx + 1] : null;
      }
    } else if (ctx.after_code) {
      var afterIdx = chain.findIndex(function (s) { return s.code === ctx.after_code; });
      if (afterIdx >= 0) {
        left = chain[afterIdx];
        right = afterIdx < chain.length - 1 ? chain[afterIdx + 1] : null;
      }
    }
    function step(cls, short) {
      var label = short ? esc(short) : "…";
      return '<div class="ork-stages-preview__step ' + cls + '"><span class="ork-stages-preview__dot" aria-hidden="true"></span>' +
        '<span class="ork-stages-preview__step-label">' + label + "</span></div>";
    }
    return '<div class="ork-stages-preview__track">' +
      step("ork-stages-preview__step--done", left ? stageScaleShort(left, left.title, left.scale_short) : "…") +
      step("ork-stages-preview__step--current", currentShort) +
      step("ork-stages-preview__step--next", right ? stageScaleShort(right, right.title, right.scale_short) : "…") +
      "</div>";
  }

  function renderStagesPreview(title, scaleShort, agentCode, agents, pack, ctx) {
    var agentTitle = resolveOrkAgentTitle(agentCode, agents);
    var line = esc(title || "Название этапа") + " — " + esc(agentTitle);
    var scale = renderStagesPreviewMiniScale(pack, ctx || {});
    return '<div class="ork-stages-preview"><p class="ork-muted ork-stages-preview__label">Так увидят в карточке и в MAX</p>' +
      scale +
      '<p class="ork-stages-preview__line">' + line + "</p></div>";
  }

  function stagesHowItWorksHtml() {
    return '<section class="ork-settings-card ork-stages-help"><h3 class="ork-h2">Как это работает</h3>' +
      "<ul class=\"ork-stages-help__list\">" +
      "<li>Новое название сразу видно в карточках, списке, согласованиях и в MAX.</li>" +
      "<li>Агенты получают список этапов сами, коды не меняются.</li>" +
      "<li>Скрытый этап не предлагается при смене этапа, но рекламации на нём его показывают.</li>" +
      "<li>Базовые этапы можно скрыть, но не удалить.</li>" +
      "<li>Каждое изменение пишется в журнал.</li></ul></section>";
  }

  function bindStagesEditor(root, pack) {
    var canEdit = meCache && meCache.user && meCache.user.canEditStageSettings;
    root.querySelectorAll("[data-stage-row]").forEach(function (row) {
      row.addEventListener("click", function () {
        if (!canEdit) return;
        var code = row.getAttribute("data-stage-code");
        var item = (pack.items || []).find(function (s) { return s.code === code; });
        if (!item) return;
        stagesEditorState = { mode: "edit", editing: item, creating: false };
        renderSettingsEditor();
      });
    });
    var newBtn = root.querySelector("#ork-stages-new");
    if (newBtn) newBtn.addEventListener("click", function () {
      if (!canEdit) return;
      stagesEditorState = {
        mode: "create",
        editing: { title: "", scale_short: "", group: "P", after_code: "P7", default_agent: "coordinator" },
        creating: true,
      };
      renderSettingsEditor();
    });
    var form = root.querySelector("#ork-stages-form");
    if (!form || !canEdit) return;
    var agents = pack.agents || [];
    function readForm() {
      return {
        title: (form.querySelector('[name="title"]') || {}).value || "",
        scale_short: (form.querySelector('[name="scale_short"]') || {}).value || "",
        default_agent: (form.querySelector('[name="default_agent"]') || {}).value || "coordinator",
        hidden: form.querySelector('[name="hidden"]') ? form.querySelector('[name="hidden"]').checked : false,
        group: (form.querySelector('[name="group"]') || {}).value || "P",
        after_code: (form.querySelector('[name="after_code"]') || {}).value || null,
      };
    }
    function previewCtx(data) {
      var editing = stagesEditorState.editing || {};
      return {
        mode: stagesEditorState.creating ? "create" : "edit",
        code: editing.code || null,
        group: data.group || editing.group || "P",
        after_code: data.after_code || editing.after_code || null,
        title: data.title,
        scale_short: data.scale_short,
      };
    }
    function updatePreview() {
      var data = readForm();
      var box = root.querySelector(".ork-stages-preview-host");
      if (box) box.innerHTML = renderStagesPreview(data.title, data.scale_short, data.default_agent, agents, pack, previewCtx(data));
    }
    form.querySelectorAll("input,select").forEach(function (el) { el.addEventListener("input", updatePreview); el.addEventListener("change", updatePreview); });
    updatePreview();
    var groupSel = form.querySelector('[name="group"]');
    var hintEl = form.querySelector(".ork-stages-code-hint");
    function refreshAfterStageOptions() {
      var afterSel = form.querySelector('[name="after_code"]');
      if (!afterSel || !groupSel) return;
      var group = groupSel.value || "P";
      var prior = afterSel.value;
      afterSel.innerHTML = (pack.items || []).filter(function (s) { return s.group === group; }).map(function (s) {
        return '<option value="' + esc(s.code) + '">' + esc(s.title) + "</option>";
      }).join("");
      if (prior && afterSel.querySelector('option[value="' + esc(prior) + '"]')) afterSel.value = prior;
      else if (afterSel.options.length) afterSel.selectedIndex = afterSel.options.length - 1;
    }
    if (groupSel && hintEl && pack.next_code_hints) {
      groupSel.addEventListener("change", function () {
        hintEl.textContent = "Код присвоится сам: " + (pack.next_code_hints[groupSel.value] || "");
        refreshAfterStageOptions();
      });
    }
    var cancel = form.querySelector("[data-stage-cancel]");
    if (cancel) cancel.addEventListener("click", function () {
      stagesEditorState = { mode: "list", editing: null, creating: false };
      renderSettingsEditor();
    });
    var del = form.querySelector("[data-stage-delete]");
    if (del) del.addEventListener("click", function () {
      var item = stagesEditorState.editing;
      if (!item || item.is_base) return;
      var ok = window.confirm("Удалить «" + item.title + "»? Агенты перестанут его использовать. Рекламации на этом этапе останутся, их нужно перевести вручную.");
      if (!ok) return;
      request("/api/ork/settings/stages/" + encodeURIComponent(item.code), { method: "DELETE" })
        .then(function () { stagesEditorState = { mode: "list", editing: null, creating: false }; return loadSettings(); })
        .catch(function (err) { settingsShowError((err && err.message) || "Не удалось удалить этап."); });
    });
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var data = readForm();
      if (stagesEditorState.creating) {
        request("/api/ork/settings/stages", {
          method: "POST",
          body: {
            title: data.title,
            scale_short: data.scale_short,
            group: data.group,
            after_code: data.after_code || null,
            default_agent: data.default_agent,
          },
        }).then(function () {
          stagesEditorState = { mode: "list", editing: null, creating: false };
          return loadSettings();
        }).catch(function (err) { settingsShowError((err && err.message) || "Не удалось создать этап."); });
      } else if (stagesEditorState.editing) {
        request("/api/ork/settings/stages/" + encodeURIComponent(stagesEditorState.editing.code), {
          method: "PATCH",
          body: {
            title: data.title,
            scale_short: data.scale_short,
            default_agent: data.default_agent,
            hidden: data.hidden,
          },
        }).then(function () {
          stagesEditorState = { mode: "list", editing: null, creating: false };
          return loadSettings();
        }).catch(function (err) { settingsShowError((err && err.message) || "Не удалось сохранить этап."); });
      }
    });
  }

  function renderStagesSettingsPanel(pack) {
    var canEdit = meCache && meCache.user && meCache.user.canEditStageSettings;
    var readOnlyNote = canEdit ? "" : '<p class="ork-muted">Меняет администратор.</p>';
    if (stagesEditorState.mode !== "list" && stagesEditorState.editing) {
      var e = stagesEditorState.editing;
      var agents = pack.agents || [];
      var hint = stagesEditorState.creating
        ? '<p class="ork-muted ork-stages-code-hint">Код присвоится сам: ' + esc((pack.next_code_hints && pack.next_code_hints[e.group || "P"]) || "P8") + "</p>"
        : (e.is_base
          ? '<p class="ork-muted">Базовый этап: можно переименовать и скрыть, удалить нельзя. Код ' + esc(e.code) + ".</p>"
          : '<p class="ork-muted">Свой этап, код ' + esc(e.code) + ".</p>");
      var createExtras = stagesEditorState.creating
        ? '<label class="ork-field"><span class="ork-field__label">Группа</span><select class="field__input" name="group">' +
          ["P", "M", "F"].map(function (g) {
            return '<option value="' + g + '"' + ((e.group || "P") === g ? " selected" : "") + ">" + esc(STAGE_GROUP_LABELS[g]) + "</option>";
          }).join("") + '</select></label>' +
          '<label class="ork-field"><span class="ork-field__label">После этапа</span><select class="field__input" name="after_code">' +
          (pack.items || []).filter(function (s) { return s.group === (e.group || "P"); }).map(function (s) {
            return '<option value="' + esc(s.code) + '"' + (e.after_code === s.code ? " selected" : "") + ">" + esc(s.title) + "</option>";
          }).join("") + "</select></label>"
        : '<label class="ork-check"><input type="checkbox" name="hidden"' + (e.hidden ? " checked" : "") + "> Скрыть этап</label>";
      var deleteBtn = !stagesEditorState.creating && !e.is_base
        ? '<button type="button" class="workspace-button workspace-button--secondary" data-stage-delete>Удалить</button>'
        : "";
      return '<div class="ork-stages-layout">' +
        '<form class="ork-stages-form" id="ork-stages-form">' +
        '<h3 class="ork-h2">' + (stagesEditorState.creating ? "Новый этап" : "Изменить этап") + "</h3>" + readOnlyNote + hint +
        '<label class="ork-field"><span class="ork-field__label">Название</span><input class="field__input" name="title" required value="' + esc(e.title || "") + '"></label>' +
        '<label class="ork-field"><span class="ork-field__label">Короткое (для шкалы)</span><input class="field__input" name="scale_short" value="' + esc(e.scale_short || "") + '"></label>' +
        '<label class="ork-field"><span class="ork-field__label">Агент по умолчанию</span><select class="field__input" name="default_agent">' +
        defaultAgentOptions(agents, e.default_agent || "coordinator") + "</select></label>" +
        createExtras +
        '<div class="ork-stages-form__btns">' +
        '<button type="submit" class="workspace-button workspace-button--primary">' + (stagesEditorState.creating ? "Создать" : "Сохранить") + "</button>" +
        '<button type="button" class="workspace-button workspace-button--secondary" data-stage-cancel>Отмена</button>' +
        deleteBtn + "</div></form>" +
        '<div class="ork-stages-preview-host">' + renderStagesPreview(e.title, e.scale_short, e.default_agent, agents, pack, {
          mode: stagesEditorState.creating ? "create" : "edit",
          code: e.code || null,
          group: e.group || "P",
          after_code: e.after_code || null,
          title: e.title,
          scale_short: e.scale_short,
        }) + "</div></div>";
    }
    var groups = ["P", "M", "F", "action"];
    var listHtml = groups.map(function (g) {
      var rows = (pack.items || []).filter(function (s) { return s.group === g; });
      if (!rows.length) return "";
      return '<section class="ork-stages-group"><h3 class="ork-h2">' + esc(STAGE_GROUP_LABELS[g] || g) + "</h3>" +
        '<table class="ork-settings-table ork-stages-table"><thead><tr><th>Этап</th><th>Короткое</th><th>Агент</th><th></th></tr></thead><tbody>' +
        rows.map(function (s) {
          var meta = s.hidden ? '<span class="ork-stages-hidden-tag">скрыт</span>' : "";
          var rowCls = canEdit ? " ork-stages-row--clickable" : "";
          return '<tr class="ork-settings-row ork-stages-row' + rowCls + '" data-stage-row="1" data-stage-code="' + esc(s.code) + '">' +
            '<td><strong>' + esc(s.title) + '</strong><span class="ork-muted">' + esc(s.code) + "</span></td>" +
            "<td>" + esc(s.scale_short || "—") + "</td>" +
            "<td>" + esc(resolveOrkAgentTitle(s.default_agent, pack.agents)) + "</td>" +
            '<td class="ork-stages-row__meta">' + meta + "</td></tr>";
        }).join("") + "</tbody></table></section>";
    }).join("");
    var newBtn = canEdit ? '<button type="button" class="workspace-button workspace-button--primary" id="ork-stages-new">Новый этап</button>' : "";
    return '<div class="ork-stages-panel">' + readOnlyNote + newBtn +
      '<div class="ork-stages-layout ork-stages-layout--list"><div class="ork-stages-list">' + listHtml + "</div>" +
      '<aside class="ork-settings-aside">' + stagesHowItWorksHtml() + "</aside></div></div>";
  }

  function approverDisplay(a, options) {
    if (!a || a.approver_kind === "none" || a.requires_approval === false) return "Без подтверждения";
    if (a.approver_kind === "user" && options) {
      var u = (options.users || []).find(function (x) { return x.id === a.approver_user_id; });
      if (u) return u.full_name;
    }
    if (a.approver_kind === "role") return ROLE_LABELS[a.approver_role] || a.approver_role || "Выберите";
    return "Выберите";
  }

  function pickerButton(label, attrs) {
    attrs = attrs || "";
    var t = label && label !== "—" ? ' title="' + esc(label) + '"' : "";
    return '<button type="button" class="ork-picker"' + attrs + '><span class="ork-picker__label"' + t + ">" + esc(label) +
      '</span><span class="ork-picker__chev" aria-hidden="true"></span></button>';
  }

  function routeSlotDisplayName(sl) {
    if (sl.slot === 2 && (sl.approver_kind === "none" || sl.display_name === "Без подтверждения")) return "Без второго";
    return sl.display_name || "—";
  }

  function routeAnsweredDecisionLabel(decision) {
    if (decision === "ok") return "да";
    if (decision === "no") return "нет";
    if (decision === "edit") return "правка";
    return decision || "";
  }

  function routePickerButton(label, attrs, extraCls) {
    extraCls = extraCls || "";
    var t = label && label !== "—" ? ' title="' + esc(label) + '"' : "";
    return '<button type="button" class="ork-picker ork-route-slot ork-route-slot--compact' + extraCls + '"' + (attrs || "") +
      '><span class="ork-picker__label"' + t + ">" + esc(label) +
      '</span><span class="ork-picker__chev" aria-hidden="true"></span></button>';
  }

  function pickerItemHintHtml(hint) {
    if (!hint) return "";
    return '<span class="ork-picker-item__hint">' + esc(hint) + "</span>";
  }

  function buildPickerItem(label, hint, attrPart, extraCls) {
    return '<button type="button" class="ork-picker-item' + (extraCls || "") + '"' + (attrPart || "") + ">" +
      '<span class="ork-picker-item__main"><strong>' + esc(label) + "</strong>" + pickerItemHintHtml(hint) + "</span></button>";
  }

  function positionOptionHint(p) {
    return p.hint || p.teamTag || p.clientsTag || "";
  }

  function userOptionHint(u) {
    return u.role_label || ROLE_LABELS[u.role] || u.role || "";
  }

  function positionMatchesSearch(p, needle) {
    if (!needle) return true;
    var q = needle.toLowerCase();
    if (p.label.toLowerCase().indexOf(q) >= 0) return true;
    var h = positionOptionHint(p);
    return h && String(h).toLowerCase().indexOf(q) >= 0;
  }

  function userMatchesSearch(u, needle) {
    if (!needle) return true;
    var q = needle.toLowerCase();
    if (u.full_name.toLowerCase().indexOf(q) >= 0) return true;
    var h = userOptionHint(u);
    return h && String(h).toLowerCase().indexOf(q) >= 0;
  }

  function renderPickerPositions(posList, current, pickAttrName, pickValueAttr) {
    pickAttrName = pickAttrName || "data-kind";
    return posList.map(function (p) {
      var hint = positionOptionHint(p);
      var cur = current && current.kind === "role" && current.role === p.code;
      var cls = cur ? " ork-picker-item--current" : "";
      var attrs = pickValueAttr === "data-route-pick"
        ? ' data-route-pick="role" data-role="' + esc(p.code) + '"'
        : ' data-kind="role" data-role="' + esc(p.code) + '"';
      return buildPickerItem(p.label, hint, attrs, cls);
    }).join("");
  }

  function renderPickerUsers(userList, current, pickValueAttr) {
    return userList.map(function (u) {
      var cur = current && current.kind === "user" && current.userId === u.id;
      var cls = cur ? " ork-picker-item--current" : "";
      var attrs = pickValueAttr === "data-route-pick"
        ? ' data-route-pick="user" data-user="' + esc(u.id) + '"'
        : ' data-kind="user" data-user="' + esc(u.id) + '"';
      return buildPickerItem(u.full_name, userOptionHint(u), attrs, cls);
    }).join("");
  }

  function settingsRowHintUnder(anchor, msg, ok) {
    if (!anchor || !anchor.parentElement) return;
    var cls = ok !== false ? "ork-muted ork-settings-category-row__hint ork-settings-hint--ok" : "ork-settings-category-row__hint ork-settings-category-row__hint--err";
    var hint = anchor.parentElement.querySelector(".ork-settings-category-row__hint, .ork-settings-row__hint");
    if (!hint) {
      hint = document.createElement("span");
      anchor.parentElement.appendChild(hint);
    }
    hint.className = cls;
    hint.textContent = msg || "";
  }

  function executorLabel(code) {
    return code === "cowork" ? "Cowork" : "Агенты";
  }

  function renderExecutorCard(data) {
    var ex = data.executor || "agents";
    var isAdmin = meCache && meCache.user && meCache.user.isAdmin;
    var changed = data.executorChangedAt && data.executorChangedBy
      ? '<p class="ork-muted ork-executor-changed">Переключено ' + fmtDate(data.executorChangedAt) +
        ", " + esc(data.executorChangedBy.fullName || data.executorChangedBy.full_name || "") + ".</p>"
      : "";
  var inactive = !isAdmin
    ? '<p class="ork-muted">Меняет администратор.</p>'
    : "";
    return '<section class="ork-settings-card ork-executor-card" id="ork-executor-card">' +
      '<h3 class="ork-h2">Исполнитель</h3>' +
      '<div class="ork-segment" role="group" aria-label="Исполнитель ОРК">' +
      '<button type="button" class="ork-segment__btn' + (ex === "agents" ? " ork-segment__btn--active" : "") +
      '" data-executor-pick="agents"' + (isAdmin ? "" : " disabled") + '>Агенты</button>' +
      '<button type="button" class="ork-segment__btn' + (ex === "cowork" ? " ork-segment__btn--active" : "") +
      '" data-executor-pick="cowork"' + (isAdmin ? "" : " disabled") + '>Cowork</button></div>' +
      '<p class="ork-muted">Работает один. Второй не получает решения и не может писать в ЛК.</p>' +
      inactive + changed +
      '<div class="ork-executor-confirm clients-hidden" id="ork-executor-confirm" hidden></div></section>';
  }

  function bindExecutorCard(el, data) {
    var card = el.querySelector("#ork-executor-card");
    if (!card || !(meCache && meCache.user && meCache.user.isAdmin)) return;
    var current = data.executor || "agents";
    var confirmEl = card.querySelector("#ork-executor-confirm");
    card.querySelectorAll("[data-executor-pick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var next = btn.getAttribute("data-executor-pick");
        if (!next || next === current) return;
        var openN = typeof data.openClaimsCount === "number" ? data.openClaimsCount : 0;
        var targetLabel = executorLabel(next);
        confirmEl.hidden = false;
        confirmEl.classList.remove("clients-hidden");
        confirmEl.innerHTML =
          '<p class="ork-h2 ork-executor-confirm__title">Переключить на «' + esc(targetLabel) + '»?</p>' +
          '<p class="ork-muted">Открытые рекламации (' + openN + ") сразу перейдут к новому исполнителю. " +
          "Прежний перестанет получать решения и не сможет писать в ЛК.</p>" +
          '<div class="ork-executor-confirm__actions">' +
          '<button type="button" class="workspace-button workspace-button--primary" id="ork-executor-apply">Переключить</button>' +
          '<button type="button" class="workspace-button workspace-button--secondary" id="ork-executor-cancel">Отмена</button></div>';
        var cancel = confirmEl.querySelector("#ork-executor-cancel");
        var apply = confirmEl.querySelector("#ork-executor-apply");
        if (cancel) cancel.addEventListener("click", function () {
          confirmEl.hidden = true;
          confirmEl.classList.add("clients-hidden");
          confirmEl.innerHTML = "";
        });
        if (apply) apply.addEventListener("click", function () {
          settingsShowError("");
          request("/api/ork/admin/settings", { method: "PUT", body: { executor: next } })
            .then(function () { return loadSettings(); })
            .catch(function (err) {
              settingsShowError((err && err.message) || "Не удалось переключить исполнителя.");
            });
        });
      });
    });
  }

  function b24AgentStateLabel(row) {
    if (row.b24_user_id) {
      var name = row.b24_user_name ? " · " + row.b24_user_name : "";
      return "Сотрудник №" + row.b24_user_id + name;
    }
    return "Не заведён в Битрикс24";
  }

  function renderB24AgentsCard(canTech) {
    var readOnly = canTech ? "" : '<p class="ork-muted">Меняет администратор.</p>';
    return (
      '<section class="ork-settings-card" id="ork-b24-agents-card">' +
      '<h3 class="ork-h2">Агенты в Битрикс24</h3>' +
      '<p class="ork-muted">Задача Битрикс24, где «Координатор» — ответственный, соисполнитель или наблюдатель, сразу становится рекламацией в ЛК; метка в названии и разбор администратором не нужны; остальным агентам сотрудник в Битрикс24 нужен для подзадач.</p>' +
      readOnly +
      '<ul class="ork-b24-agents-list" id="ork-b24-agents-list"><li class="ork-muted">Загрузка…</li></ul></section>'
    );
  }

  function bindB24AgentsCard(el, canTech) {
    var listEl = el.querySelector("#ork-b24-agents-list");
    if (!listEl) return;
    var editingCode = null;
    function paint(agents) {
      listEl.innerHTML = (agents || [])
        .map(function (row) {
          var intakeHint = row.intake ? ' <span class="ork-muted">· Принимает претензии</span>' : "";
          var bindBtn = canTech
            ? '<button type="button" class="workspace-button workspace-button--secondary ork-b24-agent-bind" data-agent="' +
              esc(row.agent_code) +
              '">' +
              (row.b24_user_id ? "Изменить" : "Привязать") +
              "</button>"
            : "";
          var editPanel = "";
          if (canTech && editingCode === row.agent_code) {
            editPanel =
              '<div class="ork-b24-agent-edit">' +
              '<label class="ork-field"><span class="ork-field__label">Номер сотрудника в Битрикс24</span>' +
              '<input type="text" class="field__input ork-b24-agent-id" inputmode="numeric" pattern="[0-9]*" value="' +
              (row.b24_user_id ? esc(String(row.b24_user_id)) : "") +
              '"></label>' +
              '<div class="ork-b24-agent-edit__btns">' +
              '<button type="button" class="workspace-button workspace-button--primary ork-b24-agent-save" data-agent="' +
              esc(row.agent_code) +
              '">Сохранить</button>' +
              '<button type="button" class="workspace-button workspace-button--secondary ork-b24-agent-cancel">Отмена</button>' +
              (row.b24_user_id
                ? '<button type="button" class="workspace-button workspace-button--secondary ork-b24-agent-unlink" data-agent="' +
                  esc(row.agent_code) +
                  '">Отвязать</button>'
                : "") +
              "</div>" +
              '<span class="ork-status ork-b24-agent-status" role="alert"></span></div>';
          }
          return (
            '<li class="ork-b24-agent-row"><div class="ork-b24-agent-row__main"><div class="ork-b24-agent-row__title">' +
            esc(row.title) +
            intakeHint +
            '</div><div class="ork-muted ork-b24-agent-row__state">' +
            esc(b24AgentStateLabel(row)) +
            "</div></div>" +
            bindBtn +
            editPanel +
            "</li>"
          );
        })
        .join("");
      listEl.querySelectorAll(".ork-b24-agent-bind").forEach(function (btn) {
        btn.addEventListener("click", function () {
          editingCode = btn.getAttribute("data-agent");
          paint(agents);
        });
      });
      listEl.querySelectorAll(".ork-b24-agent-cancel").forEach(function (btn) {
        btn.addEventListener("click", function () {
          editingCode = null;
          paint(agents);
        });
      });
      listEl.querySelectorAll(".ork-b24-agent-save").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var code = btn.getAttribute("data-agent");
          var wrap = btn.closest(".ork-b24-agent-edit");
          var input = wrap && wrap.querySelector(".ork-b24-agent-id");
          var st = wrap && wrap.querySelector(".ork-b24-agent-status");
          var raw = input ? String(input.value || "").trim() : "";
          if (!raw || !/^\d+$/.test(raw)) {
            if (input) input.classList.add("ork-field--error");
            if (st) st.textContent = "Укажите номер сотрудника цифрами.";
            return;
          }
          if (input) input.classList.remove("ork-field--error");
          if (st) st.textContent = "Сохраняем…";
          btn.disabled = true;
          request("/api/ork/admin/b24-agents/" + encodeURIComponent(code), {
            method: "PUT",
            body: { b24_user_id: Number(raw) },
          })
            .then(function () {
              editingCode = null;
              loadB24AgentsList(paint);
              request("/api/ork/settings/connection-audit").then(function (r) {
                settingsBundle.connectionAudit = (r && r.items) || [];
                if (settingsTab === "journal") renderSettingsEditor();
              }).catch(function () { /* ignore */ });
            })
            .catch(function (err) {
              if (st) st.textContent = (err && err.message) || "Не удалось сохранить.";
            })
            .finally(function () {
              btn.disabled = false;
            });
        });
      });
      listEl.querySelectorAll(".ork-b24-agent-unlink").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var code = btn.getAttribute("data-agent");
          if (!window.confirm("Отвязать агента от сотрудника в Битрикс24?")) return;
          var wrap = btn.closest(".ork-b24-agent-edit");
          var st = wrap && wrap.querySelector(".ork-b24-agent-status");
          if (st) st.textContent = "Отвязываем…";
          request("/api/ork/admin/b24-agents/" + encodeURIComponent(code), { method: "PUT", body: { b24_user_id: null } })
            .then(function () {
              editingCode = null;
              loadB24AgentsList(paint);
              request("/api/ork/settings/connection-audit").then(function (r) {
                settingsBundle.connectionAudit = (r && r.items) || [];
                if (settingsTab === "journal") renderSettingsEditor();
              }).catch(function () { /* ignore */ });
            })
            .catch(function (err) {
              if (st) st.textContent = (err && err.message) || "Не удалось отвязать.";
            });
        });
      });
    }
    loadB24AgentsList(paint);
  }

  function loadB24AgentsList(cb) {
    return request("/api/ork/admin/b24-agents")
      .then(function (rows) {
        if (cb) cb(rows);
        return rows;
      })
      .catch(function () {
        var listEl = document.getElementById("ork-b24-agents-list");
        if (listEl) listEl.innerHTML = '<li class="ork-muted">Не удалось загрузить список агентов.</li>';
      });
  }

  function auditActionLabel(target, actions, stages) {
    if (target === "b24.agent_linked") return "привязка агента в Битрикс24";
    if (target === "b24.agent_unlinked") return "отвязка агента в Битрикс24";
    if (String(target || "").indexOf("stage:") === 0) {
      var code = String(target).slice(6);
      var st = (stages || []).find(function (s) { return s.code === code; });
      return st ? "этап «" + st.title + "»" : "этап " + code;
    }
    if (target === "second_rule") return "второй ответ на «Решении»";
    var row = (actions || []).find(function (a) { return a.code === target; });
    return row ? row.title : target;
  }

  function settingsTabsHtml() {
    return '<nav class="ork-settings-tabs" aria-label="Разделы настроек">' +
      SETTINGS_TAB_KEYS.map(function (key) {
        return '<button type="button" class="ork-settings-tab' + (settingsTab === key ? " ork-settings-tab--active" : "") +
          '" data-settings-tab="' + key + '">' + esc(SETTINGS_TAB_LABELS[key]) + "</button>";
      }).join("") + "</nav>";
  }

  function lkRoleLabelForUser(userId, opts) {
    var u = (opts.users || []).find(function (x) { return x.id === userId; });
    if (!u) return "";
    return u.role_label || LK_ROLE_LABELS[u.role] || u.role || "";
  }

  function activeOrkStaffItems(items) {
    return (items || []).filter(function (row) {
      return row.active !== false && (row.roles || []).length;
    });
  }

  function orkMenuPreviewForRoles(roles, factoryCoordinator) {
    if (!roles || !roles.length) return "—";
    var labels = {};
    function add(x) { labels[x] = true; }
    add("Согласования");
    if (roles.indexOf("ork_head") >= 0 || roles.indexOf("ork_admin") >= 0) {
      add("Рекламации");
      add("Дашборд");
      add("Агенты");
      add("Настройка");
      return Object.keys(labels).join(", ");
    }
    if (roles.indexOf("ork_executor") >= 0 || roles.indexOf("sales_head") >= 0) {
      add("Рекламации");
      add("Агенты");
    }
    if (roles.indexOf("project_expert") >= 0) add("Рекламации (свои направления)");
    if (roles.indexOf("factory_coordinator") >= 0 || factoryCoordinator) add("Рекламации (этапы фабрики)");
    return Object.keys(labels).join(", ");
  }

  function employeeMatchesQuery(row, meta, q, opts) {
    if (!q) return true;
    var needle = q.toLowerCase();
    if ((row.full_name || "").toLowerCase().indexOf(needle) >= 0) return true;
    var lk = lkRoleLabelForUser(row.user_id, opts).toLowerCase();
    if (lk && lk.indexOf(needle) >= 0) return true;
    var roles = meta.roles || [];
    var hitRole = (row.roles || []).some(function (code) {
      var r = roles.find(function (x) { return x.code === code; });
      return (r && r.label || code).toLowerCase().indexOf(needle) >= 0;
    });
    if (hitRole) return true;
    var cats = meta.categories || [];
    return (row.categories || []).some(function (code) {
      var c = cats.find(function (x) { return x.code === code; });
      var label = c ? (c.label || c.code) : code;
      return String(label).toLowerCase().indexOf(needle) >= 0;
    });
  }

  var settingsEmployeeFormDraft = null;

  function readEmployeeFormFromDom(formRoot, userId) {
    var roles = [];
    var categories = [];
    formRoot.querySelectorAll("[data-emp-role].ork-role-tag--on").forEach(function (t) {
      roles.push(t.getAttribute("data-emp-role"));
    });
    formRoot.querySelectorAll("[data-emp-cat].ork-role-tag--on").forEach(function (t) {
      categories.push(t.getAttribute("data-emp-cat"));
    });
    var factoryCb = formRoot.querySelector("[data-emp-factory]");
    var b24El = formRoot.querySelector("[data-emp-b24]");
    return {
      user_id: userId,
      roles: roles,
      categories: categories,
      factory_coordinator: !!(factoryCb && factoryCb.checked),
      b24: b24El ? String(b24El.value || "") : "",
    };
  }

  function employeeFormState(userId, baseRow) {
    if (settingsEmployeeFormDraft && settingsEmployeeFormDraft.user_id === userId) {
      return settingsEmployeeFormDraft;
    }
    if (!baseRow) {
      return { user_id: userId, roles: [], categories: [], factory_coordinator: false, b24: "" };
    }
    return {
      user_id: userId,
      roles: (baseRow.roles || []).slice(),
      categories: (baseRow.categories || []).slice(),
      factory_coordinator: !!baseRow.factory_coordinator,
      b24: String(baseRow.ork_b24_user_id || baseRow.user_b24_user_id || ""),
    };
  }

  function renderEmployeeForm(formState, meta, opts, mode) {
    var rolesMeta = meta.roles || [];
    var categories = meta.categories || [];
    var selectedRoles = (formState && formState.roles) ? formState.roles.slice() : [];
    var selectedCats = (formState && formState.categories) ? formState.categories.slice() : [];
    var factory = formState && formState.factory_coordinator;
    var b24 = formState ? String(formState.b24 || "") : "";
    var showCats = selectedRoles.indexOf("project_expert") >= 0;
    var roleTags = rolesMeta.map(function (r) {
      var on = selectedRoles.indexOf(r.code) >= 0;
      return '<button type="button" class="ork-role-tag' + (on ? " ork-role-tag--on" : "") +
        '" data-emp-role="' + esc(r.code) + '">' + esc(r.label) + "</button>";
    }).join("");
    var catTags = showCats ? categories.map(function (c) {
      var on = selectedCats.indexOf(c.code) >= 0;
      return '<button type="button" class="ork-role-tag' + (on ? " ork-role-tag--on" : "") +
        '" data-emp-cat="' + esc(c.code) + '">' + esc(c.label || c.code) + "</button>";
    }).join("") : "";
    var catBlock = showCats
      ? '<div class="ork-emp-form__row"><span class="ork-field__label">Направления</span><div class="ork-emp-form__tags">' + catTags + "</div></div>"
      : "";
    var factoryBlock = showCats
      ? '<label class="ork-check"><input type="checkbox" data-emp-factory' + (factory ? " checked" : "") +
        '> Координатор фабрики (стадии «Ф»)</label>'
      : "";
    var menuPreview = orkMenuPreviewForRoles(selectedRoles, factory);
    return '<div class="ork-emp-form" data-emp-form="1">' +
      '<div class="ork-emp-form__row"><span class="ork-field__label">Роли</span><div class="ork-emp-form__tags">' + roleTags + "</div></div>" +
      catBlock +
      factoryBlock +
      '<label class="ork-field ork-field--compact"><span class="ork-field__label">ID в Битрикс24</span>' +
      '<input class="field__input" data-emp-b24 inputmode="numeric" pattern="[0-9]*" value="' + esc(b24) + '"></label>' +
      '<p class="ork-muted ork-emp-menu-preview">Увидит в меню «ОРК»: <span data-emp-menu-preview>' + esc(menuPreview) + "</span></p>" +
      '<p class="ork-emp-form__err clients-hidden" data-emp-form-err role="alert"></p>' +
      '<div class="ork-emp-form__btns">' +
      '<button type="button" class="workspace-button workspace-button--primary" data-emp-save>' +
      (mode === "add" ? "Добавить" : "Сохранить") + "</button>" +
      '<button type="button" class="workspace-button workspace-button--secondary" data-emp-cancel>Отмена</button>' +
      (mode === "edit" ? '<button type="button" class="workspace-button workspace-button--secondary" data-emp-remove>Убрать из ОРК</button>' : "") +
      "</div></div>";
  }

  function renderEmployeesTab(meta, opts, canManage) {
    if (!meta) {
      return '<p class="ork-muted">Список сотрудников ОРК доступен руководителю ОРК и администратору раздела.</p>';
    }
    var staff = activeOrkStaffItems(meta.items);
    var filtered = staff.filter(function (row) { return employeeMatchesQuery(row, meta, settingsEmployeesQuery, opts); });
    var readOnlyNote = canManage ? "" : '<p class="ork-muted">Меняют администратор и руководитель ОРК.</p>';
    var addBlock = "";
    if (canManage && settingsEmployeeAddOpen) {
      var inList = {};
      staff.forEach(function (s) { inList[s.user_id] = true; });
      var candidates = (opts.users || []).filter(function (u) { return !inList[u.id]; });
      var pickQ = settingsEmployeesQuery.toLowerCase();
      var picks = candidates.filter(function (u) {
        if (!pickQ) return true;
        return u.full_name.toLowerCase().indexOf(pickQ) >= 0 ||
          (u.role_label || "").toLowerCase().indexOf(pickQ) >= 0;
      }).slice(0, 40);
      addBlock = '<section class="ork-settings-card ork-emp-add"><h3 class="ork-h2">Добавить сотрудника</h3>' +
        '<div class="ork-emp-add__pick">' + picks.map(function (u) {
          return '<button type="button" class="ork-emp-add__user" data-emp-pick="' + esc(u.id) + '">' +
            esc(u.full_name) + '<span class="ork-muted">' + esc(u.role_label || "") + "</span></button>";
        }).join("") + (picks.length ? "" : '<p class="ork-muted">Никого не найдено.</p>') + "</div>" +
        (settingsEmployeeEditId === "__add__"
          ? renderEmployeeForm(employeeFormState(settingsEmployeeDraft && settingsEmployeeDraft.user_id, settingsEmployeeDraft), meta, opts, "add")
          : "") +
        "</section>";
    }
    var listBody = buildEmployeeRowsHtml(filtered, meta, opts, canManage) ||
      employeesListEmptyMessage(staff.length, filtered.length, settingsEmployeesQuery);
    var addBtn = canManage
      ? '<button type="button" class="workspace-button workspace-button--secondary" id="ork-emp-add-btn">Добавить сотрудника</button>'
      : "";
    return '<div class="ork-settings-layout ork-emp-layout">' +
      '<div class="ork-settings-main">' + readOnlyNote +
      '<div class="ork-emp-toolbar"><h3 class="ork-h2">В ОРК ' + staff.length + "</h3>" +
      '<label class="ork-field ork-emp-search"><span class="visually-hidden">Поиск</span>' +
      '<input type="search" class="field__input" id="ork-emp-search" placeholder="Имя, роль или направление" value="' +
      esc(settingsEmployeesQuery) + '"></label>' + addBtn + "</div>" +
      addBlock +
      '<div class="ork-emp-list" id="ork-emp-list">' + listBody + "</div></div>" +
      '<aside class="ork-settings-aside">' +
      '<section class="ork-settings-card"><h3 class="ork-h2">Кто видит раздел «ОРК»</h3>' +
      "<p class=\"ork-muted\">Сотрудники из этого списка, администратор и директор. У остальных раздела в меню нет, рекламации им не видны. Согласующий не из списка видит только «Согласования», пока к нему есть запросы.</p></section>" +
      '<section class="ork-settings-card"><h3 class="ork-h2">Что открывает роль</h3>' +
      "<ul class=\"ork-stages-help__list\">" +
      "<li><strong>Руководитель ОРК</strong> и <strong>Администратор раздела</strong>: все пункты.</li>" +
      "<li><strong>Исполнитель ОРК</strong> и <strong>Руководитель продаж</strong>: согласования, все рекламации, агенты.</li>" +
      "<li><strong>Эксперт проекта</strong>: согласования и рекламации своих направлений.</li>" +
      "<li><strong>Координатор фабрики</strong>: согласования и рекламации на этапах фабрики.</li>" +
      "<li><strong>Менеджер клиента</strong>: только согласования.</li></ul>" +
      '<p class="ork-muted">Ролей может быть несколько, доступ складывается.</p></section></aside></div>';
  }

  var settingsEmployeeDraft = null;

  function employeesListEmptyMessage(staffCount, filteredCount, query) {
    if (filteredCount > 0) return "";
    if (String(query || "").trim()) return '<p class="ork-muted">Ничего не найдено.</p>';
    return '<p class="ork-muted">В ОРК пока никого нет.</p>';
  }

  function buildEmployeeRowsHtml(filtered, meta, opts, canManage) {
    return (filtered || []).map(function (row) {
      var b24 = row.ork_b24_user_id || row.user_b24_user_id;
      var lkLabel = lkRoleLabelForUser(row.user_id, opts);
      var roleTags = (row.roles || []).map(function (code) {
        var r = (meta.roles || []).find(function (x) { return x.code === code; });
        return '<span class="ork-emp-chip">' + esc(r ? r.label : code) + "</span>";
      }).join("");
      var catTags = (row.categories || []).map(function (code) {
        var c = (meta.categories || []).find(function (x) { return x.code === code; });
        return '<span class="ork-emp-chip ork-emp-chip--muted">' + esc(c ? (c.label || c.code) : code) + "</span>";
      }).join("");
      var editBtn = canManage
        ? '<button type="button" class="ork-emp-edit" data-emp-edit="' + esc(row.user_id) + '" aria-label="Изменить"></button>'
        : "";
      var expanded = settingsEmployeeEditId === row.user_id
        ? renderEmployeeForm(employeeFormState(row.user_id, row), meta, opts, "edit")
        : "";
      return '<div class="ork-emp-row" data-emp-row="' + esc(row.user_id) + '">' +
        '<div class="ork-emp-row__main">' +
        '<div class="ork-emp-row__who"><strong>' + esc(row.full_name) + "</strong>" +
        '<span class="ork-muted">' + esc(lkLabel || "—") + (b24 ? " · ID Б24 " + esc(String(b24)) : "") + "</span></div>" +
        '<div class="ork-emp-row__tags">' + roleTags + catTags + editBtn + "</div></div>" + expanded + "</div>";
    }).join("");
  }

  function updateEmployeesListOnly(el, meta, opts, canManage) {
    var staff = activeOrkStaffItems(meta.items);
    var filtered = staff.filter(function (row) { return employeeMatchesQuery(row, meta, settingsEmployeesQuery, opts); });
    var listEl = el.querySelector("#ork-emp-list");
    if (!listEl) return;
    listEl.innerHTML = buildEmployeeRowsHtml(filtered, meta, opts, canManage) ||
      employeesListEmptyMessage(staff.length, filtered.length, settingsEmployeesQuery);
    bindEmployeeRowActions(el, meta, opts, canManage);
  }

  function bindEmployeesPanel(el, meta, opts, canManage) {
    if (!meta) return;
    var search = el.querySelector("#ork-emp-search");
    if (search) search.addEventListener("input", function () {
      var caret = search.selectionStart;
      var caretEnd = search.selectionEnd;
      settingsEmployeesQuery = search.value || "";
      updateEmployeesListOnly(el, meta, opts, canManage);
      var again = el.querySelector("#ork-emp-search");
      if (again) {
        again.focus();
        try { again.setSelectionRange(caret, caretEnd); } catch (_e) { /* ignore */ }
      }
    });
    if (!canManage) return;
    var addBtn = el.querySelector("#ork-emp-add-btn");
    if (addBtn) addBtn.addEventListener("click", function () {
      settingsEmployeeAddOpen = true;
      settingsEmployeeEditId = null;
      settingsEmployeeFormDraft = null;
      settingsEmployeeDraft = { roles: [], categories: [], factory_coordinator: false };
      renderSettingsEditor();
    });
    el.querySelectorAll("[data-emp-pick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-emp-pick");
        var u = (opts.users || []).find(function (x) { return x.id === id; });
        settingsEmployeeEditId = "__add__";
        settingsEmployeeFormDraft = null;
        settingsEmployeeDraft = {
          user_id: id,
          full_name: u ? u.full_name : "",
          roles: [],
          categories: [],
          factory_coordinator: false,
        };
        renderSettingsEditor();
      });
    });
    bindEmployeeRowActions(el, meta, opts, canManage);
  }

  function bindEmployeeRowActions(el, meta, opts, canManage) {
    if (!canManage) return;
    el.querySelectorAll("[data-emp-edit]").forEach(function (btn) {
      if (btn.getAttribute("data-emp-edit-bound")) return;
      btn.setAttribute("data-emp-edit-bound", "1");
      btn.addEventListener("click", function () {
        settingsEmployeeEditId = btn.getAttribute("data-emp-edit");
        settingsEmployeeAddOpen = false;
        settingsEmployeeFormDraft = null;
        renderSettingsEditor();
      });
    });
    el.querySelectorAll("[data-emp-form]").forEach(function (formRoot) {
      if (formRoot.getAttribute("data-emp-form-bound")) return;
      formRoot.setAttribute("data-emp-form-bound", "1");
      var rowEl = formRoot.closest("[data-emp-row]");
      var addSection = formRoot.closest(".ork-emp-add");
      var userId = rowEl ? rowEl.getAttribute("data-emp-row") : (settingsEmployeeDraft && settingsEmployeeDraft.user_id);
      var errEl = formRoot.querySelector("[data-emp-form-err]");
      var selectedRoles = [];
      var selectedCats = [];
      function readRoles() {
        selectedRoles = [];
        formRoot.querySelectorAll("[data-emp-role].ork-role-tag--on").forEach(function (t) {
          selectedRoles.push(t.getAttribute("data-emp-role"));
        });
      }
      function readCats() {
        selectedCats = [];
        formRoot.querySelectorAll("[data-emp-cat].ork-role-tag--on").forEach(function (t) {
          selectedCats.push(t.getAttribute("data-emp-cat"));
        });
      }
      function refreshMenuPreview() {
        readRoles();
        var factory = formRoot.querySelector("[data-emp-factory]") && formRoot.querySelector("[data-emp-factory]").checked;
        var prev = formRoot.querySelector("[data-emp-menu-preview]");
        if (prev) prev.textContent = orkMenuPreviewForRoles(selectedRoles, factory);
      }
      formRoot.querySelectorAll("[data-emp-role]").forEach(function (tag) {
        tag.addEventListener("click", function () {
          tag.classList.toggle("ork-role-tag--on");
          readRoles();
          var showCats = selectedRoles.indexOf("project_expert") >= 0;
          var catRow = formRoot.querySelector("[data-emp-cat]");
          var factoryInput = formRoot.querySelector("[data-emp-factory]");
          settingsEmployeeFormDraft = readEmployeeFormFromDom(formRoot, userId);
          if (!showCats) settingsEmployeeFormDraft.factory_coordinator = false;
          if ((showCats && !catRow) || (!showCats && catRow) || (showCats && !factoryInput) || (!showCats && factoryInput)) {
            renderSettingsEditor();
          } else {
            refreshMenuPreview();
          }
        });
      });
      formRoot.querySelectorAll("[data-emp-cat]").forEach(function (tag) {
        tag.addEventListener("click", function () {
          tag.classList.toggle("ork-role-tag--on");
          settingsEmployeeFormDraft = readEmployeeFormFromDom(formRoot, userId);
        });
      });
      var factoryCb = formRoot.querySelector("[data-emp-factory]");
      if (factoryCb) factoryCb.addEventListener("change", function () {
        settingsEmployeeFormDraft = readEmployeeFormFromDom(formRoot, userId);
        refreshMenuPreview();
      });
      var b24Input = formRoot.querySelector("[data-emp-b24]");
      if (b24Input) b24Input.addEventListener("input", function () {
        settingsEmployeeFormDraft = readEmployeeFormFromDom(formRoot, userId);
      });
      function showErr(msg) {
        if (!errEl) return;
        if (!msg) { errEl.textContent = ""; errEl.classList.add("clients-hidden"); return; }
        errEl.textContent = msg;
        errEl.classList.remove("clients-hidden");
      }
      var cancel = formRoot.querySelector("[data-emp-cancel]");
      if (cancel) cancel.addEventListener("click", function () {
        settingsEmployeeEditId = null;
        settingsEmployeeAddOpen = false;
        settingsEmployeeDraft = null;
        settingsEmployeeFormDraft = null;
        renderSettingsEditor();
      });
      var removeBtn = formRoot.querySelector("[data-emp-remove]");
      if (removeBtn) removeBtn.addEventListener("click", function () {
        if (!userId) return;
        if (!window.confirm("Убрать сотрудника из ОРК? Он потеряет доступ к разделу после сохранения.")) return;
        var profileRow = (meta.items || []).find(function (r) { return r.user_id === userId; });
        if (!profileRow) { showErr("Не найден профиль сотрудника."); return; }
        var roles = (profileRow.roles || []).length
          ? profileRow.roles.slice()
          : (profileRow.ork_role ? [profileRow.ork_role] : []);
        if (!roles.length) roles = ["client_manager"];
        var cats = (profileRow.categories || []).slice();
        var b24Raw = profileRow.ork_b24_user_id || profileRow.user_b24_user_id;
        if (!b24Raw) { showErr("У сотрудника нет ID Б24 для отключения профиля."); return; }
        removeBtn.disabled = true;
        request("/api/ork/admin/profiles/" + encodeURIComponent(userId), {
          method: "PUT",
          body: {
            ork_role: roles[0],
            ork_roles: roles,
            expert_categories: cats,
            categories: cats,
            factory_coordinator: !!profileRow.factory_coordinator,
            b24_user_id: Number(b24Raw),
            active: false,
          },
        })
          .then(function () {
            settingsEmployeeEditId = null;
            settingsEmployeeFormDraft = null;
            return loadSettings();
          })
          .catch(function (err) { showErr((err && err.message) || "Не удалось убрать из ОРК."); })
          .then(function () { removeBtn.disabled = false; });
      });
      var save = formRoot.querySelector("[data-emp-save]");
      if (save) save.addEventListener("click", function () {
        readRoles();
        readCats();
        if (!selectedRoles.length) { showErr("Выберите хотя бы одну роль."); return; }
        if (selectedRoles.indexOf("project_expert") >= 0 && !selectedCats.length) {
          showErr("Эксперту нужно хотя бы одно направление.");
          return;
        }
        var b24Raw = (formRoot.querySelector("[data-emp-b24]") || {}).value;
        if (!/^\d+$/.test(String(b24Raw || "").trim())) { showErr("Укажите ID в Битрикс24 (только цифры)."); return; }
        var b24 = Number(String(b24Raw).trim());
        var body = {
          ork_role: selectedRoles[0],
          ork_roles: selectedRoles,
          expert_categories: selectedCats,
          categories: selectedCats,
          factory_coordinator: factoryCb && factoryCb.checked,
          b24_user_id: b24,
          active: true,
        };
        if (!userId) { showErr("Выберите сотрудника."); return; }
        showErr("");
        save.disabled = true;
        request("/api/ork/admin/profiles/" + encodeURIComponent(userId), { method: "PUT", body: body })
          .then(function () {
            settingsEmployeeEditId = null;
            settingsEmployeeAddOpen = false;
            settingsEmployeeDraft = null;
            settingsEmployeeFormDraft = null;
            return loadSettings();
          })
          .catch(function (err) { showErr((err && err.message) || "Не удалось сохранить."); })
          .then(function () { save.disabled = false; });
      });
    });
  }

  function renderApprovalsTab(data, opts, canAppr) {
    if (!canAppr || !data) return "";
    var withConf = [];
    var without = [];
    (data.actions || []).forEach(function (a) {
      if (a.requires_approval !== false && a.approver_kind !== "none") withConf.push(a);
      else without.push(a);
    });
    var second = data.second || {};
    return '<div class="ork-settings-layout">' +
      '<div class="ork-settings-main">' +
      '<table class="ork-settings-table"><thead><tr><th>Действие агента</th><th>Кто подтверждает</th></tr></thead><tbody>' +
      withConf.map(function (a) {
        var catMap = a.by_category || {};
        var hasCat = APPROVAL_CATEGORY_CODES.some(function (c) { return catMap[c]; });
        var open = settingsCategoryOpen[a.code] !== undefined ? settingsCategoryOpen[a.code] : hasCat;
        var catInner = open && !String(a.code).startsWith("SRV_")
          ? APPROVAL_CATEGORY_CODES.filter(function (cat) {
              if (cat === "SRV" && !String(a.code).startsWith("SRV")) return false;
              if (cat !== "SRV" && String(a.code).startsWith("SRV_")) return false;
              return !(cat === "SRV" && String(a.code).startsWith("SRV_"));
            }).map(function (cat) {
              var rule = catMap[cat];
              var label = rule
                ? approverDisplay({ approver_kind: rule.approver_kind, approver_role: rule.approver_role, approver_user_id: rule.approver_user_id, requires_approval: true }, opts)
                : "Как общий";
              var cls = rule ? (rule.broken ? " ork-picker__label--broken" : "") : " ork-picker__label--muted";
              var pickCls = rule && rule.broken ? " ork-picker--broken" : "";
              var errHint = rule && rule.broken
                ? '<span class="ork-settings-category-row__hint ork-settings-category-row__hint--err">Сотрудник недоступен, действует общее правило</span>'
                : "";
              return '<div class="ork-settings-category-row"><span class="ork-settings-category-row__name">' + esc(CATEGORY_LABELS[cat] || cat) +
                '</span><button type="button" class="ork-picker ork-settings-category-row__pick' + pickCls + '"' +
                ' data-category-action="' + esc(a.code) + '" data-category="' + cat + '"><span class="ork-picker__label' + cls + '">' +
                esc(label) + '</span><span class="ork-picker__chev" aria-hidden="true"></span></button>' + errHint + "</div>";
            }).join("")
          : "";
        var catRows = open && catInner
          ? '<tr class="ork-settings-row ork-settings-row--category" data-category-parent="' + esc(a.code) + '"><td colspan="2">' + catInner + "</td></tr>"
          : "";
        var catToggle = String(a.code).startsWith("SRV_") ? "" :
          '<button type="button" class="ork-link-dotted" data-toggle-categories="' + esc(a.code) + '">' +
          esc(open ? "Один на все направления" : "По направлениям") + "</button>";
        return '<tr class="ork-settings-row"><td class="ork-settings-row__action"><strong>' + esc(a.title) +
          '</strong><span class="ork-muted">' + esc(a.description) + "</span>" + catToggle + "</td>" +
          '<td class="ork-settings-row__pick">' + pickerButton(approverDisplay(a, opts), ' data-action="' + esc(a.code) + '"') + "</td></tr>" +
          catRows;
      }).join("") + "</tbody></table>" +
      '<details class="ork-settings-none">' +
      '<summary class="ork-settings-none__summary"><span class="ork-settings-none__title">Без подтверждения</span>' +
      '<span class="ork-settings-none__count">' + without.length + '</span><span class="ork-settings-none__chev" aria-hidden="true"></span></summary>' +
      '<ul class="ork-settings-none__list">' +
      (without.length
        ? without.map(function (a) {
          return "<li><strong>" + esc(a.title) + '</strong><span class="ork-muted">' + esc(a.description) + "</span></li>";
        }).join("")
        : '<li class="ork-muted">Все действия требуют подтверждения.</li>') +
      "</ul></details></div>" +
      '<aside class="ork-settings-aside">' +
      '<section class="ork-settings-card"><h3 class="ork-h2">Второй ответ на «Решении» и списании</h3>' +
      pickerButton(approverDisplay({ approver_kind: second.approver_kind, approver_role: second.approver_role, approver_user_id: second.approver_user_id, requires_approval: true }, opts), ' data-second="1"') +
      '<p class="ork-muted">Подключается при любом из условий, для списания только по сумме от порога. Если ответы разошлись, решает второй ответ.</p>' +
      '<label class="ork-check"><input type="checkbox" data-second-flag="on_threshold"' + (second.on_threshold ? " checked" : "") + "> Сумма от порога</label>" +
      '<span class="ork-settings-threshold-wrap"><input type="number" class="field__input ork-settings-threshold" value="' +
      esc(String(data.thresholdRub || 20000)) + '"> ₽</span>' +
      '<label class="ork-check"><input type="checkbox" data-second-flag="on_top_or_key"' + (second.on_top_or_key ? " checked" : "") + "> ТОП или ключевой клиент</label>" +
      '<label class="ork-check"><input type="checkbox" data-second-flag="on_repeat"' + (second.on_repeat ? " checked" : "") + "> Повторная рекламация</label></section>" +
      '<section class="ork-settings-card"><h3 class="ork-h2">Как приходит запрос</h3>' +
      "<p class=\"ork-muted\">Запрос всегда приходит в личный кабинет, а также в MAX и Telegram, если подключены в профиле. " +
      "Менеджеры, региональные менеджеры и РОП видят запросы только по своим клиентам.</p></section></aside></div>";
  }

  function webhookEventLabel(eventType) {
    if (!eventType) return "—";
    return WEBHOOK_EVENT_LABELS[eventType] || "Другое событие";
  }

  function webhookEventLabelTitle(eventType) {
    if (!eventType || WEBHOOK_EVENT_LABELS[eventType]) return "";
    return eventType;
  }

  function webhookEventFilterOptionsHtml() {
    var codes = Object.keys(WEBHOOK_EVENT_LABELS).sort(function (a, b) {
      return WEBHOOK_EVENT_LABELS[a].localeCompare(WEBHOOK_EVENT_LABELS[b], "ru");
    });
    return '<option value="">Все события</option>' + codes.map(function (code) {
      return '<option value="' + esc(code) + '">' + esc(WEBHOOK_EVENT_LABELS[code]) + "</option>";
    }).join("");
  }

  function webhookDeliveryStatusLabel(row) {
    if (row.status === "delivered") return "Доставлено";
    if ((row.attempts || 0) > 0 || row.status === "failed") return "Повтор";
    return "В очереди";
  }

  function renderConnectionTab(data, opts, canAppr, canTech) {
    if (!canAppr || !data) return "";
    var readOnly = canTech ? "" : '<p class="ork-muted">Меняет администратор.</p>';
    var notifyDisabled = canTech ? "" : " disabled";
    return '<div class="ork-settings-layout">' +
      '<div class="ork-settings-main">' +
      renderExecutorCard(data) +
      renderB24AgentsCard(meCache && meCache.user && meCache.user.isAdmin) +
      '<section class="ork-settings-card"><h3 class="ork-h2">Доставка исполнителю</h3>' + readOnly +
      (canTech
        ? '<div class="ork-webhook-toolbar"><label class="ork-field"><span class="ork-field__label">Событие</span>' +
          '<select class="field__input" id="ork-webhook-event-filter">' + webhookEventFilterOptionsHtml() + "</select></label>" +
          '<button type="button" class="workspace-button workspace-button--secondary" id="ork-webhook-refresh">Обновить</button>' +
          '<button type="button" class="workspace-button workspace-button--secondary" id="ork-webhook-test">Проверить связь</button></div>'
        : "") +
      '<ul class="ork-audit ork-webhook-audit" id="ork-webhook-log"></ul></section></div>' +
      '<aside class="ork-settings-aside">' +
      '<section class="ork-settings-card"><h3 class="ork-h2">Копии администратору</h3>' + readOnly +
      '<label class="ork-check"><input type="checkbox" id="ork-admin-copy-enabled"' + (data.adminNotifyCopy !== false ? " checked" : "") + notifyDisabled +
      "> Дублировать все уведомления ОРК</label>" +
      '<p class="ork-muted">Копия для сведения, без кнопок решения.</p>' +
      '<label class="ork-field"><span class="ork-field__label">Кому</span>' +
      '<select class="field__input" id="ork-admin-copy-user"' + notifyDisabled + ">" +
      (opts.users || []).map(function (u) {
        var sel = data.adminNotifyUser && data.adminNotifyUser.id === u.id ? " selected" : "";
        return '<option value="' + esc(u.id) + '"' + sel + ">" + esc(u.full_name) + "</option>";
      }).join("") +
      "</select></label></section></aside></div>";
  }

  function auditJournalSection(row) {
    if (row.section) return row.section;
    if (String(row.target || "").indexOf("stage:") === 0) return "stages";
    return "approvals";
  }

  function connectionAuditLabel(row) {
    var code = String(row.agent_code || row.target || "");
    var details = row.details && typeof row.details === "object" ? row.details : {};
    if (row.action === "b24.agent_unlinked") return "отвязка агента «" + code + "»";
    if (row.action === "b24.agent_linked") {
      var n = details.b24_user_id != null ? " №" + details.b24_user_id : "";
      return "привязка агента «" + code + "»" + n;
    }
    return auditActionLabel(row.action || row.target, null, null);
  }

  function auditJournalSectionLabel(section) {
    if (section === "stages") return "Этапы";
    if (section === "employees") return "Сотрудники";
    if (section === "connection") return "Подключение";
    return "Согласования";
  }

  function renderJournalTab(data) {
    var apprRows = (settingsBundle.audit || []).map(function (row) {
      return {
        created_at: row.created_at,
        actor_name: row.actor_name,
        target: row.target,
        section: auditJournalSection(row),
        label: auditActionLabel(row.target, data && data.actions, settingsBundle.stages && settingsBundle.stages.items),
      };
    });
    var connRows = (settingsBundle.connectionAudit || []).map(function (row) {
      return {
        created_at: row.created_at,
        actor_name: row.actor_name,
        target: row.target,
        section: "connection",
        label: connectionAuditLabel(row),
      };
    });
    var rows = apprRows.concat(connRows).sort(function (a, b) {
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
    var filters = [
      { id: "all", label: "Все" },
      { id: "approvals", label: "Согласования" },
      { id: "employees", label: "Сотрудники" },
      { id: "stages", label: "Этапы" },
      { id: "connection", label: "Подключение" },
    ];
    var filterBtns = filters.map(function (f) {
      return '<button type="button" class="ork-settings-tab' + (settingsJournalFilter === f.id ? " ork-settings-tab--active" : "") +
        '" data-journal-filter="' + f.id + '">' + esc(f.label) + "</button>";
    }).join("");
    var filtered = rows.filter(function (row) {
      if (settingsJournalFilter === "all") return true;
      if (settingsJournalFilter === "employees") return false;
      return row.section === settingsJournalFilter;
    });
    var listHtml;
    if (settingsJournalFilter === "employees") {
      listHtml = '<li class="ork-audit-empty">В этом разделе изменений не было.</li>';
    } else if (!filtered.length) {
      listHtml = '<li class="ork-audit-empty">' +
        (settingsJournalFilter === "all" ? "Изменений пока нет" : "В этом разделе изменений не было.") + "</li>";
    } else {
      listHtml = filtered.slice(0, 80).map(function (row) {
        return "<li><span class=\"ork-muted\">" + fmtDate(row.created_at) + "</span> " +
          esc(row.label) + " · " + esc(row.actor_name) +
          ' <span class="ork-muted">· ' + esc(auditJournalSectionLabel(row.section)) + "</span></li>";
      }).join("");
    }
    return '<section class="ork-settings-card"><div class="ork-settings-tabs ork-journal-filters" role="group" aria-label="Фильтр журнала">' +
      filterBtns + "</div>" +
      '<ul class="ork-audit ork-journal-list">' + listHtml + "</ul></section>";
  }

  function bindConnectionPanel(el, canTech) {
    if (!canTech) return;
    function loadWebhookLog() {
      var filterEl = el.querySelector("#ork-webhook-event-filter");
      var listEl = el.querySelector("#ork-webhook-log");
      if (!listEl) return;
      var q = filterEl && filterEl.value ? "?event=" + encodeURIComponent(filterEl.value) : "";
      request("/api/ork/settings/webhook-deliveries" + q).then(function (r) {
        listEl.innerHTML = (r.items || []).slice(0, 20).map(function (row) {
          var statusCls = row.status === "delivered" ? " ork-webhook-status--ok" : " ork-webhook-status--retry";
          var labelTitle = webhookEventLabelTitle(row.event_type);
          var labelHtml = labelTitle
            ? '<span title="' + esc(labelTitle) + '">' + esc(webhookEventLabel(row.event_type)) + "</span>"
            : esc(webhookEventLabel(row.event_type));
          var claimHtml = row.claim_no ? " · №" + esc(String(row.claim_no)) : "";
          return "<li><span class=\"ork-muted\">" + fmtDate(row.created_at) + "</span> " +
            labelHtml + claimHtml + " · " +
            '<span class="ork-webhook-status' + statusCls + '">' + esc(webhookDeliveryStatusLabel(row)) + "</span></li>";
        }).join("") || '<li class="ork-audit-empty">Событий пока нет</li>';
      }).catch(function () { listEl.innerHTML = '<li class="ork-muted">Не удалось загрузить журнал</li>'; });
    }
    var filterEl = el.querySelector("#ork-webhook-event-filter");
    if (filterEl) filterEl.addEventListener("change", loadWebhookLog);
    var refreshBtn = el.querySelector("#ork-webhook-refresh");
    if (refreshBtn) refreshBtn.addEventListener("click", loadWebhookLog);
    var testBtn = el.querySelector("#ork-webhook-test");
    if (testBtn) testBtn.addEventListener("click", function () {
      request("/api/ork/settings/webhook-test", { method: "POST", body: {} }).then(loadWebhookLog)
        .catch(function (err) { settingsShowError((err && err.message) || "Не удалось отправить тест."); });
    });
    loadWebhookLog();
  }

  function bindAdminNotifyPanel(el, canTech) {
    if (!canTech) return;
    var copyEn = el.querySelector("#ork-admin-copy-enabled");
    var copyUser = el.querySelector("#ork-admin-copy-user");
    function saveAdminNotify() {
      if (!copyEn || !copyUser) return;
      request("/api/ork/settings/admin-notify", {
        method: "PUT",
        body: { admin_notify_copy: copyEn.checked, admin_notify_user_id: copyUser.value },
      }).catch(function (err) { settingsShowError((err && err.message) || "Не удалось сохранить копии админу."); });
    }
    if (copyEn) copyEn.addEventListener("change", saveAdminNotify);
    if (copyUser) copyUser.addEventListener("change", saveAdminNotify);
  }

  function renderSettingsEditor() {
    var el = document.getElementById("ork-settings");
    if (!el) return;
    var data = settingsBundle.data;
    var canAppr = meCache && meCache.user && meCache.user.canEditApprovalSettings;
    var canManageEmp = meCache && meCache.user && meCache.user.canManageExpertProfiles;
    var canTech = meCache && meCache.user && meCache.user.canEditTechnicalSettings;
  if (settingsTab === "approvals" && canAppr && !data) return;
    if (settingsTab === "employees" && !settingsBundle.profiles && !canAppr) return;
    var opts = settingsBundle.options || { positions: [], users: [] };
    var pickId = "ork-settings-pick";
    var tabBody = "";
    if (settingsTab === "approvals") tabBody = renderApprovalsTab(data, opts, canAppr);
    else if (settingsTab === "employees") tabBody = renderEmployeesTab(settingsBundle.profiles, opts, canManageEmp);
    else if (settingsTab === "stages") tabBody = settingsBundle.stages ? renderStagesSettingsPanel(settingsBundle.stages) : "";
    else if (settingsTab === "connection") tabBody = renderConnectionTab(data, opts, canAppr, canTech);
    else if (settingsTab === "journal") tabBody = renderJournalTab(data);
    el.innerHTML =
      '<p id="ork-settings-error" class="ork-settings-error clients-hidden" role="alert"></p>' +
      settingsTabsHtml() + tabBody +
      '<dialog id="' + pickId + '" class="ork-picker-dialog"><form method="dialog"><h3 class="ork-picker-dialog__title">Кто подтверждает</h3>' +
      '<p class="ork-picker-dialog__error clients-hidden" data-picker-error role="alert"></p>' +
      '<div class="ork-picker-search-wrap"><input type="search" class="field__input ork-picker-search" placeholder="Сотрудник или должность" data-picker-search></div>' +
      '<div data-picker-list class="ork-picker-list"></div><button type="submit" class="workspace-button workspace-button--secondary">Закрыть</button></form></dialog>';
    el.querySelectorAll("[data-settings-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        settingsTab = normalizeSettingsTab(btn.getAttribute("data-settings-tab"));
        if (settingsTab === "stages") stagesEditorState = { mode: "list", editing: null, creating: false };
        pushSettingsTabToUrl(settingsTab);
        showPanel(currentSection);
        renderSettingsEditor();
      });
    });
    el.querySelectorAll("[data-journal-filter]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        settingsJournalFilter = btn.getAttribute("data-journal-filter") || "all";
        renderSettingsEditor();
      });
    });
    if (canAppr && settingsTab === "approvals") bindSettingsUi(el, pickId, opts);
    if (settingsTab === "stages" && settingsBundle.stages) bindStagesEditor(el, settingsBundle.stages);
    if (settingsTab === "connection" && canAppr) {
      bindExecutorCard(el, data);
      bindB24AgentsCard(el, meCache && meCache.user && meCache.user.isAdmin);
      bindAdminNotifyPanel(el, canTech);
      bindConnectionPanel(el, canTech);
    }
    if (settingsTab === "employees") bindEmployeesPanel(el, settingsBundle.profiles, opts, canManageEmp);
  }
  function settingsShowError(msg) {
    var box = document.getElementById("ork-settings-error");
    if (!box) return;
    if (!msg) { box.textContent = ""; box.classList.add("clients-hidden"); return; }
    box.textContent = msg;
    box.classList.remove("clients-hidden");
    box.classList.remove("ork-settings-hint--ok");
  }

  function settingsShowSuccess(msg) {
    var box = document.getElementById("ork-settings-error");
    if (!box) return;
    if (!msg) { settingsShowError(""); return; }
    box.textContent = msg;
    box.classList.remove("clients-hidden");
    box.classList.add("ork-settings-hint--ok");
  }

  function bindSettingsUi(el, pickId, opts) {
    var dlg = document.getElementById(pickId);
    var currentAction = null;
    var isSecond = false;
    var isCategory = false;
    var currentCategoryCode = null;
    function openPicker(actionCode, second, categoryCode) {
      currentAction = actionCode;
      isSecond = !!second;
      isCategory = Boolean(categoryCode);
      currentCategoryCode = categoryCode || null;
      if (!dlg) return;
      var titleEl = dlg.querySelector(".ork-picker-dialog__title");
      if (titleEl) {
        titleEl.textContent = isSecond
          ? "Второй ответ на «Решении» и списании"
          : isCategory
            ? (CATEGORY_LABELS[currentCategoryCode] || currentCategoryCode)
            : "Кто подтверждает";
      }
      var list = dlg.querySelector("[data-picker-list]");
      var searchEl = dlg.querySelector("[data-picker-search]");
      if (searchEl) searchEl.value = "";
      var q = "";
      function pickerCurrentSelection() {
        var data = settingsBundle.data || {};
        if (isSecond) {
          var s = data.second || {};
          return {
            kind: s.approver_kind || "role",
            userId: s.approver_user_id || null,
            role: s.approver_role || null,
          };
        }
        var act = (data.actions || []).find(function (x) { return x.code === currentAction; });
        if (!act) return { kind: "inherit", userId: null, role: null };
        if (isCategory) {
          var rule = (act.by_category || {})[currentCategoryCode];
          if (!rule) return { kind: "inherit", userId: null, role: null };
          return {
            kind: rule.approver_kind,
            userId: rule.approver_user_id || null,
            role: rule.approver_role || null,
          };
        }
        if (act.requires_approval === false || act.approver_kind === "none") {
          return { kind: "none", userId: null, role: null };
        }
        return {
          kind: act.approver_kind,
          userId: act.approver_user_id || null,
          role: act.approver_role || null,
        };
      }
      function renderList() {
        var cur = pickerCurrentSelection();
        var needle = q.toLowerCase();
        var users = (opts.users || []).filter(function (u) { return userMatchesSearch(u, q); });
        var pos = (opts.positions || []).filter(function (p) { return positionMatchesSearch(p, q); });
        var actRow = (settingsBundle.data.actions || []).find(function (x) { return x.code === currentAction; });
        var actForInherit = isCategory ? actRow : null;
        var generalInherit = actForInherit ? approverDisplay(actForInherit, opts) : "—";
        var inheritCls = cur.kind === "inherit" ? " ork-picker-item--current" : "";
        var inheritBlock = isCategory && !needle
          ? buildPickerItem("Как общий", generalInherit, ' data-kind="inherit"', inheritCls)
          : "";
        var noneCls = cur.kind === "none" ? " ork-picker-item--none ork-picker-item--current" : " ork-picker-item--none";
        var noneHint = isCategory ? "" : "Агент не спрашивает";
        var noneBlock = isSecond || needle ? "" : buildPickerItem("Без подтверждения", noneHint, ' data-kind="none"', noneCls);
        list.innerHTML = inheritBlock + noneBlock +
          (pos.length ? '<p class="ork-picker-section">Должность</p>' + renderPickerPositions(pos, cur, "data-kind", "data-kind") : "") +
          (users.length ? '<p class="ork-picker-section">Сотрудник</p>' + renderPickerUsers(users, cur, "data-kind") : "");
        var errEl = dlg.querySelector("[data-picker-error]");
        list.querySelectorAll(".ork-picker-item").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var kind = btn.getAttribute("data-kind");
            var body = kind === "none"
              ? { approver_kind: "none", approver_user_id: null, approver_role: null }
              : kind === "user"
                ? { approver_kind: "user", approver_user_id: btn.getAttribute("data-user"), approver_role: null }
                : { approver_kind: "role", approver_role: btn.getAttribute("data-role"), approver_user_id: null };
            var path = isSecond
              ? "/api/ork/settings/approvals-second"
              : isCategory
                ? "/api/ork/settings/approvals/" + encodeURIComponent(currentAction) + "/category/" + encodeURIComponent(currentCategoryCode)
                : "/api/ork/settings/approvals/" + encodeURIComponent(currentAction);
            var method = kind === "inherit" && isCategory ? "DELETE" : "PUT";
            var reqBody = kind === "inherit" ? undefined : body;
            settingsShowError("");
            if (errEl) { errEl.textContent = ""; errEl.classList.add("clients-hidden"); }
            request(path, { method: method, body: reqBody }).then(function () { return loadSettings(); }).then(function () {
                var act = (settingsBundle.data.actions || []).find(function (x) { return x.code === currentAction; });
                var whoLabel = "выбранный сотрудник";
                if (kind === "inherit" && isCategory) {
                  whoLabel = act ? approverDisplay(act, opts) : "—";
                } else if (kind === "user") {
                  var picked = (opts.users || []).find(function (u) { return u.id === body.approver_user_id; });
                  if (picked) whoLabel = picked.full_name;
                } else if (kind === "role") {
                  whoLabel = ROLE_LABELS[body.approver_role] || body.approver_role || "должность";
                } else if (kind === "none") {
                  whoLabel = "без подтверждения";
                }
                var catPrefix = isCategory ? (CATEGORY_LABELS[currentCategoryCode] || currentCategoryCode) + ": " : "";
                var actTitle = act ? act.title : currentAction;
                var msg = isSecond
                  ? "Второй ответ на «Решении» и списании: " + whoLabel + ". Действует со следующего запроса."
                  : "«" + actTitle + "», " + catPrefix + "подтверждает " + whoLabel + ". Действует со следующего запроса.";
                if (isCategory || isSecond) {
                  var rowToast = isCategory
                    ? document.querySelector('[data-category-action="' + currentAction + '"][data-category="' + currentCategoryCode + '"]')
                    : document.querySelector("[data-second]");
                  settingsRowHintUnder(rowToast, msg, true);
                } else {
                  var mainBtn = document.querySelector('[data-action="' + currentAction + '"]');
                  if (mainBtn && mainBtn.closest(".ork-settings-row__pick")) {
                    var td = mainBtn.closest(".ork-settings-row__pick");
                    var hint = td.querySelector(".ork-settings-row__hint");
                    if (!hint) {
                      hint = document.createElement("span");
                      hint.className = "ork-muted ork-settings-row__hint ork-settings-hint--ok";
                      td.appendChild(hint);
                    } else hint.className = "ork-muted ork-settings-row__hint ork-settings-hint--ok";
                    hint.textContent = msg;
                  } else settingsShowSuccess(msg);
                }
                dlg.close();
              })
              .catch(function (err) {
                var text = (err && err.message) || "Не удалось сохранить.";
                if (errEl) { errEl.textContent = text; errEl.classList.remove("clients-hidden"); }
                else settingsShowError(text);
              });
          });
        });
      }
      dlg.querySelector("[data-picker-search]").oninput = function (e) { q = e.target.value; renderList(); };
      renderList();
      dlg.showModal();
    }
    el.querySelectorAll("[data-action]").forEach(function (btn) {
      btn.addEventListener("click", function () { openPicker(btn.getAttribute("data-action"), false); });
    });
    var secondBtn = el.querySelector("[data-second]");
    if (secondBtn) secondBtn.addEventListener("click", function () { openPicker("second", true); });
    el.querySelectorAll("[data-category-action]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        openPicker(btn.getAttribute("data-category-action"), false, btn.getAttribute("data-category"));
      });
    });
    el.querySelectorAll("[data-toggle-categories]").forEach(function (lnk) {
      lnk.addEventListener("click", function (e) {
        e.preventDefault();
        var code = lnk.getAttribute("data-toggle-categories");
        if (!code) return;
        var act = (settingsBundle.data.actions || []).find(function (a) { return a.code === code; });
        var catMap = (act && act.by_category) || {};
        var has = APPROVAL_CATEGORY_CODES.some(function (c) { return catMap[c]; });
        var open = settingsCategoryOpen[code] !== undefined ? settingsCategoryOpen[code] : has;
        if (open && has && !window.confirm("Свернуть и удалить правила направлений для этого действия?")) return;
        if (open && has) {
          request("/api/ork/settings/approvals/" + encodeURIComponent(code) + "/categories", { method: "DELETE" })
            .then(function () { settingsCategoryOpen[code] = false; return loadSettings(); })
            .catch(function (err) { settingsShowError((err && err.message) || "Не удалось удалить правила направлений."); });
          return;
        }
        settingsCategoryOpen[code] = !open;
        renderSettingsEditor();
      });
    });
    el.querySelectorAll("[data-second-flag]").forEach(function (cb) {
      cb.addEventListener("change", function () {
        var body = {};
        el.querySelectorAll("[data-second-flag]").forEach(function (x) { body[x.getAttribute("data-second-flag")] = x.checked; });
        settingsShowError("");
        request("/api/ork/settings/approvals-second", { method: "PUT", body: body }).catch(function (err) {
          settingsShowError((err && err.message) || "Не удалось сохранить условия.");
        });
      });
    });
    var thresholdInput = el.querySelector(".ork-settings-threshold");
    if (thresholdInput) {
      var saveThreshold = function () {
        var val = Number(thresholdInput.value);
        if (!Number.isFinite(val) || val < 0) {
          settingsShowError("Порог суммы: укажите неотрицательное число.");
          return;
        }
        settingsShowError("");
        request("/api/ork/settings/approvals-second", { method: "PUT", body: { threshold_rub: val } }).catch(function (err) {
          settingsShowError((err && err.message) || "Не удалось сохранить порог суммы.");
        });
      };
      thresholdInput.addEventListener("change", saveThreshold);
      thresholdInput.addEventListener("blur", saveThreshold);
    }
  }

  function loadSettings() {
    var canAppr = meCache && meCache.user && meCache.user.canEditApprovalSettings;
    var reqs = [];
    if (canAppr) {
      reqs.push(
        request("/api/ork/settings/approvals"),
        request("/api/ork/settings/approver-options"),
        request("/api/ork/settings/approvals-audit"),
        request("/api/ork/settings/connection-audit"),
        request("/api/ork/settings/stages"),
      );
    }
    if (meCache && meCache.menu && meCache.menu.profiles) {
      reqs.push(request("/api/ork/admin/profiles"));
    }
    if (!reqs.length) return Promise.resolve();
    return Promise.all(reqs).then(function (parts) {
      var i = 0;
      if (canAppr) {
        settingsBundle.data = parts[i++];
        settingsBundle.options = parts[i++];
        settingsBundle.audit = parts[i++].items || [];
        settingsBundle.connectionAudit = parts[i++].items || [];
        settingsBundle.stages = parts[i++];
      } else {
        settingsBundle.data = null;
        settingsBundle.options = null;
        settingsBundle.audit = [];
        settingsBundle.connectionAudit = [];
        settingsBundle.stages = null;
      }
      settingsBundle.profiles = meCache && meCache.menu && meCache.menu.profiles ? parts[i] || null : null;
      settingsShowError("");
      renderSettingsEditor();
    }).catch(function (err) {
      settingsShowError((err && err.message) || "Не удалось загрузить настройки.");
    });
  }

  function loadHub() {
    currentSection = pageFromPath();
    if (currentSection === "settings") settingsTab = readSettingsTabFromUrl();
    if (currentSection === "claim") return loadClaim();
    return request("/api/ork/me").then(function (me) {
      meCache = me;
      document.getElementById("ork-test-badge").hidden = !me.settings.globalTestMode;
      showPanel(currentSection);
      stateEl.classList.add("clients-hidden");
      appEl.classList.remove("clients-hidden");
      if (currentSection === "claims") return loadClaims();
      if (currentSection === "dash") {
        if (!me.menu || !me.menu.dashboard) {
          return showState("Нет доступа", "Дашборд доступен руководителю ОРК и администратору.");
        }
        return loadDash();
      }
      if (currentSection === "agents") return request("/api/ork/agents").then(renderAgents);
      if (currentSection === "settings") {
        if (!me.menu.settings) {
          return showState("Нет доступа", "Настройки ОРК доступны координатору, администратору и директору.");
        }
        return loadSettings();
      }
      return loadApprovals("waiting_me");
    }).catch(handleLoadError);
  }

  /* -------------------------------------------------------------- card */

  function field(label, value) {
    return '<div class="ork-field"><span class="ork-field__label">' + esc(label) + '</span><span class="ork-field__value">' + (value || "—") + "</span></div>";
  }

  function fmtTimeShort(v) {
    if (!v) return "";
    var d = new Date(v);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });
  }

  function fmtTimePanel(v) {
    if (!v) return "";
    var raw = String(v).trim();
    if (raw.indexOf("до ") === 0) raw = raw.slice(3).trim();
    var d = new Date(raw);
    if (isNaN(d.getTime())) return "";
    var parts = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(d);
    var bag = {};
    parts.forEach(function (p) { if (p.type !== "literal") bag[p.type] = p.value; });
    var nowParts = new Intl.DateTimeFormat("ru-RU", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    var now = {};
    nowParts.forEach(function (p) { if (p.type !== "literal") now[p.type] = p.value; });
    var hm = (bag.hour || "") + ":" + (bag.minute || "");
    if (bag.year === now.year && bag.month === now.month && bag.day === now.day) return hm;
    return (bag.day || "") + "." + (bag.month || "") + " " + hm;
  }

  function blockTitleMap(blocks) {
    var m = {};
    (blocks || []).forEach(function (b) {
      if (b && b.agent && b.title) m[b.agent] = b.title;
    });
    return m;
  }

  function agentTitleMap(data, c) {
    var m = blockTitleMap(c.agent_blocks || []);
    (data.agents_catalog || []).forEach(function (a) {
      if (a && a.code && a.title) m[a.code] = a.title;
    });
    if (c.current_agent_code && c.agent_title) m[c.current_agent_code] = c.agent_title;
    return m;
  }

  function looksLikeAgentCode(s) {
    return /^[a-z][a-z0-9_]*$/.test(String(s || "").trim());
  }

  function resolveAgentDisplayName(raw, titles) {
    var label = String(raw || "").trim();
    if (!label) return "";
    if (titles[label] && titles[label] !== label) return titles[label];
    if (!looksLikeAgentCode(label)) return label;
    return titles[label] || label;
  }

  function eventHeadline(e, titles, fallbackAgentTitle, approvals) {
    var tlUi = window.OrkClaimTimelineUi;
    if (tlUi && typeof tlUi.timelineEventHeadline === "function") {
      var customHead = tlUi.timelineEventHeadline(e);
      if (customHead != null && String(customHead).trim()) return customHead;
    }
    if (e.kind === "approval_created" && window.OrkClaimTimelineUi) {
      return window.OrkClaimTimelineUi.approvalCreatedHeadline(e, approvals);
    }
    if (e.kind === "approval_created") return "Запрошено ваше решение";
    if (e.kind === "approval_route_changed") return "Путь согласования";
    var label = (e.actor_label || "").trim();
    if (label && label !== "ИИ-агент ОРК" && !looksLikeAgentCode(label)) return label;
    if (e.agent_code && titles[e.agent_code]) return titles[e.agent_code];
    if (label && titles[label]) return titles[label];
    if (fallbackAgentTitle && !looksLikeAgentCode(fallbackAgentTitle)) return fallbackAgentTitle;
    if (e.agent_code && titles[e.agent_code]) return titles[e.agent_code];
    return "Координатор";
  }

  function commentCategoryLabel(code) {
    if (!code) return "";
    var hit = COMMENT_CATEGORY_OPTIONS.find(function (o) { return o.code === code; });
    return hit ? hit.label : code;
  }

  function eventBody(e) {
    var tlUi = window.OrkClaimTimelineUi;
    if (tlUi && typeof tlUi.timelineEventBody === "function") {
      var customBody = tlUi.timelineEventBody(e);
      if (customBody != null && String(customBody).trim()) return customBody;
    }
    if (e.kind === "approval_created" && window.OrkClaimTimelineUi) {
      return window.OrkClaimTimelineUi.approvalCreatedBody(e);
    }
    if (e.kind === "approval_created") return "Запрос пришёл в ЛК и в мессенджер.";
    if (e.kind === "comment") {
      var p = e.payload || {};
      return String(p.raw_text != null ? p.raw_text : e.text || "").trim();
    }
    return String(e.text || "").trim();
  }

  function managerViewCard(mv, data) {
    mv = mv || {};
    var lc = data && (data.lifecycle_mode || "active");
    var viewOnly = lc !== "active";
    var ml = data && data.manual_lead;
    var draft = data && data.manager_summary_draft ? String(data.manager_summary_draft) : "";
    var published = data && data.manager_summary_published ? String(data.manager_summary_published) : "";
    var text = published || mv.text || "";
    var badge = viewOnly ? "только просмотр" : (mv.badge || "На рассмотрении");
    var editor = !viewOnly && ml && ml.can_edit_fields
      ? '<label class="ork-field ork-field--stack">Текст для менеджера<textarea class="ork-textarea" id="ork-manager-summary-draft" rows="3">' +
        esc(draft || text) + '</textarea></label>' +
        '<div class="ork-manual-lead__btns">' +
        '<button type="button" class="workspace-button workspace-button--secondary" id="ork-manager-summary-save">Сохранить черновик</button>' +
        '<button type="button" class="workspace-button workspace-button--primary" id="ork-manager-summary-publish">Опубликовать</button></div>' +
        '<span class="ork-status" id="ork-manager-summary-status"></span>'
      : "";
    return '<section class="ork-claim-card ork-claim-card--manager"><h2 class="ork-h2 ork-h2--eye">Видит менеджер</h2>' +
      '<span class="ork-status ork-status--progress ork-manager-badge">' + esc(badge) + "</span>" +
      '<p class="ork-pre ork-manager-summary">' + escLink(text) + "</p>" +
      editor +
      '<p class="ork-muted">Действие продаж: ' + esc(mv.sales_action || "Действий не требуется") + "</p></section>";
  }

  function renderManualLeadSection(data, c) {
    var ml = data.manual_lead;
    if (!ml) return "";
    var lc = data.lifecycle_mode || "active";
    var hideDue = lc === "archived" || lc === "deleted";
    var closed = Boolean(c.closed_at);
    var failure = lc === "active" && ml.failure_agent_lead
      ? '<div class="ork-manual-failure-banner" role="status"><p class="ork-manual-failure-banner__text">' +
        esc((c.agent_title || "Агент") + " остановился на этапе «" + (ml.agent_stopped_stage || c.stage_name || c.stage || "—") +
        "». Возьмите рекламацию в работу, чтобы продолжить вручную.") +
        "</p></div>"
      : "";
    var dueVal = c.sla_due_at ? String(c.sla_due_at).slice(0, 10) : "";
    function fieldRow(label, valueHtml) {
      return '<div class="ork-kv__row"><span class="ork-kv__k">' + esc(label) + '</span><span class="ork-kv__v">' + valueHtml + "</span></div>";
    }
    var executor = esc(ml.executor_label || "—");
    if (ml.active) {
      executor = '<span class="ork-manual-exec"><span class="ork-manual-exec__icon" aria-hidden="true"></span>' + executor + "</span>";
    }
    var dir = ml.can_edit_fields
      ? '<select class="field__input" id="ork-manual-biz" data-manual-field="business_line">' +
        MANUAL_BIZ_OPTIONS.map(function (o) {
          var sel = (ml.direction_label && ml.direction_label.toLowerCase().indexOf(o.label.toLowerCase().slice(0, 3)) >= 0) ? " selected" : "";
          return '<option value="' + esc(o.code) + '"' + sel + ">" + esc(o.label) + "</option>";
        }).join("") + "</select>"
      : esc(ml.direction_label || "—");
    var status = ml.can_edit_fields
      ? '<input class="field__input" id="ork-manual-status" data-manual-field="status_label" value="' + esc(ml.status_label || "") + '">'
      : esc(ml.status_label || "—");
    var due = ml.can_edit_fields
      ? '<input class="field__input" type="date" id="ork-manual-due" data-manual-field="due_at" value="' + esc(dueVal) + '">'
      : esc(dueVal ? fmtDayShort(dueVal) : "—");
    var resp = esc(c.responsible_name || "—");
    if (ml.can_edit_fields && (data.team_assignees || []).length) {
      resp = '<select class="field__input" id="ork-manual-resp" data-manual-field="responsible_user_id">' +
        (data.team_assignees || []).map(function (u) {
          return '<option value="' + esc(u.user_id) + '"' + (c.responsible_user_id === u.user_id ? " selected" : "") + ">" + esc(u.full_name) + "</option>";
        }).join("") + "</select>";
    }
    var btns = "";
    if (!closed && ml.can_take && !ml.failure_agent_lead) {
      btns += '<button type="button" class="workspace-button workspace-button--primary" data-claim-take-manual>Взять в работу</button>';
    }
    if (!closed && ml.can_release) {
      btns += '<button type="button" class="workspace-button workspace-button--secondary" data-claim-release-manual>Вернуть агенту</button>';
    }
    return '<section class="ork-claim-card" id="ork-manual-lead-card"><h2 class="ork-h2">Ведение</h2>' + failure +
      '<div class="ork-kv">' +
      fieldRow("Исполнитель", executor) +
      fieldRow("Направление", dir) +
      fieldRow("Статус", status) +
      (hideDue ? "" : fieldRow("Срок", due)) +
      fieldRow("Ответственный", resp) +
      fieldRow("Менеджер", esc(c.manager_name || "—")) +
      fieldRow("Принята", esc(c.appeal_created_at ? fmtDayShort(c.appeal_created_at) : "—")) +
      "</div>" +
      (btns ? '<div class="ork-manual-lead__btns">' + btns + '<span class="ork-status" id="ork-manual-lead-status"></span></div>' : "") +
      "</section>";
  }

  function renderAppealCard(c) {
    var f = c.fields || {};
    var mediaCount = (f.media || []).length;
    var desc = [f.defect_reason, f.client_requirement].filter(Boolean).join(". ");
  var amountText = c.amount_estimate > 0 ? fmtRub(c.amount_estimate) : "";
    return '<section class="ork-claim-card"><h2 class="ork-h2">Обращение</h2><dl class="ork-dl">' +
      "<div><dt>Реализация</dt><dd>" + esc(f.realization_no ? f.realization_no + (f.realization_date ? " от " + fmtDayShort(f.realization_date) : "") : "") + "</dd></div>" +
      (f.product ? "<div><dt>Товар</dt><dd>" + esc(f.product) + "</dd></div>" : "") +
      (f.qty ? "<div><dt>Количество</dt><dd>" + esc(String(f.qty)) + " шт.</dd></div>" : "") +
      (f.defect_reason ? "<div><dt>Причина</dt><dd>" + escLink(f.defect_reason) + "</dd></div>" : "") +
      (f.client_requirement ? "<div><dt>Требование</dt><dd>" + escLink(f.client_requirement) + "</dd></div>" : "") +
      "<div><dt>Менеджер</dt><dd>" + esc(c.manager_name || "") + "</dd></div>" +
      (!f.product && !f.defect_reason && !f.client_requirement
        ? "<div><dt>Клиент</dt><dd>" + esc(c.client_name || "") + "</dd></div>" +
          "<div><dt>Категория</dt><dd>" + esc(c.category_label || "") + "</dd></div>" +
          "<div><dt>Тип</dt><dd>" + esc(c.type_label || "") + "</dd></div>" +
          (desc ? "<div><dt>Описание</dt><dd>" + escLink(desc) + "</dd></div>" : "") +
          "<div><dt>Сумма</dt><dd>" + esc(amountText) + "</dd></div>"
        : "") +
      "<div><dt>Фото и видео</dt><dd>" +
      (mediaCount ? esc(mediaCount + " файла в Битрикс24") : b24InTaskLabelHtml(c)) +
      "</dd></div>" +
      "<div><dt>Принята</dt><dd>" + esc(c.appeal_created_at ? fmtDayShort(c.appeal_created_at) : "") + "</dd></div></dl></section>";
  }

  function buildTimeline(events, agentBlocks, fallbackAgentTitle) {
    var titles = blockTitleMap(agentBlocks);
    var items = [];
    var kinds = { agent_log: true, comment: true, approval_decision: true, approval_created: true };
    (events || []).forEach(function (e) {
      if (!kinds[e.kind]) return;
      var body = eventBody(e);
      if (e.kind === "approval_decision" && !body) return;
      if (e.kind !== "approval_created" && !body) return;
      items.push({
        at: e.created_at,
        title: eventHeadline(e, titles, fallbackAgentTitle),
        text: body,
      });
    });
    (agentBlocks || []).forEach(function (b) {
      if (!b || !b.text) return;
      items.push({
        at: b.updated_at || b.created_at,
        title: (b.title || "").trim() || (b.agent && titles[b.agent]) || fallbackAgentTitle || "Координатор",
        text: String(b.text || "").trim(),
        eventKind: "agent_log",
      });
    });
    items.sort(function (a, b) {
      return new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime();
    });
    if (!items.length) return '<li class="ork-muted">Пока записей нет.</li>';
    return items.map(function (it) {
      return '<li class="ork-event"><span class="ork-event-time">' + esc(fmtTimeShort(it.at) || "—") +
        '</span><div class="ork-event-body"><strong class="ork-event-title">' + esc(it.title) +
        '</strong><span class="ork-event-text">' + escLink(it.text) + "</span></div></li>";
    }).join("");
  }

  var CHANNEL_LABELS = { lk: "ЛК", max: "MAX", telegram: "Telegram", messenger: "Мессенджер" };
  var SRV_ACT_LABELS = { not_received: "Не получен", received: "Получен", paid: "Оплачен" };
  var SRV_RESP_LABELS = { investigating: "Выясняется", yes: "Да", no: "Нет" };
  var claimTimelineMode = "work";
  var claimTimelineExpanded = false;
  var claimTimelineTextExpanded = {};
  var claimTimelineRouteGroupExpanded = {};
  var claimTimelinePendingNav = null;
  var claimTimelineNavMap = {};
  var claimTimelineUiClaimId = null;
  var claimStagePanelOpen = null;
  var claimStagePanelInitedFor = null;
  var claimStagePanelUserTouched = false;
  var claimStageChatScrollPinned = true;
  var claimStageChatFocusPending = false;
  var claimStagePanelTextExpanded = {};
  var claimStageNavMap = {};
  var claimLastCardData = null;
  var claimStageEscBound = false;
  var claimStageFocusCode = null;
  var claimUiFocusSelector = null;

  function formatClaimChatCannotWrite(reason) {
    if (!reason) return "";
    var logic = window.OrkChatsLogic;
    if (logic && typeof logic.readOnlyBanner === "function") return logic.readOnlyBanner(reason);
    var code = String(reason).trim();
    if (code === "manual") return "Рекламацию ведут вручную, агент не подключён.";
    if (code === "no_right") return "Писать могут ответственный этапа, координатор и администратор.";
    if (code === "closed") return "Рекламация закрыта. Переписка сохранена.";
    return "Сейчас нельзя писать в чат этого этапа.";
  }
  var claimActionPanel = null;
  var claimLifecycleModal = null;
  var claimFlashMessage = "";
  var claimDraftEdit = null;
  var claimNowMoreExpanded = false;
  var claimNowMoreCollapsed = false;
  var claimNowTextExpanded = {};
  var claimAgentWorkTextExpanded = {};
  var claimAqUi = {
    choice: null,
    ownText: "",
    remember: false,
    files: [],
    reassignOpen: false,
    assigneeQ: "",
    remindDone: false,
    busy: false,
    error: "",
  };
  var claimAqAssigneesCache = null;
  var claimDetailsExpanded = null;
  var claimSectionOpen = {};
  var claimDetailOpen = {};
  var claimAqAnswerSelf = false;
  var claimStageChatShowAll = {};
  var claimStageChatMsgExpanded = {};
  var claimStageMoreOpen = {};
  var claimChatLoadFailed = false;
  var claimChatPollTimer = null;
  var claimChatAfterId = 0;
  var claimChatLoadedFor = null;
  var claimChatCache = { claimId: null, messages: [], afterId: 0, responder: null, responderKey: null };
  var claimUiDraftState = { claimId: null, chatDraft: "", intakeEdits: [] };
  var claimUploadFeedback = { attach: "", intakeKey: "", message: "", isError: false };

  function isLocalChatMessageId(id) {
    return String(id == null ? "" : id).indexOf("local-") === 0;
  }

  function withoutLocalChatMessages(msgs) {
    return (msgs || []).filter(function (m) {
      return !isLocalChatMessageId(m.id);
    });
  }

  function compareChatMessageId(a, b) {
    var sa = String(a.id);
    var sb = String(b.id);
    var na = /^\d+$/.test(sa) ? parseInt(sa, 10) : NaN;
    var nb = /^\d+$/.test(sb) ? parseInt(sb, 10) : NaN;
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    if (Number.isFinite(na)) return -1;
    if (Number.isFinite(nb)) return 1;
    return sa.localeCompare(sb);
  }

  function mergeChatMessages(base, add) {
    var map = {};
    (base || []).forEach(function (m) {
      map[String(m.id)] = m;
    });
    (add || []).forEach(function (m) {
      map[String(m.id)] = m;
    });
    return Object.keys(map)
      .map(function (k) {
        return map[k];
      })
      .sort(compareChatMessageId);
  }

  function reconcileAfterServerChatMessages(existing, incoming) {
    var pending = (existing || []).filter(function (m) {
      return isLocalChatMessageId(m.id);
    });
    var server = withoutLocalChatMessages(mergeChatMessages(existing, incoming));
    if (!pending.length) return server;
    pending.forEach(function (loc) {
      var text = String(loc.text || "").trim();
      var matched = server.some(function (s) {
        return (
          (s.mine || loc.mine) && String(s.text || "").trim() === text && (s.author_kind === "human" || loc.author_kind === "human")
        );
      });
      if (!matched) server.push(loc);
    });
    return server.sort(compareChatMessageId);
  }

  function syncChatSummaryFromMessages(data) {
    var msgs = withoutLocalChatMessages(data.chat_messages || []);
    data.chat = data.chat || {};
    data.chat.count = msgs.length;
    if (msgs.length) {
      var last = msgs[msgs.length - 1];
      data.chat.last_author_kind = last.author_kind;
    }
  }

  function chatResponderKey(claim) {
    return String((claim && claim.stage) || "") + "|" + String((claim && claim.current_agent_code) || "");
  }

  function applyChatCacheToClaimData(data) {
    if (!data || !data.claim || claimChatCache.claimId !== data.claim.id) return;
    if (claimChatCache.responder) {
      if (claimChatCache.responderKey === chatResponderKey(data.claim)) data.chat_responder = claimChatCache.responder;
      else {
        claimChatCache.responder = null;
        claimChatCache.responderKey = null;
        claimChatLoadedFor = null;
      }
    }
    if (!claimChatCache.messages.length) return;
    data.chat_messages = mergeChatMessages(data.chat_messages, withoutLocalChatMessages(claimChatCache.messages));
    if (claimChatCache.afterId > claimChatAfterId) claimChatAfterId = claimChatCache.afterId;
    syncChatSummaryFromMessages(data);
  }
  var claimAttachmentsCache = { claimId: null, items: [] };
  var claimHandoffUi = window.OrkClaimHandoffUi ? window.OrkClaimHandoffUi.initialState() : { step: "idle" };
  var claimLayoutMqBound = false;

  function isClaimMobileLayout() {
    return Boolean(window.matchMedia && window.matchMedia("(max-width:600px)").matches);
  }

  function isClaimK4DesktopLayout() {
    return Boolean(window.matchMedia && window.matchMedia("(min-width: 1100px)").matches);
  }

  function ensureClaimLayoutListener() {
    if (claimLayoutMqBound || !window.matchMedia) return;
    claimLayoutMqBound = true;
    function onLayoutChange() {
      if (claimLastCardData) renderClaim(claimLastCardData);
    }
    window.matchMedia("(max-width:600px)").addEventListener("change", onLayoutChange);
    window.matchMedia("(min-width: 1100px)").addEventListener("change", onLayoutChange);
  }

  function captureClaimUiState(root) {
    if (!root) return null;
    var snap = { fields: {}, decisions: [] };
    [
      "ork-action-stage", "ork-action-stage-comment", "ork-action-assign", "ork-action-apr-stage",
      "ork-action-apr-q", "ork-action-apr-user", "ork-action-comment-text", "ork-action-comment-cat",
      "ork-action-expert", "ork-action-expert-q", "ork-action-expert-reply", "ork-draft-edit-text",
      "ork-action-comp-amount", "ork-action-comp-comment",
    ].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && "value" in el) snap.fields[id] = el.value;
    });
    root.querySelectorAll(".ork-decision").forEach(function (box) {
      var commentBox = box.querySelector(".ork-comment");
      var commentTa = commentBox ? commentBox.querySelector("textarea") : null;
      var draftTa = box.querySelector('[data-role="draft"]');
      var draftPreview = box.querySelector('[data-role="draft-preview"]');
      snap.decisions.push({
        id: box.getAttribute("data-approval"),
        commentOpen: Boolean(commentBox && !commentBox.hidden),
        comment: commentTa ? commentTa.value : "",
        draftEdit: Boolean(draftTa && draftPreview && draftPreview.classList.contains("clients-hidden")),
        draft: draftTa ? draftTa.value : "",
        status: (box.querySelector(".ork-status") || {}).textContent || "",
      });
    });
    var st = document.getElementById("ork-manual-lead-status");
    if (st && st.textContent) snap.manualStatus = st.textContent;
    var chatIn = root.querySelector("#ork-chat-input");
    if (chatIn && "value" in chatIn) snap.chatDraft = chatIn.value;
    var stageChatIn = root.querySelector("#ork-stage-chat-input");
    if (stageChatIn && "value" in stageChatIn && claimStagePanelOpen) {
      snap.stageChatDraft = { code: claimStagePanelOpen, value: stageChatIn.value };
      if (document.activeElement === stageChatIn) {
        snap.stageChatFocus = {
          code: claimStagePanelOpen,
          start: stageChatIn.selectionStart,
          end: stageChatIn.selectionEnd,
        };
      }
    }
    snap.intakeEdits = [];
    root.querySelectorAll(".ork-intake-edit").forEach(function (ed) {
      var row = ed.closest(".ork-intake-row");
      var key = row ? row.getAttribute("data-intake-row") : "";
      var valEl = ed.querySelector(".ork-intake-value");
      var reasonEl = ed.querySelector(".ork-intake-reason");
      if (key) {
        snap.intakeEdits.push({
          key: key,
          value: reasonEl ? reasonEl.value : valEl ? valEl.value : "",
          kind: reasonEl ? "nodata" : "fill",
        });
      }
    });
    var k4ChatWrap = root.querySelector(".ork-k4-stage-card .ork-sc-list-wrap");
    if (k4ChatWrap) {
      snap.stageChatScroll = { top: k4ChatWrap.scrollTop, pinned: claimStageChatScrollPinned };
    }
    if (claimLastCardData && claimLastCardData.claim) {
      claimUiDraftState.claimId = claimLastCardData.claim.id;
      claimUiDraftState.chatDraft = snap.chatDraft || "";
      claimUiDraftState.intakeEdits = (snap.intakeEdits || []).slice();
      if (snap.stageChatDraft && snap.stageChatDraft.code) {
        claimUiDraftState.stageChatDrafts = claimUiDraftState.stageChatDrafts || {};
        claimUiDraftState.stageChatDrafts[snap.stageChatDraft.code] = snap.stageChatDraft.value || "";
      }
    }
    return snap;
  }

  function syncClaimUiDraftFromDom(root) {
    if (!root) return;
    var cin = root.querySelector("#ork-chat-input");
    if (cin && "value" in cin) claimUiDraftState.chatDraft = cin.value;
    var edits = [];
    root.querySelectorAll(".ork-intake-edit").forEach(function (ed) {
      var row = ed.closest(".ork-intake-row");
      var key = row ? row.getAttribute("data-intake-row") : "";
      var valEl = ed.querySelector(".ork-intake-value");
      var reasonEl = ed.querySelector(".ork-intake-reason");
      if (key) {
        edits.push({
          key: key,
          value: reasonEl ? reasonEl.value : valEl ? valEl.value : "",
          kind: reasonEl ? "nodata" : "fill",
        });
      }
    });
    if (edits.length) claimUiDraftState.intakeEdits = edits;
  }

  function bindClaimUiDraftInputs(root) {
    if (!root) return;
    var cin = root.querySelector("#ork-chat-input");
    if (cin && cin.dataset.draftBound !== "1") {
      cin.dataset.draftBound = "1";
      cin.addEventListener("input", function () {
        claimUiDraftState.chatDraft = cin.value;
      });
    }
    root.querySelectorAll(".ork-intake-value, .ork-intake-reason").forEach(function (el) {
      if (el.dataset.draftBound === "1") return;
      el.dataset.draftBound = "1";
      el.addEventListener("input", function () {
        syncClaimUiDraftFromDom(root);
      });
    });
  }

  function applyClaimUiDraftState(root) {
    if (!root) return;
    var cin = root.querySelector("#ork-chat-input");
    if (cin && claimUiDraftState.chatDraft) cin.value = claimUiDraftState.chatDraft;
    var sin = root.querySelector("#ork-stage-chat-input");
    if (sin && claimStagePanelOpen && claimUiDraftState.stageChatDrafts) {
      sin.value = claimUiDraftState.stageChatDrafts[claimStagePanelOpen] || "";
    }
    (claimUiDraftState.intakeEdits || []).forEach(function (ed) {
      if (!ed || !ed.key) return;
      if (ed.kind === "nodata") {
        var nbtn = root.querySelector('.ork-intake-nodata[data-intake-key="' + ed.key + '"]');
        if (!nbtn) return;
        nbtn.click();
        var row = root.querySelector('.ork-intake-row[data-intake-row="' + ed.key + '"]');
        var reasonEl = row ? row.querySelector(".ork-intake-reason") : null;
        if (reasonEl && ed.value) reasonEl.value = ed.value;
      } else {
        var fillBtn = root.querySelector('.ork-intake-fill[data-intake-key="' + ed.key + '"]');
        if (!fillBtn) return;
        fillBtn.click();
        var valEl = root.querySelector('.ork-intake-row[data-intake-row="' + ed.key + '"] .ork-intake-value');
        if (valEl && ed.value) valEl.value = ed.value;
      }
    });
    if (claimUploadFeedback.message) {
      var host = claimUploadFeedback.intakeKey
        ? root.querySelector('.ork-intake-row[data-intake-row="' + claimUploadFeedback.intakeKey + '"]')
        : root.querySelector("#ork-attachments-card");
      if (host) {
        var intakeStatusSel = claimUploadFeedback.intakeKey ? ".ork-intake-upload-status" : ".ork-attach-upload-status";
        var statusEl = host.querySelector(intakeStatusSel);
        if (!statusEl && claimUploadFeedback.intakeKey) {
          statusEl = document.createElement("p");
          statusEl.className = "ork-status ork-intake-upload-status ork-status--wrap";
          var actions = host.querySelector(".ork-intake-row__actions");
          if (actions) actions.insertAdjacentElement("afterend", statusEl);
        }
        if (!statusEl && !claimUploadFeedback.intakeKey) {
          var attachBtn = root.querySelector("#ork-attach-upload");
          if (attachBtn) {
            statusEl = document.createElement("p");
            statusEl.className = "ork-status ork-attach-upload-status ork-status--wrap";
            statusEl.setAttribute("role", claimUploadFeedback.isError ? "alert" : "status");
            attachBtn.insertAdjacentElement("afterend", statusEl);
          }
        }
        if (statusEl) {
          statusEl.textContent = claimUploadFeedback.message;
          statusEl.classList.toggle("ork-inline-error", claimUploadFeedback.isError);
          statusEl.classList.toggle("ork-muted", !claimUploadFeedback.isError);
        }
      }
    }
  }

  function restoreClaimUiState(root, snap) {
    if (!root || !snap) return;
    Object.keys(snap.fields || {}).forEach(function (id) {
      var el = document.getElementById(id);
      if (el && snap.fields[id] !== undefined) el.value = snap.fields[id];
    });
    (snap.decisions || []).forEach(function (d) {
      var box = root.querySelector('.ork-decision[data-approval="' + d.id + '"]');
      if (!box) return;
      var commentBox = box.querySelector(".ork-comment");
      if (d.commentOpen && commentBox) {
        commentBox.hidden = false;
        var commentTa = commentBox.querySelector("textarea");
        if (commentTa) commentTa.value = d.comment;
      }
      var draftTa = box.querySelector('[data-role="draft"]');
      var draftPreview = box.querySelector('[data-role="draft-preview"]');
      if (d.draftEdit && draftTa && draftPreview) {
        draftPreview.classList.add("clients-hidden");
        draftTa.classList.remove("clients-hidden");
        draftTa.value = d.draft;
      }
      var status = box.querySelector(".ork-status");
      if (status && d.status) status.textContent = d.status;
    });
    if (snap.manualStatus) {
      var st = document.getElementById("ork-manual-lead-status");
      if (st) st.textContent = snap.manualStatus;
    }
  }

  var COMMENT_CATEGORY_OPTIONS = [
    { code: "VH", label: "ВХ" },
    { code: "MK", label: "МК" },
    { code: "NP", label: "НП" },
    { code: "HW", label: "HW · Фурнитура" },
    { code: "SRV", label: "SRV · Доставка и установка" },
  ];

  var DRAFT_STATUS_CHIPS = {
    draft: { cls: "", text: "Черновик" },
    pending: { cls: "ork-chip--warn", text: "Ждёт решения" },
    awaiting_second: { cls: "ork-chip--warn", text: "Ждёт второго согласующего" },
    agreed: { cls: "ork-chip--ok", text: "Согласован" },
    edited: { cls: "ork-chip--warn", text: "Согласован с правкой" },
    rejected: { cls: "ork-chip--no", text: "Отклонён" },
  };

  function showClaimFlash(msg) {
    claimFlashMessage = msg || "";
  }

  function renderClaimFlash() {
    if (!claimFlashMessage) return "";
    return '<p class="ork-claim-flash" role="status">' + esc(claimFlashMessage) + "</p>";
  }

  function closeClaimActionPanel() {
    claimActionPanel = null;
  }

  var CLAIM_ACTION_TITLES = {
    stage: "Сменить этап",
    assign: "Назначить ответственного",
    approval: "Запросить согласование",
    comment: "Комментарий",
    expert: "Запросить эксперта",
    "expert-reply": "Ответ эксперту",
    compensation: "Отметить возмещение",
  };

  var MANUAL_BIZ_OPTIONS = [
    { code: "retail", label: "Розница" },
    { code: "wholesale", label: "Опт" },
    { code: "project", label: "Проект" },
  ];

  function needYouRequiresAction(data, mine) {
    if (mine.length) return true;
    if (data.pending_draft_action) return true;
    var ex = data.open_expert_request;
    if (ex && data.claim && ex.expert_user_id === window.__orkViewerUserId) return true;
    return false;
  }

  function claimPaneFromUrl() {
    var p = new URLSearchParams(window.location.search).get("pane");
    if (p === "analysis" || p === "docs" || p === "chat") return p;
    return "work";
  }

  function claimDueHeadAttrText(text) {
    return String(text || "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  }

  function claimDueHeadHtml(due, slaState, lifecycleMode, closed, opts) {
    opts = opts || {};
    var ui = window.OrkClaimNowUi;
    if (ui && ui.buildClaimDueHeadLabels) {
      var labels = ui.buildClaimDueHeadLabels({ due: due, slaState: slaState, lifecycleMode: lifecycleMode, closed: closed });
      if (labels.variant === "empty") return "";
      if (labels.variant === "chip") {
        if (labels.chipKind === "danger") {
          return (
            '<span class="ork-chip ork-chip--danger-filled">' +
            '<span class="ork-chip-ico ork-chip-ico--del" aria-hidden="true"></span>Удалена</span>'
          );
        }
        return '<span class="ork-chip ork-chip--muted">Архив</span>';
      }
      var a11yFull = labels.full || "";
      var badge = labels.badge || a11yFull;
      var short = labels.short || badge;
      var shown = opts.compact ? short : badge;
      var tone = labels.tone || "neutral";
      var a11y = opts.compact && a11yFull && a11yFull !== shown
        ? ' title="' + claimDueHeadAttrText(a11yFull) + '" aria-label="' + claimDueHeadAttrText(a11yFull) + '"'
        : "";
      var compactCls = opts.compact ? " ork-due-badge--compact" : "";
      if (opts.plain) {
        return (
          '<span class="ork-claim-due-line"' +
          a11y +
          '><span class="ork-claim-due-dot ork-claim-due-dot--' +
          esc(tone) +
          '" aria-hidden="true"></span><span class="ork-claim-due-line__text">' +
          esc(shown) +
          "</span></span>"
        );
      }
      return (
        '<span class="ork-due-badge ork-due-badge--' + tone + compactCls + '"' + a11y + "><span>" + esc(shown) + "</span></span>"
      );
    }
    if (lifecycleMode === "archived") return '<span class="ork-chip ork-chip--muted">Архив</span>';
    if (lifecycleMode === "deleted") {
      return '<span class="ork-chip ork-chip--danger-filled"><span class="ork-chip-ico ork-chip-ico--del" aria-hidden="true"></span>Удалена</span>';
    }
    if (closed) return "";
    if (!due) return '<span class="ork-due-badge ork-due-badge--neutral"><span>Срок не задан</span></span>';
    var d = new Date(due);
    if (isNaN(d.getTime())) return '<span class="ork-due-badge ork-due-badge--neutral">' + esc(String(due)) + "</span>";
    var over = slaState === "overdue" || d.getTime() < Date.now();
    var warn = slaState === "warn";
    var hm = d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    if (over) return '<span class="ork-due-badge ork-due-badge--overdue"><span>Просрочено</span></span>';
    if (warn || slaState === "ok") {
      var left = d.getTime() - Date.now();
      if (left > 0 && left < 48 * 3600000) {
        var hrs = Math.max(1, Math.ceil(left / 3600000));
        var leftLabel = hrs < 24 ? "Осталось " + hrs + " ч" : "Осталось " + Math.ceil(hrs / 24) + " дн";
        return '<span class="ork-due-badge ork-due-badge--warn"><span>' + esc(leftLabel) + "</span></span>";
      }
    }
    return '<span class="ork-due-badge ork-due-badge--ok"><span>' + esc(hm) + "</span></span>";
  }

  function isMobileClaimHeadCommentOnlyRow(data, c, mine) {
    var expertTurn = expertTurnForViewerFromData(data);
    if (expertTurn) return false;
    if (claimMoreMenuItems(data, c, mine || [], true)) return false;
    if (data.isExpertViewer || data.canComment) return true;
    return false;
  }

  function renderClaimFlags(badges) {
    if (!badges) return "";
    var parts = [];
    if (badges.top) parts.push('<span class="ork-claim-flag">ТОП</span>');
    if (badges.key) parts.push('<span class="ork-claim-flag">КЛЮЧЕВОЙ</span>');
    if (badges.repeat) parts.push('<span class="ork-claim-flag">ПОВТОР</span>');
    if (badges.expert) parts.push('<span class="ork-claim-flag">ЭКСПЕРТ</span>');
    if (!parts.length) return "";
    return '<span class="ork-claim-flags">' + parts.join("") + "</span>";
  }

  function scaleProgressPct(scale) {
    var cur = -1;
    for (var i = 0; i < scale.length; i++) {
      if (scale[i].state === "current") { cur = i; break; }
    }
    if (cur < 0) {
      for (var j = scale.length - 1; j >= 0; j--) {
        if (scale[j].state === "done") { cur = j; break; }
      }
    }
    if (cur < 0) return 0;
    if (scale.length <= 1) return 0;
    return (cur / (scale.length - 1)) * 100;
  }

  function scrollStageScaleToCurrent(root) {
    var wrap = root.querySelector(".ork-stage-scale-wrap");
    var cur = wrap && wrap.querySelector(".ork-stage-scale__step--current .ork-stage-scale__btn");
    if (!wrap || !cur) return;
    requestAnimationFrame(function () {
      var stepEl = cur.closest(".ork-stage-scale__step") || cur;
      var target = stepEl.offsetLeft + stepEl.offsetWidth / 2 - wrap.clientWidth / 2;
      wrap.scrollLeft = Math.max(0, Math.min(target, wrap.scrollWidth - wrap.clientWidth));
    });
  }

  function defaultStageAgentTitle(step) {
    if (!step) return null;
    if (step.agent_title) return step.agent_title;
    var tip = String(step.tooltip || "");
    var idx = tip.lastIndexOf(" — ");
    if (idx >= 0) return tip.slice(idx + 3).trim() || null;
    return null;
  }

  function findScaleStep(scale, code) {
    if (!scale || !code) return null;
    for (var i = 0; i < scale.length; i++) {
      if (scale[i] && scale[i].code === code) return scale[i];
    }
    return null;
  }

  function stagePanelTimelineItems(data, c) {
    var titles = agentTitleMap(data, c);
    return buildTimelineItems(
      data.events, c.agent_blocks, c.agent_title, false, titles, data.approvals,
    );
  }

  function findRouteStepForPanel(route, step) {
    if (!route || !route.steps || !step) return null;
    var code = step.code;
    var branch =
      step.kind === "branch"
        ? code.charAt(0) === "M"
          ? "mechanical"
          : code.charAt(0) === "F"
            ? "factory"
            : null
        : null;
    var matches = route.steps.filter(function (st) { return st.stage_code === code; });
    if (branch) {
      var hit = matches.find(function (st) { return st.branch_hint === branch; });
      if (hit) return hit;
    }
    return matches[0] || null;
  }

  function renderStageRouteSlotsHtml(st, route, canEdit) {
    if (!st) {
      return '<p class="ork-muted">Для этого этапа путь согласования не задан.</p>';
    }
    if (st.state === "done") {
      return '<span class="ork-route-done-text">' + esc(st.decided_summary || "—") + "</span>";
    }
    var activePick =
      claimStageRoutePicker && claimStageRoutePicker.action === st.action_code ? claimStageRoutePicker.slot : null;
    if (!canEdit || !st.can_edit) {
      var roNames = (st.slots || []).map(function (sl) { return routeSlotDisplayName(sl); }).filter(Boolean);
      return '<span class="ork-muted">' + esc(roNames.join(" · ") || "Не назначен") + "</span>";
    }
    var slotsHtml = "";
    var hasNamed = (st.slots || []).some(function (sl) {
      return sl.display_name && sl.display_name !== "—" && sl.approver_kind !== "none";
    });
    if (!hasNamed) {
      slotsHtml += '<span class="ork-muted ork-stage-route__none">Не назначен</span>';
    }
    (st.slots || []).forEach(function (sl) {
      if (sl.answered_decision) {
        var ans = routeAnsweredDecisionLabel(sl.answered_decision);
        slotsHtml +=
          '<span class="ork-chip ork-chip--ok ork-route-slot-answered" title="' +
          esc(sl.display_name + " · " + ans) + '"><span class="ork-route-slot-answered__name">' +
          esc(sl.display_name) + '</span><span class="ork-muted"> · ' + esc(ans) + "</span></span>";
        return;
      }
      if (sl.approver_kind === "none" && sl.slot === 1) return;
      var brokenCls = sl.broken ? " ork-route-slot--broken" : "";
      var label = routeSlotDisplayName(sl);
      slotsHtml +=
        '<span class="ork-route-slot-cell">' +
        routePickerButton(label, ' data-stage-route-action="' + esc(st.action_code) + '" data-stage-route-slot="' + sl.slot + '"', brokenCls) +
        (sl.source_label && sl.source !== "pending" && !sl.answered_decision
          ? '<span class="ork-route-slot-source">' + esc(sl.source_label) + "</span>"
          : "") +
        "</span>";
    });
    if (st.can_edit && !(st.slots || []).some(function (sl) { return sl.slot === 2; })) {
      slotsHtml +=
        '<button type="button" class="ork-route-add-second" data-stage-route-add-second="' + esc(st.action_code) + '">+ Второй</button>';
    }
    var stepOverride =
      (route.claim_override_actions && route.claim_override_actions.indexOf(st.action_code) >= 0) ||
      (st.slots || []).some(function (sl) { return sl.claim_override; });
    var mark = stepOverride ? '<span class="ork-chip ork-chip--only-here">Только здесь</span>' : "";
    var stepReset =
      st.can_edit && stepOverride
        ? '<button type="button" class="ork-route-reset-step" data-stage-route-reset-step="' + esc(st.action_code) +
          '" title="Вернуть по правилам" aria-label="Сбросить шаг"></button>'
        : "";
    var rowFb = claimStageRouteRowFeedback && claimStageRouteRowFeedback.action === st.action_code ? claimStageRouteRowFeedback : null;
    var pickerHtml = activePick
      ? '<div class="ork-route-inline-picker" data-stage-route-picker-for="' + esc(st.action_code) + '"></div>'
      : "";
    return (
      '<div class="ork-stage-route">' +
      '<div class="ork-stage-route-slots">' + slotsHtml + "</div>" +
      '<div class="ork-route-step__tail">' + mark + stepReset + "</div>" +
      pickerHtml +
      '<p class="ork-route-step__error' + (rowFb && rowFb.kind === "err" ? "" : " clients-hidden") + '">' +
      esc(rowFb && rowFb.kind === "err" ? rowFb.text : "") +
      "</p></div>"
    );
  }

  function renderStageDecisionTakerBlock(data, c, step, route) {
    var canEdit = route && route.can_edit && !route.read_only;
    var hint = canEdit
      ? "Тот же путь согласования, что на вкладке «Путь». Уведомление придёт в колокольчик ЛК и в бот."
      : "Меняют администратор, директор и руководитель ОРК.";
    var st = route ? findRouteStepForPanel(route, step) : null;
    var slotsBlock = route ? renderStageRouteSlotsHtml(st, route, canEdit) : '<p class="ork-muted">Загрузка пути…</p>';
    var aqHint = data.agent_question_addressee_hint;
    var noneHint =
      aqHint && (!st || !(st.slots || []).some(function (sl) { return sl.display_name && sl.approver_kind !== "none"; }))
        ? '<p class="ork-muted ork-stage-panel__aq-hint">По правилу вопросы агента получает: ' + esc(aqHint) + ".</p>"
        : "";
    return (
      '<section class="ork-stage-panel__block" id="ork-stage-decision-taker"><h4 class="ork-stage-panel__block-title">Решение принимает</h4>' +
      '<p class="ork-muted ork-stage-panel__route-hint">' + esc(hint) + "</p>" +
      slotsBlock +
      noneHint +
      "</section>"
    );
  }

  function renderStagePanel(data, c, step) {
    var ui = window.OrkClaimStageUi;
    if (!ui || !step) return "";
    var titles = agentTitleMap(data, c);
    var items = stagePanelTimelineItems(data, c);
    var packed = window.OrkClaimTimelineUi
      ? window.OrkClaimTimelineUi.packTimelineRows(items)
      : items.map(function (it) {
          return { type: "single", item: it, key: it.at || "" };
        });
    var tKey = window.OrkClaimTimelineUi
      ? function (it) {
          return window.OrkClaimTimelineUi.timelineItemKey({
            eventId: it.eventId,
            eventKind: it.eventKind,
            agentCode: it.agentCode,
            at: it.at,
            title: it.title,
          });
        }
      : function (it) { return it.at || ""; };
    function resolveAgentTitle(ref) {
      ref = ref || {};
      if (ref.agent_title) return ref.agent_title;
      if (ref.agent_code && titles[ref.agent_code]) return titles[ref.agent_code];
      var tipStep = ref.stage ? findScaleStep(data.stage_scale || [], ref.stage) : step;
      if (!tipStep && ref.stage) {
        tipStep = { tooltip: null, agent_title: null, code: ref.stage, kind: "main" };
      }
      var fromTip = defaultStageAgentTitle(tipStep || step);
      if (fromTip) return fromTip;
      return defaultStageAgentTitle(step);
    }
    var ctx = ui.buildPanelContext({
      step: step,
      stage_history: data.stage_history || [],
      closed_at: c.closed_at,
      sla_norms: data.sla_norms,
      events: data.events || [],
      approvals: data.approvals || [],
      timelineItems: items,
      timelinePackedRows: packed,
      timelineItemKey: tKey,
      resolveAgentTitle: resolveAgentTitle,
    });
    claimStageNavMap = {};
    var stateBadge = '<span class="ork-stage-panel__state">' + esc(ui.panelStateLabel(step)) + "</span>";
    var closeBtn = '<button type="button" class="ork-stage-panel__close" data-stage-panel-close aria-label="Закрыть панель этапа">×</button>';
    var head = '<div class="ork-stage-panel__head"><h3 class="ork-stage-panel__title">' + esc(ui.panelHeading(step, data.stage_history)) +
      "</h3>" + stateBadge + closeBtn + "</div>";

    var timeLine = ui.formatStageTimeLine(ctx);
    var facts = timeLine ? '<p class="ork-stage-panel__time-line">' + esc(timeLine) + "</p>" : "";

    var blocks = '<div class="ork-stage-panel__blocks">';
    var descKey = ui.stageDescriptionKey(step);
    var descText = ui.STAGE_DESCRIPTIONS[descKey] || ui.STAGE_DESCRIPTIONS.BRANCH || "";
    var phase = ctx.isFuture ? "future" : step.state === "done" || ctx.skipped ? "done" : "current";
    var whoRows = [];
    var answeredCount = 0;
    if (ctx.agentTitle && !ctx.skipped) {
      var agentWhat = descText.split(".")[0] || "Работа на этапе";
      var agentState = phase === "future" ? "Впереди" : phase === "done" ? "Готово" : "Работает";
      if (data.agent_work && data.agent_work.rows && phase === "current") {
        var curRow = data.agent_work.rows.find(function (r) { return r.status === "waiting" || r.status === "working"; });
        if (curRow) agentState = ui.agentRowStateLabel(curRow.status);
      }
      whoRows.push({
        kind: "agent",
        name: ctx.agentTitle,
        role: "агент",
        what: agentWhat,
        state: agentState,
      });
    }
    var apprList = ctx.approvals || [];
    apprList.forEach(function (a) {
      (a.approvers || []).forEach(function (p) {
        var line = ui.approverLine(p, a);
        if (!line.pending && line.decision) {
          answeredCount += 1;
          if (phase === "done") {
            whoRows.push({
              kind: "human",
              name: line.name || "—",
              role: ROLE_LABELS[line.role] || line.role || "",
              what: a.question || "Согласование",
              state: ui.humanStateLabel({
                decision: line.decision,
                when: line.when ? fmtTimePanel(line.when) : "",
              }),
            });
          }
          return;
        }
        if (phase !== "current" || !line.pending) return;
        whoRows.push({
          kind: "human",
          name: line.name || "—",
          role: ROLE_LABELS[line.role] || line.role || "",
          what: a.question || "Согласование",
          state: ui.humanStateLabel({
            pending: true,
            mine: p.userId === window.__orkViewerUserId,
            when: line.when ? fmtTimePanel(line.when) : "",
          }),
        });
      });
    });
    var whoBlock = ui.buildWhoDoesWhat({
      phase: phase,
      rows: whoRows,
      answeredCount: phase === "current" ? answeredCount : 0,
      noHumanNeeded: phase === "current" && !whoRows.some(function (r) { return r.kind === "human"; }) && apprList.length === 0,
    });
    var whoHtml = whoBlock.rows
      .map(function (r) {
        return (
          '<div class="ork-stage-who__row"><div class="ork-stage-who__main"><span class="ork-stage-who__name">' +
          escDisp(r.name) +
          '</span><span class="ork-stage-who__role">' +
          esc(r.role) +
          '</span><span class="ork-stage-who__what">' +
          esc(r.what) +
          '</span></div><span class="ork-stage-who__state' +
          (r.mine ? " ork-stage-who__state--mine" : "") +
          '">' +
          esc(r.state) +
          "</span></div>"
        );
      })
      .join("");
    blocks +=
      '<section class="ork-stage-panel__block"><h4 class="ork-stage-panel__block-title">' +
      esc(whoBlock.title) +
      "</h4><div class=\"ork-stage-who\">" +
      whoHtml +
      (whoBlock.footer ? '<p class="ork-muted ork-stage-who__footer">' + esc(whoBlock.footer) + "</p>" : "") +
      "</div></section>";

    if (ctx.branchRows && ctx.branchRows.length) {
      var rows = ctx.branchRows.map(function (r) {
        var mid = r.notOpened
          ? esc(r.stateLabel)
          : esc(fmtTimePanel(r.opened_at) || "—") + " · " + esc(r.stateLabel);
        return "<li><span class=\"ork-stage-panel__branch-code\">" + esc(r.code) + "</span> · " + esc(r.title) +
          " · " + mid + "</li>";
      }).join("");
      blocks += '<section class="ork-stage-panel__block"><h4 class="ork-stage-panel__block-title">Шаги ветки</h4><ul class="ork-stage-panel__branch-list">' +
        rows + "</ul></section>";
    }

    if (
      data.can_view_approval_route && (ctx.isCurrent || ctx.isFuture) && !c.closed_at &&
      data.lifecycle_mode === "active" && step.kind === "main"
    ) {
      blocks += renderStageDecisionTakerBlock(data, c, step, claimApprovalRouteCache);
    } else if (step.kind === "branch" && (ctx.isCurrent || ctx.isFuture)) {
      blocks +=
        '<section class="ork-stage-panel__block"><p class="ork-muted"><button type="button" class="pc-link" data-stage-nav="path:' +
        esc(step.code) +
        '">Путь согласования</button> — выбор по шагам ветки.</p></section>';
    }

    blocks += "</div>";

    var links = '<div class="ork-stage-panel__links">';
    if (ctx.recordCount > 0) {
      var recNav = {
        pane: "work",
        section: "timeline",
        approvalsTab: null,
        timelineMode: "work",
        timelineExpand: true,
        scrollTo: "#ork-timeline-card",
        highlightKeys: ctx.recordKeys,
        flashRoot: "#ork-timeline-card",
      };
      claimStageNavMap["records:" + step.code] = recNav;
      links += '<button type="button" class="ork-stage-panel__link" data-stage-nav="records:' + esc(step.code) +
        '"><span class="ork-stage-panel__link-icon" aria-hidden="true">↗</span>Записи этапа: ' + ctx.recordCount + "</button>";
    }
    if (data.can_view_approval_route && (ctx.isCurrent || ctx.isFuture)) {
      var pathNav = {
        pane: "work",
        approvalsTab: "path",
        timelineMode: "work",
        scrollTo: "#ork-claim-approvals",
        needRoutePanel: true,
        flashRoot: "#ork-claim-approvals",
        section: "approvals",
      };
      claimStageNavMap["path:" + step.code] = pathNav;
    }
    if (apprList.length) {
      claimStageNavMap["approval:" + step.code] = {
        pane: "work",
        approvalsTab: "requests",
        scrollTo: "#ork-claim-approvals",
        section: "approvals",
        flashRoot: "#ork-claim-approvals",
      };
    }
    links += "</div>";

    return '<div class="ork-stage-panel" id="ork-stage-panel" role="region" aria-label="Подробности этапа ' + esc(step.code) + '">' +
      head + facts + blocks + links + "</div>";
  }

  function renderStageScale(scale, data, c) {
    if (!scale || !scale.length) return "";
    data = data || {};
    var ui = window.OrkClaimStageUi;
    var pct = scaleProgressPct(scale);
    var openCode = claimStagePanelOpen;
    var panelId = "ork-stage-panel";
    var steps = scale.map(function (s) {
      var cls = " ork-stage-scale__step--" + (s.state || "pending");
      if (openCode === s.code) cls += " ork-stage-scale__step--open";
      var dotCls = "ork-stage-scale__dot ork-stage-scale__dot--" + (s.dot || "empty");
      var shortTitle = "";
      if (s.kind === "branch" && s.branch && s.branch.variant && s.branch.variant !== "none") {
        var branchName = s.branch.variant === "F" ? "Фабрика" : "Механика";
        var sub = s.branch.current_sub || "";
        var subN = sub && sub.length > 1 ? parseInt(sub.slice(1), 10) : 0;
        shortTitle = branchName + (subN ? " · шаг " + subN + " из 5" : "");
      } else if (window.OrkClaimNowUi && window.OrkClaimNowUi.STAGE_MAIN_SHORT[s.code]) {
        shortTitle = window.OrkClaimNowUi.STAGE_MAIN_SHORT[s.code];
      } else {
        shortTitle = s.title || s.code;
      }
      var tip = shortTitle || s.code;
      var appr = "";
      var expanded = openCode === s.code ? "true" : "false";
      var aria = ui
        ? ui.stepAriaLabel(s, data.stage_history || [])
        : "Этап";
      return '<li class="ork-stage-scale__step' + cls + '" data-stage-code="' + esc(s.code) + '">' +
        '<button type="button" class="ork-stage-scale__btn" data-stage-code="' + esc(s.code) + '" title="' + esc(tip) +
        '" aria-expanded="' + expanded + '" aria-controls="' + panelId + '" aria-label="' + esc(aria) + '">' +
        '<span class="' + dotCls + '" aria-hidden="true"></span>' +
        '<span class="ork-stage-scale__code">' + esc(s.code) + "</span>" +
        '<span class="ork-stage-scale__title">' + esc(shortTitle) + "</span></button></li>";
    }).join("");
    var openStep = openCode ? findScaleStep(scale, openCode) : null;
    var panel = openStep && data && c ? renderStagePanel(data, c, openStep) : "";
    var scroll = '<div class="ork-stage-scale-wrap" style="--ork-scale-progress:' + pct + "%;--ork-scale-steps:" + scale.length +
      '"><div class="ork-stage-scale__track" aria-hidden="true"><div class="ork-stage-scale__track-fill"></div></div>' +
      '<ol class="ork-stage-scale" aria-label="Этапы рекламации">' + steps + "</ol></div>";
    return '<div class="ork-stage-scale-outer">' + scroll + panel + "</div>";
  }

  function claimSubtitleLine(c) {
    var parts = [c.category_label, c.type_label].filter(Boolean);
    if (c.amount_estimate > 0) parts.push(fmtRub(c.amount_estimate));
    return parts.join(" · ");
  }

  function needYouTitle() {
    return '<h2 class="ork-need-you__title">Что нужно от вас сейчас</h2>';
  }

  function normSrvHintPhrase(s) {
    return String(s || "").replace(/\.\s*$/, "").trim().toLowerCase();
  }

  function renderSrvPaymentBanner(show, hintText, compact) {
    if (!show) return "";
    var lead = "Не оплачивать подрядчику до решения по претензии.";
    var tail = "";
    if (hintText && normSrvHintPhrase(hintText) !== normSrvHintPhrase(lead)) {
      tail = hintText.indexOf(lead.replace(/\.$/, "")) === 0 ? hintText.slice(lead.length).trim() : hintText;
    }
    var compactCls = compact ? " ork-srv-hint--compact" : "";
    var tailHtml = compact ? '<span class="ork-srv-hint__tail">' + (tail ? esc(tail) : "") + "</span>" : (tail ? " " + esc(tail) : "");
    return '<p class="ork-srv-hint' + compactCls + '" role="note"><span class="ork-srv-hint__icon" aria-hidden="true"></span>' +
      "<span><span class=\"ork-srv-hint__lead\">" + esc(lead) + "</span>" +
      tailHtml + "</span></p>";
  }

  function approvalMetaLine(a) {
    var req = a.created_at ? fmtTimeShort(a.created_at) : "—";
    var due = a.due_at ? fmtDayShort(a.due_at) + " " + new Date(a.due_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" }) : "—";
    return "Запрошено " + req + ", срок " + due;
  }

  function expertRequestDueMeta(requestedAt) {
    if (!requestedAt) return "—";
    var d = new Date(requestedAt);
    if (isNaN(d.getTime())) return "—";
    var due = new Date(d.getTime() + 24 * 60 * 60 * 1000);
    return (
      fmtDayShort(due) +
      " " +
      due.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" })
    );
  }

  function renderExpertRequestCard(data) {
    var ex = data.open_expert_request;
    if (!ex) return "";
    if (ex.expert_user_id === window.__orkViewerUserId && !ex.closed_at) return "";
    var answered = ex.answered_at || ex.closed_at;
    var chip = answered
      ? '<span class="ork-chip ork-chip--ok">Ответил</span>'
      : '<span class="ork-chip ork-chip--warn">Ждём ответ с ' + esc(fmtTimeShort(ex.requested_at) || "—") + "</span>";
    var cats = (ex.expert_categories || [])
      .map(function (c) { return CATEGORY_LABELS[c] || c; })
      .concat(ex.factory_coordinator ? ["фабрика"] : [])
      .join(", ");
    return '<section class="ork-claim-card ork-claim-card--expert"><h2 class="ork-h2">Запрос эксперту</h2>' +
      '<div class="ork-claim-expert-line">' +
      "<strong>" + esc(ex.expert_name || "") + "</strong>" + chip +
      (cats ? '<span class="ork-muted"> · ' + esc(cats) + "</span>" : "") +
      '</div><p class="ork-pre ork-pre--tight">' + escLink(ex.question_text || "") + "</p></section>";
  }

  function draftNeedYouMeta(c, d) {
    var label = DRAFT_LABELS[d.kind] || d.kind || "Черновик";
    var targets = c.sla_targets || c.sla || {};
    var dueKey =
      d.kind === "client_reply" ? "client_reply_due" : d.kind === "factory_request" || d.kind === "warehouse_request"
        ? "materials_due"
        : "decision_due";
    var dueRaw = targets[dueKey] || c.sla_due_at;
    if (!dueRaw) return label;
    var dueD = new Date(dueRaw);
    if (isNaN(dueD.getTime())) return label;
    var dueStr =
      fmtDayShort(dueRaw) +
      " " +
      dueD.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });
    return label + " · срок " + dueStr;
  }

  function renderDraftDecisionBlock(data, c) {
    var d = data.pending_draft_action;
    if (!d || !data.canEditClaimActions) return "";
    if (d.linked_approval_id) return "";
    var editing = claimDraftEdit && claimDraftEdit.kind === d.kind && claimDraftEdit.place === "need";
    var body = editing
      ? '<textarea class="ork-textarea" id="ork-draft-edit-text" rows="4">' + esc(d.text || "") + "</textarea>"
      : '<div class="ork-pre">' + escLink(d.text || "") + "</div>";
    var btns = editing
      ? '<button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
        esc(d.kind) +
        '" data-draft-mode="edited">' +
        orkActBtnInner("pencil", "Согласовать с правкой") +
        "</button>" +
        '<button type="button" class="workspace-button workspace-button--secondary" data-draft-cancel-edit>Отмена</button>'
      : '<button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
        esc(d.kind) +
        '" data-draft-mode="agreed">' +
        orkActBtnInner("check", "Согласовать как есть") +
        "</button>" +
        '<button type="button" class="workspace-button workspace-button--secondary" data-draft-edit="' +
        esc(d.kind) +
        '" data-draft-edit-place="need">' +
        orkActBtnInner("pencil", "Править") +
        "</button>";
    return (
      '<div class="ork-need-you__decision">' +
      '<div class="ork-need-you__decision-main">' +
      '<p class="ork-muted ork-row__meta">' + esc(draftNeedYouMeta(c, d)) + "</p>" +
      body +
      "</div>" +
      '<div class="ork-need-you__decision-aside ork-need-you__decision-aside--draft">' +
      '<div class="ork-actions ork-actions--decision">' +
      btns +
      "</div></div></div>"
    );
  }

  function hasPendingDraftForNeedYou(data) {
    var d = data.pending_draft_action;
    return Boolean(d && data.canEditClaimActions && !d.linked_approval_id);
  }

  function claimTakeManualShownInNow(data, c, mine) {
    var ml = data.manual_lead;
    return Boolean(ml && ml.can_take && !c.closed_at && ml.failure_agent_lead);
  }

  function manualFailureShownInPrimaryUi(data, c, mine) {
    if (data.card_mode !== "full") return false;
    var ui = window.OrkClaimNowUi;
    if (!ui) return false;
    var pres = ui.resolveNowPresentation(buildNowPresentationInput(data, c, mine || []));
    return pres.state === "agent_stalled";
  }

  function renderManualFailureBanner(data, c, mine) {
    mine = mine || [];
    var ml = data.manual_lead;
    if (!ml || data.lifecycle_mode !== "active" || !ml.failure_agent_lead) return "";
    if (manualFailureShownInPrimaryUi(data, c, mine)) return "";
    return (
      '<div class="ork-manual-failure-banner" id="ork-manual-failure-banner" role="status"><p class="ork-manual-failure-banner__text">' +
      esc((c.agent_title || "Агент") + " остановился на этапе «" + (ml.agent_stopped_stage || c.stage_name || c.stage || "—") +
        "». Возьмите рекламацию в работу, чтобы продолжить вручную.") +
      "</p></div>"
    );
  }

  function buildNowPresentationInput(data, c, mine) {
    var fields = c.fields || {};
    var outcome = typeof fields.decision_label === "string" && fields.decision_label.trim()
      ? fields.decision_label.trim()
      : c.decision_amount > 0
        ? fmtRub(c.decision_amount)
        : "";
    return {
      lifecycleMode: data.lifecycle_mode,
      lifecycleBanner: data.lifecycle_banner,
      manualLead: data.manual_lead,
      waitingOn: data.waiting_on,
      agentQuestion: data.agent_question,
      claim: Object.assign({}, c, {
        status_label: (data.manual_lead && data.manual_lead.status_label) || c.status_label || "",
      }),
      stageScale: data.stage_scale,
      openExpertRequest: data.open_expert_request,
      pendingDraftAction: data.pending_draft_action,
      canEditClaimActions: data.canEditClaimActions,
      viewerUserId: window.__orkViewerUserId,
      mineApprovalsCount: (mine || []).length,
      canArchive: data.canArchiveClaimActions,
      canManageDeleted: data.canManageDeletedClaims,
      closedAt: c.closed_at,
      formatDayShort: fmtDayShort,
      formatTimeShort: fmtTimeShort,
      draftLabelForKind: function (k) { return DRAFT_LABELS[k]; },
      closeOutcome: outcome,
    };
  }

  function resetClaimAqUi() {
    claimAqUi = {
      choice: null,
      ownText: "",
      remember: false,
      files: [],
      reassignOpen: false,
      assigneeQ: "",
      remindDone: false,
      busy: false,
      error: "",
    };
  }

  function agentQuestionKbLineHtml(kb) {
    if (!kb || kb.status === "none") return "";
    if (kb.status === "pending") return '<p class="ork-aq__kb ork-muted">Ответ передан Библиотекарю.</p>';
    if (kb.status === "skipped") return '<p class="ork-aq__kb ork-muted">В базу знаний не сохранено.</p>';
  if (kb.status === "confirmed" && kb.entry_id) {
      return (
        '<p class="ork-aq__kb">Запись «' + esc(kb.title) + "» подтверждена, повтор не создан. " +
        '<a class="ork-aq__kb-link" href="/kb/' + esc(kb.entry_id) + '">Открыть</a></p>'
      );
    }
    if ((kb.status === "saved" || kb.status === "confirmed") && kb.entry_id) {
      return (
        '<p class="ork-aq__kb">Ответ сохранён в базу знаний: «' + esc(kb.title) + "». " +
        '<a class="ork-aq__kb-link" href="/kb/' + esc(kb.entry_id) + '">Открыть</a></p>'
      );
    }
    return "";
  }

  function formatAgentQuestionDetailLines(aq, mobile) {
    if (!aq) return [];
    var lines = [];
    if (aq.created_at) {
      var asked = fmtTimeShort(aq.created_at) || "—";
      var remind = aq.remind_at ? fmtTimeShort(aq.remind_at) : null;
      var escAt = aq.escalate_at ? fmtTimeShort(aq.escalate_at) : null;
      if (remind && escAt) {
        lines.push("Вопрос задан в " + asked + ". Напомним в " + remind + ". Если ответа не будет, в " + escAt + " сообщим владельцу.");
      } else if (asked) {
        lines.push("Вопрос задан " + asked + ".");
      }
    }
    var opts = aq.options || [];
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (o.kb_entry_id && o.kb_entry_title) {
        lines.push("Первый вариант взят из базы знаний: «" + o.kb_entry_title + "».");
        break;
      }
    }
    if (aq.kind === "client_text") {
      lines.push("Агент запишет выбранный текст в задачу Б24 после #орк. Прежний текст для клиента заменится.");
    }
    return lines;
  }

  function renderAgentQuestionOptions(aq, mobile) {
    var opts = aq.options || [];
    var isClient = aq.kind === "client_text";
    var choice = claimAqUi.choice;
    var ownOpen = choice === "own";
    var rows = opts
      .map(function (o) {
        var on = choice === o.key ? " ork-aq__opt--on" : "";
        var body = isClient
          ? '<span class="ork-aq__opt-text">' + escLink(o.text || "") + "</span>"
          : '<span class="ork-aq__opt-label">' + esc(o.label || o.key) + "</span>";
        var kb = o.kb_entry_id
          ? '<span class="ork-aq__opt-kb">по базе знаний</span>'
          : "";
        return (
          '<label class="ork-aq__opt' +
          on +
          '"><input type="radio" name="ork-aq-choice" class="ork-aq__radio" data-aq-choice="' +
          esc(o.key) +
          '"' +
          (choice === o.key ? " checked" : "") +
          " />" +
          '<span class="ork-aq__opt-body">' +
          body +
          kb +
          "</span></label>"
        );
      })
      .join("");
    var ownLabel = isClient ? "Свой текст" : "Свой ответ";
    rows +=
      '<label class="ork-aq__opt' +
      (ownOpen ? " ork-aq__opt--on" : "") +
      '"><input type="radio" name="ork-aq-choice" class="ork-aq__radio" data-aq-choice="own"' +
      (ownOpen ? " checked" : "") +
      ' /><span class="ork-aq__opt-body">' +
      esc(ownLabel) +
      "</span></label>";
    var ownBlock =
      '<div class="ork-aq__own' +
      (ownOpen ? "" : " clients-hidden") +
      '" id="ork-aq-own">' +
      '<textarea class="ork-textarea ork-aq__textarea" id="ork-aq-own-text" rows="' +
      (isClient ? 6 : 4) +
      '" placeholder="' +
      (isClient ? "Текст для клиента" : "Ваш ответ") +
      '">' +
      esc(claimAqUi.ownText || "") +
      "</textarea>" +
      (isClient
        ? ""
        : '<button type="button" class="ork-aq__link-btn" data-aq-attach>Прикрепить фото или файл</button>' +
          '<input type="file" id="ork-aq-file-input" class="clients-hidden" multiple accept="image/*,.pdf,.doc,.docx,.xls,.xlsx" />' +
          '<ul class="ork-aq__files" id="ork-aq-files">' +
          claimAqUi.files
            .map(function (f, idx) {
              return (
                '<li><span class="ork-aq__file-name">' +
                esc(f.name) +
                '</span><button type="button" class="ork-aq__file-rm" data-aq-rm-file="' +
                idx +
                '" aria-label="Удалить">×</button></li>'
              );
            })
            .join("") +
          "</ul>") +
      (isClient && choice && choice !== "own"
        ? '<button type="button" class="ork-aq__link-btn" data-aq-edit-pick>Править этот текст</button>'
        : "") +
      "</div>";
    var rememberLabel = isClient ? "Сохранить текст как шаблон" : "Запомнить для похожих случаев";
    var remember =
      '<label class="ork-aq__remember"><input type="checkbox" id="ork-aq-remember"' +
      (claimAqUi.remember ? " checked" : "") +
      ' /><span>' +
      esc(rememberLabel) +
      "</span></label>";
    var clientNote = isClient ? '<p class="ork-aq__client-note">Клиент увидит этот текст в ЛК.</p>' : "";
    var err = claimAqUi.error ? '<p class="ork-aq__error" role="alert">' + esc(claimAqUi.error) + "</p>" : "";
    return (
      '<div class="ork-aq">' +
      '<div class="ork-aq__opts" role="radiogroup" aria-label="Варианты ответа">' +
      rows +
      "</div>" +
      ownBlock +
      remember +
      clientNote +
      err +
      "</div>"
    );
  }

  function renderAgentQuestionAnsweredBody(aq, c, mobile) {
    var agentName = c.agent_title || "Агент";
    var lead =
      aq.kind === "client_text"
        ? "Текст передан агенту. Клиент увидит его в ЛК после записи в задачу Б24."
        : "Агент «" + agentName + "» получил ваш ответ и продолжает работу.";
    var text = aq.answer_text || "";
    var files = (aq.files || [])
      .map(function (f) {
        return (
          '<a class="ork-aq__file-dl" href="/api/ork/agent-questions/' +
          esc(aq.id) +
          "/files/" +
          esc(f.file_id) +
          '">' +
          esc(f.name) +
          "</a>"
        );
      })
      .join(" ");
    return (
      '<p class="ork-now__what">' +
      esc(lead) +
      "</p>" +
      renderNowQuoteHtml(text, "aq-ans", mobile) +
      (files ? '<p class="ork-aq__files-dl">' + files + "</p>" : "") +
      agentQuestionKbLineHtml(aq.kb)
    );
  }

  function renderAgentQuestionReassignPanel(aq) {
    if (!claimAqUi.reassignOpen || !aq.can_reassign) return "";
    return (
      '<div class="ork-aq__reassign" id="ork-aq-reassign">' +
      '<p class="ork-muted">Выберите, кому передать вопрос.</p>' +
      '<input type="search" class="field__input ork-aq__assignee-q" id="ork-aq-assignee-q" placeholder="Сотрудник или должность" value="' +
      esc(claimAqUi.assigneeQ || "") +
      '" />' +
      '<ul class="ork-aq__assignees" id="ork-aq-assignee-list"></ul>' +
      '<button type="button" class="workspace-button workspace-button--secondary" data-aq-reassign-cancel>Отмена</button>' +
      "</div>"
    );
  }

  function renderAgentQuestionActionsHtml(data, aq, pres, mobile) {
    if (!aq) return "";
    var busy = claimAqUi.busy ? " disabled" : "";
    var isClient = pres.state === "your_turn_client_text" || aq.kind === "client_text";
    var waitingOnOther =
      (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") &&
      aq.is_addressee === false &&
      aq.can_answer &&
      !claimAqAnswerSelf;
    if (waitingOnOther) {
      var selfLabel = isClient ? "Выбрать самому" : "Ответить самому";
      var remindBtnWait = aq.can_remind
        ? '<button type="button" class="workspace-button workspace-button--secondary" data-aq-remind' +
          (claimAqUi.remindDone ? " disabled" : "") +
          ">" +
          (claimAqUi.remindDone ? "Напоминание отправлено" : orkActBtnInner("bell", "Напомнить")) +
          "</button>"
        : "";
      var reassignWait = aq.can_reassign
        ? '<button type="button" class="workspace-button workspace-button--secondary" data-aq-reassign-open>' +
          orkActBtnInner("user-plus", "Передать другому") +
          "</button>"
        : "";
      return (
        '<div class="ork-now__actions ork-aq__actions">' +
        remindBtnWait +
        reassignWait +
        '<button type="button" class="pc-link ork-aq__self" data-aq-self data-testid="ork-aq-self">' +
        esc(selfLabel) +
        "</button></div>" +
        renderAgentQuestionReassignPanel(aq)
      );
    }
    if (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") {
      var primary = pres.state === "your_turn_client_text" ? "Отправить клиенту" : "Ответить агенту";
      var cancelSelf =
        claimAqAnswerSelf && aq.is_addressee === false
          ? '<button type="button" class="workspace-button workspace-button--secondary" data-aq-self-cancel>Отмена</button>'
          : "";
      var primaryInner =
        pres.state === "your_turn_client_text"
          ? esc(primary)
          : orkActBtnInner("check", primary);
      return (
        '<div class="ork-now__actions ork-aq__actions">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-aq-submit' +
        busy +
        ">" +
        primaryInner +
        "</button>" +
        '<button type="button" class="workspace-button workspace-button--secondary" data-aq-reassign-open' +
        busy +
        ">" +
        orkActBtnInner("user-plus", "Передать другому") +
        "</button>" +
        cancelSelf +
        "</div>" +
        renderAgentQuestionReassignPanel(aq)
      );
    }
    if (pres.state === "wait_agent_question") {
      var remindBtn = aq.can_remind
        ? '<button type="button" class="workspace-button workspace-button--primary" data-aq-remind' +
          (claimAqUi.remindDone ? " disabled" : "") +
          ">" +
          (claimAqUi.remindDone ? "Напоминание отправлено" : orkActBtnInner("bell", "Напомнить")) +
          "</button>"
        : "";
      var reassign =
        aq.can_reassign
          ? '<button type="button" class="workspace-button workspace-button--secondary" data-aq-reassign-open>' +
            orkActBtnInner("user-plus", "Передать другому") +
            "</button>"
          : "";
      return (
        '<div class="ork-now__actions ork-aq__actions">' +
        remindBtn +
        reassign +
        "</div>" +
        renderAgentQuestionReassignPanel(aq)
      );
    }
    return "";
  }

  function renderNowQuoteHtml(text, key, mobile) {
    var t = String(text || "");
    if (!t) return "";
    var ui = window.OrkClaimNowUi;
    var clamp = mobile && ui && ui.textNeedsClamp(t);
    var expanded = claimNowTextExpanded[key];
    var cls = "ork-now__quote" + (clamp && !expanded ? " ork-now__quote--clamp" : "");
    var toggle = clamp
      ? '<button type="button" class="ork-now__text-toggle" data-claim-now-text="' + esc(key) + '">' +
        (expanded ? "Свернуть текст" : "Показать весь текст") + "</button>"
      : "";
    return '<div class="' + cls + '"><p>' + escLink(t) + "</p></div>" + toggle;
  }

  function buildNowDetailLines(data, c, pres, mobile) {
    var lines = [];
    var lc = data.lifecycle_mode || "active";
    var hideDue = lc === "archived" || lc === "deleted";
    if (!hideDue && c.sla_due_at) {
      var dueNote = fmtDayShort(c.sla_due_at) + " " +
        new Date(c.sla_due_at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit" });
      if (c.sla === "overdue" || new Date(c.sla_due_at).getTime() < Date.now()) {
        lines.push("Просрочено · срок был " + dueNote);
      } else {
        lines.push("Срок: " + dueNote);
      }
    }
  var waitSince = data.waiting_on && data.waiting_on.since_at;
    if (waitSince && pres.idleNote) {
      lines.push("Ждём с " + (fmtTimeShort(waitSince) || "—"));
    }
    var ui = window.OrkClaimNowUi;
    if (ui) {
      ui.buildAlsoWaitingLabels(buildNowPresentationInput(data, c, [])).forEach(function (x) {
        lines.push("Также ждём: " + x + ".");
      });
    }
    if (data.payment_hint && data.payment_hint_text) {
      var lead = "Не оплачивать подрядчику до решения по претензии.";
      var tail = data.payment_hint_text.indexOf(lead.replace(/\.$/, "")) === 0
        ? data.payment_hint_text.slice(lead.length).trim()
        : data.payment_hint_text;
      if (tail) lines.push(tail);
      else if (!mobile) lines.push(lead);
    } else if (data.payment_hint && mobile) {
      lines.push("Оплата подрядчику остановлена до решения по претензии.");
    }
    var b = data.lifecycle_banner;
    if (pres.state === "archived" && b) {
      if (b.reason) lines.push("Причина: " + b.reason);
      lines.push("Не участвует в сроках, дашборде и напоминаниях.");
      lines.push("Агенты по ней не работают.");
    }
    if (pres.state === "deleted" && b) {
      if (b.reason) lines.push("Причина: " + b.reason);
      lines.push("Сотрудники её не видят, агенты по ней не работают.");
      lines.push("До окончательного удаления её можно восстановить.");
    }
    if (expertTurnForViewerFromData(data) && data.open_expert_request) {
      lines.push("Запрошено " + (fmtTimeShort(data.open_expert_request.requested_at) || "—") + ".");
    }
    return lines.filter(Boolean);
  }

  function expertTurnForViewerFromData(data) {
    var ex = data.open_expert_request;
    return ex && !ex.closed_at && ex.expert_user_id === window.__orkViewerUserId;
  }

  function renderNowActionsHtml(data, c, pres, mobile) {
    var parts = [];
    var lc = data.lifecycle_mode || "active";
    var closed = Boolean(c.closed_at);
    var ml = data.manual_lead || {};
    if (pres.showRestore && mobile) {
      var restoreLabel = pres.state === "deleted" ? "Восстановить" : "Вернуть из архива";
      var restoreAttr = pres.state === "deleted" ? "data-claim-restore" : "data-claim-unarchive";
      var restoreCls = mobile ? " workspace-button--primary ork-now__btn-primary" : " workspace-button--primary";
      parts.push('<button type="button" class="workspace-button' + restoreCls + '" ' + restoreAttr + ">" + esc(restoreLabel) + "</button>");
    }
    if (pres.state === "your_turn_expert") {
      parts.push(
        '<button type="button" class="workspace-button workspace-button--primary" data-claim-action="expert-reply">Ответить комментарием</button>',
      );
    }
    if (pres.state === "your_turn_draft" && hasPendingDraftForNeedYou(data)) {
      var d = data.pending_draft_action;
      var editing = claimDraftEdit && claimDraftEdit.kind === d.kind && claimDraftEdit.place === "need";
      if (editing) {
        parts.push(
          '<button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
            esc(d.kind) +
            '" data-draft-mode="edited">' +
            orkActBtnInner("pencil", "Согласовать с правкой") +
            "</button>",
          '<button type="button" class="workspace-button workspace-button--secondary" data-draft-cancel-edit>Отмена</button>',
        );
      } else {
        parts.push(
          '<button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
            esc(d.kind) +
            '" data-draft-mode="agreed">' +
            orkActBtnInner("check", "Согласовать как есть") +
            "</button>",
          '<button type="button" class="workspace-button workspace-button--secondary" data-draft-edit="' +
            esc(d.kind) +
            '" data-draft-edit-place="need">' +
            orkActBtnInner("pencil", "Править") +
            "</button>",
        );
      }
    }
    if (
      ml.can_take &&
      !closed &&
      ml.failure_agent_lead &&
      (pres.state === "agent_stalled" || pres.state === "your_turn_approval")
    ) {
      parts.push('<button type="button" class="workspace-button workspace-button--primary" data-claim-take-manual>Взять в работу</button>');
    }
    if (parts.length) {
      return '<div class="ork-now__actions">' + parts.join("") + "</div>";
    }
    return "";
  }

  function renderHandoffSection(data, c, mine, pres) {
    var hu = window.OrkClaimHandoffUi;
    if (!hu) return "";
    var ctx = hu.resolveHandoffContext({
      data: data,
      pres: pres,
      mine: mine,
      viewerUserId: window.__orkViewerUserId,
      draftLabelForKind: function (k) { return DRAFT_LABELS[k] || k; },
    });
    if (!ctx.showButton && claimHandoffUi.step === "idle") return "";
    claimHandoffUi.viewerUserId = window.__orkViewerUserId;
    if (ctx.pendingApprovalId) claimHandoffUi.pendingApprovalId = ctx.pendingApprovalId;
    if (ctx.draftKind) claimHandoffUi.draftKind = ctx.draftKind;
    claimHandoffUi.kind = ctx.kind;
    claimHandoffUi.confirmTitle = ctx.confirmTitle;
    return hu.renderWizard(claimHandoffUi, ctx, claimHandoffAssigneesCache || [], esc, fmtTimeShort);
  }

  function bindHandoffInteractions(root, data, c, mine, pres) {
    var hu = window.OrkClaimHandoffUi;
    if (!hu) return;
    var ctx = hu.resolveHandoffContext({
      data: data,
      pres: pres,
      mine: mine,
      viewerUserId: window.__orkViewerUserId,
      draftLabelForKind: function (k) { return DRAFT_LABELS[k] || k; },
    });
    function loadAssignees(cb) {
      if (claimHandoffAssigneesCache) return cb();
      request("/api/ork/agent-questions/assignees")
        .then(function (r) {
          claimHandoffAssigneesCache = r.items || r || [];
          cb();
        })
        .catch(function () { cb(); });
    }
    function handoffErr(err) {
      claimHandoffUi.busy = false;
      claimHandoffUi.error = (err && err.message) || "Не удалось выполнить.";
      renderClaim(data);
    }
    function handoffOk(res) {
      claimHandoffUi.busy = false;
      claimHandoffUi.error = "";
      claimHandoffUi.step = "done";
      claimHandoffUi.doneAt = new Date().toISOString();
      claimHandoffUi.doneAssigneeName = claimHandoffUi.targetName || ctx.waitAssigneeName || "";
      if (res && res.message) showClaimFlash(res.message);
      loadClaim();
    }
    root.querySelectorAll("[data-handoff-start]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        loadAssignees(function () {
          claimHandoffUi.step = "pick";
          claimHandoffUi.error = "";
          claimHandoffUi.assigneeQ = "";
          renderClaim(data);
        });
      });
    });
    root.querySelectorAll("[data-handoff-cancel], [data-handoff-back]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimHandoffUi = hu.initialState();
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-handoff-another]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        loadAssignees(function () {
          claimHandoffUi.step = "pick";
          claimHandoffUi.assigneeQ = "";
          claimHandoffUi.error = "";
          renderClaim(data);
        });
      });
    });
    var search = root.querySelector("#ork-handoff-search");
    if (search) {
      search.addEventListener("input", function () {
        claimHandoffUi.assigneeQ = search.value || "";
        renderClaim(data);
      });
    }
    root.querySelectorAll("[data-handoff-pick]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimHandoffUi.targetUserId = btn.getAttribute("data-handoff-pick");
        claimHandoffUi.targetName = btn.getAttribute("data-handoff-name") || "";
        claimHandoffUi.targetSubtitle = btn.getAttribute("data-handoff-sub") || "";
        claimHandoffUi.step = "confirm";
        claimHandoffUi.error = "";
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-handoff-commit]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (claimHandoffUi.busy || !claimHandoffUi.targetUserId) return;
        claimHandoffUi.busy = true;
        claimHandoffUi.error = "";
        renderClaim(data);
        var p;
        if (claimHandoffUi.kind === "draft" && claimHandoffUi.draftKind) {
          p = request(
            "/api/ork/claims/" + encodeURIComponent(c.id) + "/drafts/" + encodeURIComponent(claimHandoffUi.draftKind) + "/reassign",
            { method: "POST", body: { user_id: claimHandoffUi.targetUserId } },
          );
        } else if (claimHandoffUi.pendingApprovalId) {
          p = request("/api/ork/approvals/" + encodeURIComponent(claimHandoffUi.pendingApprovalId) + "/reassign", {
            method: "POST",
            body: { user_id: claimHandoffUi.targetUserId },
          });
        } else {
          claimHandoffUi.busy = false;
          return;
        }
        p.then(handoffOk).catch(handoffErr);
      });
    });
    root.querySelectorAll("[data-handoff-return]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (claimHandoffUi.busy || !claimHandoffUi.pendingApprovalId) return;
        claimHandoffUi.busy = true;
        request("/api/ork/approvals/" + encodeURIComponent(claimHandoffUi.pendingApprovalId) + "/reassign", {
          method: "POST",
          body: { return_to_self: true },
        })
          .then(function (res) {
            claimHandoffUi = hu.initialState();
            if (res && res.message) showClaimFlash(res.message);
            loadClaim();
          })
          .catch(handoffErr);
      });
    });
    root.querySelectorAll("[data-handoff-remind]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (claimHandoffUi.remindDone || claimHandoffUi.busy || !claimHandoffUi.pendingApprovalId) return;
        claimHandoffUi.busy = true;
        request("/api/ork/approvals/" + encodeURIComponent(claimHandoffUi.pendingApprovalId) + "/remind", {
          method: "POST",
          body: {},
        })
          .then(function (res) {
            claimHandoffUi.busy = false;
            claimHandoffUi.remindDone = true;
            if (res && res.message) showClaimFlash(res.message);
            renderClaim(data);
          })
          .catch(handoffErr);
      });
    });
  }

  function turnHeadlineToneClass(summary, pres) {
    if (!summary || !pres) return "";
    if (pres.state === "closed" || pres.state === "archived" || pres.state === "deleted") return "";
    if (summary.tone === "mine") return "ork-turn__headline--mine";
    if (summary.tone === "wait") return "ork-turn__headline--wait";
    if (summary.tone === "agent") return "ork-turn__headline--agent";
    if (summary.tone === "bad") return "ork-turn__headline--bad";
    return "";
  }

  function renderNowBlock(data, c, mine) {
    var ui = window.OrkClaimNowUi;
    if (!ui) return renderNeedYouBlockLegacy(data, c, mine);
    var mobile = isClaimMobileLayout();
    var presInput = buildNowPresentationInput(data, c, mine);
    var pres = ui.resolveNowPresentation(presInput);
    var detailLines = buildNowDetailLines(data, c, pres, mobile);
    var summary = ui.buildNowSummary(presInput, pres, {
      answerSelf: claimAqAnswerSelf,
      detailLines: detailLines,
    });
    var iconKey = String(pres.icon || summary.icon || "bot").replace(/[^a-z0-9_-]/gi, "");
    var toneCls = turnHeadlineToneClass(summary, pres);
    var ringTone =
      summary.tone === "mine"
        ? " ork-turn__icon-ring--mine"
        : summary.tone === "wait"
          ? " ork-turn__icon-ring--wait"
          : summary.tone === "agent"
            ? " ork-turn__icon-ring--agent"
            : summary.tone === "bad"
              ? " ork-turn__icon-ring--bad"
              : "";
    var uiIcons = window.OrkClaimIconsUi;
    var iconSvg = uiIcons && uiIcons.summaryIcon ? uiIcons.summaryIcon(iconKey, mobile ? 21 : 15) : "";
    var stageHtml = pres.stageLine ? '<p class="ork-turn__stage">' + esc(pres.stageLine) + "</p>" : "";
    var headlineHtml =
      '<h2 class="ork-turn__headline ' +
      toneCls +
      '"><span class="ork-turn__icon-ring' +
      ringTone +
      '" aria-hidden="true">' +
      iconSvg +
      '</span><span class="ork-turn__headline-text">' +
      escDisp(pres.headline || summary.who || "") +
      "</span></h2>";
    var whatHtml = summary.what
      ? '<p class="ork-turn__what ork-now__what" data-testid="ork-turn-what">' + escDisp(summary.what) + "</p>"
      : "";
    var notesHtml = (summary.notes || [])
      .map(function (n) {
        return '<p class="ork-turn__note ork-now__note">' + escDisp(n) + "</p>";
      })
      .join("");
    var nextHtml =
      summary.next && pres.state !== "closed"
        ? '<p class="ork-turn__next" data-testid="ork-turn-next">' +
          claimIco("arrow-right", 16) +
          "<span>Дальше: " +
          escDisp(summary.next) +
          "</span></p>"
        : "";

    var aq = data.agent_question;
    var aqWaitingOther =
      aq &&
      (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") &&
      aq.is_addressee === false &&
      aq.can_answer &&
      !claimAqAnswerSelf;
    var showAqOptions =
      aq &&
      (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") &&
      !aqWaitingOther;
    var bodyMain = "";
    if (showAqOptions) {
      bodyMain = renderNowQuoteHtml(aq.question, "aq-q", mobile) + renderAgentQuestionOptions(aq, mobile);
    } else if (
      (pres.state === "wait_agent_question" || aqWaitingOther) &&
      aq
    ) {
      bodyMain = renderNowQuoteHtml(aq.question, "aq-q", mobile);
    } else if (pres.state === "agent_question_answered" && aq && aq.answer_text) {
      bodyMain = renderNowQuoteHtml(aq.answer_text, "aq-ans", mobile);
    } else if (pres.state === "your_turn_expert" && data.open_expert_request) {
      bodyMain = renderNowQuoteHtml(data.open_expert_request.question_text, "expert", mobile);
    } else if (pres.state === "your_turn_draft" && hasPendingDraftForNeedYou(data)) {
      var d = data.pending_draft_action;
      var editing = claimDraftEdit && claimDraftEdit.kind === d.kind && claimDraftEdit.place === "need";
      bodyMain = editing
        ? '<textarea class="ork-textarea ork-now__edit" id="ork-draft-edit-text" rows="5">' + esc(d.text || "") + "</textarea>"
        : renderNowQuoteHtml(d.text, "draft", mobile);
    }

    var approvalBlocks = "";
    if (pres.state === "your_turn_approval" && mine.length) {
      approvalBlocks = mine
        .map(function (a) {
          var drafts = c.drafts || [];
          var mgr = drafts.find(function (dd) { return dd.kind === "manager_task"; });
          var clientDraft = a.draft_text || (drafts.find(function (dd) { return dd.kind === "client_reply"; }) || {}).text;
          var controls = decisionControls(Object.assign({}, a, { draft_text: clientDraft, draft_kind: "client_reply" }), true);
          return (
            '<div class="ork-now__approval">' +
            renderNowQuoteHtml(a.question, "appr-" + a.id, mobile) +
            '<p class="ork-muted ork-row__meta">' + esc(approvalMetaLine(a)) + "</p>" +
            (mgr
              ? '<div class="ork-draft-readonly"><div class="ork-draft-readonly__kind">Задача менеджеру</div><div class="ork-pre">' +
                escLink(mgr.text) + "</div></div>"
              : "") +
            '<div class="ork-now__decision-aside">' + controls + "</div></div>"
          );
        })
        .join("");
    }

    var actions = renderNowActionsHtml(data, c, pres, mobile);
    if (pres.state === "your_turn_approval") {
      actions = actions || "";
    }
    if (
      aq &&
      (pres.state === "your_turn_agent_question" ||
        pres.state === "your_turn_client_text" ||
        pres.state === "wait_agent_question")
    ) {
      actions = renderAgentQuestionActionsHtml(data, aq, pres, mobile);
    }
    var moreDetails = summary.details || [];
    var showDetails = claimNowMoreExpanded;
    var moreHtml = moreDetails.length
      ? '<button type="button" class="ork-now__more ork-turn__more' +
        (showDetails ? " ork-now__more--open" : "") +
        '" data-claim-now-more aria-expanded="' +
        (showDetails ? "true" : "false") +
        '"><span>Подробнее</span>' + claimIco("chevron-down", 16) + "</button>" +
        '<ul class="ork-now__details ork-turn__details' +
        (showDetails ? "" : " clients-hidden") +
        '">' +
        moreDetails.map(function (l) { return "<li>" + escDisp(l) + "</li>"; }).join("") +
        "</ul>"
      : "";

    var handoffHtml = renderHandoffSection(data, c, mine, pres);
    var layoutCls = mobile ? " ork-now--mobile ork-turn--mobile" : " ork-now--desktop ork-turn--desktop";
    var actionsHtml = actions ? '<div class="ork-turn__actions ork-now__actions">' + actions + "</div>" : "";
    return (
      '<section class="ork-claim-card ork-turn ork-now' +
      layoutCls +
      '" data-testid="ork-turn" aria-label="Чей ход">' +
      stageHtml +
      headlineHtml +
      whatHtml +
      notesHtml +
      nextHtml +
      bodyMain +
      approvalBlocks +
      handoffHtml +
      actionsHtml +
      moreHtml +
      "</section>"
    );
  }

  function buildNowActionCardParts(data, c, mine, pres, summary) {
    var mobile = false;
    var aq = data.agent_question;
    var aqWaitingOther =
      aq &&
      (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") &&
      aq.is_addressee === false &&
      aq.can_answer &&
      !claimAqAnswerSelf;
    var showAqOptions =
      aq &&
      (pres.state === "your_turn_agent_question" || pres.state === "your_turn_client_text") &&
      !aqWaitingOther;
    var bodyMain = "";
    if (showAqOptions) {
      bodyMain = renderNowQuoteHtml(aq.question, "aq-q", mobile) + renderAgentQuestionOptions(aq, mobile);
    } else if ((pres.state === "wait_agent_question" || aqWaitingOther) && aq) {
      bodyMain = renderNowQuoteHtml(aq.question, "aq-q", mobile);
    } else if (pres.state === "agent_question_answered" && aq && aq.answer_text) {
      bodyMain = renderNowQuoteHtml(aq.answer_text, "aq-ans", mobile);
    } else if (pres.state === "your_turn_expert" && data.open_expert_request) {
      bodyMain = renderNowQuoteHtml(data.open_expert_request.question_text, "expert", mobile);
    } else if (pres.state === "your_turn_draft" && hasPendingDraftForNeedYou(data)) {
      var d = data.pending_draft_action;
      var editing = claimDraftEdit && claimDraftEdit.kind === d.kind && claimDraftEdit.place === "need";
      bodyMain = editing
        ? '<textarea class="ork-textarea ork-now__edit" id="ork-draft-edit-text" rows="5">' + esc(d.text || "") + "</textarea>"
        : renderNowQuoteHtml(d.text, "draft", mobile);
    }
    var approvalBlocks = "";
    if (pres.state === "your_turn_approval" && mine.length) {
      approvalBlocks = mine
        .map(function (a) {
          var drafts = c.drafts || [];
          var mgr = drafts.find(function (dd) { return dd.kind === "manager_task"; });
          var clientDraft = a.draft_text || (drafts.find(function (dd) { return dd.kind === "client_reply"; }) || {}).text;
          var controls = decisionControls(Object.assign({}, a, { draft_text: clientDraft, draft_kind: "client_reply" }), true);
          return (
            '<div class="ork-now__approval">' +
            renderNowQuoteHtml(a.question, "appr-" + a.id, mobile) +
            '<p class="ork-muted ork-row__meta">' + esc(approvalMetaLine(a)) + "</p>" +
            (mgr
              ? '<div class="ork-draft-readonly"><div class="ork-draft-readonly__kind">Задача менеджеру</div><div class="ork-pre">' +
                escLink(mgr.text) + "</div></div>"
              : "") +
            '<div class="ork-now__decision-aside">' + controls + "</div></div>"
          );
        })
        .join("");
    }
    var actions = renderNowActionsHtml(data, c, pres, mobile);
    if (pres.state === "your_turn_approval") {
      actions = actions || "";
    }
    if (
      aq &&
      (pres.state === "your_turn_agent_question" ||
        pres.state === "your_turn_client_text" ||
        pres.state === "wait_agent_question")
    ) {
      actions = renderAgentQuestionActionsHtml(data, aq, pres, mobile);
    }
    var moreDetails = summary.details || [];
    function buildMoreDetailsHtml(details, expanded) {
      if (!details.length) return "";
      return (
        '<button type="button" class="ork-now__more ork-turn__more' +
        (expanded ? " ork-now__more--open" : "") +
        '" data-claim-now-more aria-expanded="' +
        (expanded ? "true" : "false") +
        '"><span>Подробнее</span>' + claimIco("chevron-down", 16) + "</button>" +
        '<ul class="ork-now__details ork-turn__details' +
        (expanded ? "" : " clients-hidden") +
        '">' +
        details.map(function (l) { return "<li>" + escDisp(l) + "</li>"; }).join("") +
        "</ul>"
      );
    }
    var showDetailsAction =
      summary.tone !== "mine" ? !claimNowMoreCollapsed : claimNowMoreExpanded;
    var moreHtmlSummary = buildMoreDetailsHtml(moreDetails, claimNowMoreExpanded);
    var moreHtmlAction = buildMoreDetailsHtml(moreDetails, showDetailsAction);
    var handoffHtml = renderHandoffSection(data, c, mine, pres);
    var hasHandoffCard =
      Boolean(handoffHtml) &&
      (handoffHtml.indexOf("data-handoff-start") >= 0 ||
        handoffHtml.indexOf("ork-handoff--pick") >= 0 ||
        handoffHtml.indexOf("ork-handoff--confirm") >= 0 ||
        handoffHtml.indexOf("ork-handoff--done") >= 0);
    var hasFields =
      Boolean(approvalBlocks) ||
      Boolean(showAqOptions) ||
      hasHandoffCard ||
      (pres.state === "your_turn_draft" && hasPendingDraftForNeedYou(data)) ||
      (pres.state === "your_turn_expert" && data.open_expert_request);
    var hasQuote = Boolean(bodyMain) && bodyMain.indexOf("ork-now__quote") >= 0;
    var actionBtnCount = 0;
    if (actions) {
      var m = actions.match(/<button\b/gi);
      actionBtnCount = m ? m.length : 0;
    }
    var ui = window.OrkClaimNowUi;
    var mode = ui ? ui.actionCardMode({ hasFields: hasFields, buttons: actionBtnCount, hasQuote: hasQuote }) : "none";
    if (pres.state === "wait_expert") mode = "none";
    var inActionCard = mode === "card";
    var mainBlock = bodyMain + approvalBlocks + handoffHtml;
    var actionsBlock = actions
      ? '<div class="ork-k4-act__actions ork-turn__actions ork-now__actions">' + actions + "</div>"
      : "";
    var summaryTailHtml = inActionCard ? "" : moreHtmlSummary;
    var innerHtml = mainBlock + actionsBlock + (inActionCard ? moreHtmlAction : "");
    if (isClaimK4DesktopLayout() && inActionCard) {
      innerHtml =
        '<div class="ork-k4-act__scroll">' +
        mainBlock +
        "</div>" +
        actionsBlock +
        moreHtmlAction;
    }
    return {
      mode: mode,
      innerHtml: innerHtml,
      actionsHtml: actions,
      hasQuote: hasQuote,
      bodyMain: bodyMain,
      summaryTailHtml: summaryTailHtml,
    };
  }

  function ensureK4StageSelection(scale, c) {
    var scUi = window.OrkClaimStageChatUi;
    if (!scale || !scale.length) return;
    if (claimStagePanelOpen) return;
    if (c.closed_at) {
      claimStagePanelOpen = scale[scale.length - 1].code;
      return;
    }
    if (scUi) claimStagePanelOpen = scUi.defaultStepCode(scale);
  }

  function renderK4StageCardInner(data, c, mine, step, bucket, pres) {
    var scUi = window.OrkClaimStageChatUi;
    var stUi = window.OrkClaimStageUi;
    var k3 = window.OrkClaimK3StagesUi;
    if (!step) return "";
    var code = step.code;
    var moreOpenDesktop = Boolean(claimStageMoreOpen[code]);
    var panel = renderStagePanel(data, c, step);
    if (step.state !== "done" && step.state !== "current") {
      var desc = stUi && stUi.STAGE_DESCRIPTIONS ? stUi.STAGE_DESCRIPTIONS[code] || "" : "";
      return (
        '<div class="ork-k4-stage-future">' +
        '<h3 class="ork-sc-heading">Что будет</h3><p class="ork-vstage__desc">' +
        esc(desc) +
        "</p>" +
        '<button type="button" class="ork-k4-stage-more-btn" data-stage-more="' +
        esc(code) +
        '" aria-expanded="' +
        (moreOpenDesktop ? "true" : "false") +
        '" aria-controls="ork-stage-more">' +
        "Подробнее об этапе" +
        claimIco("chevron-down", 16) +
        "</button></div>"
      );
    }
    var chatPart = "";
    if (scUi) {
      if (claimChatLoadFailed && claimChatLoadedFor !== c.id) {
        chatPart =
          '<p class="ork-muted">Не удалось загрузить переписку.</p>' +
          '<button type="button" class="workspace-button workspace-button--secondary" data-stage-chat-retry>Повторить</button>';
      } else if (claimChatLoadedFor !== c.id && !(data.chat_messages && data.chat_messages.length)) {
        chatPart = '<p class="ork-muted">Загружаем переписку…</p>';
      } else {
        chatPart =
          scUi.renderStageChatList(bucket, {
            esc: escDisp,
            formatStamp: function (iso) {
              return fmtTimeShort(iso) || "";
            },
            limit: 0,
            showAll: true,
            scrollWrap: true,
            expandedIds: claimStageChatMsgExpanded,
            stepState: step.state,
          });
        if (scUi.canWriteOnStep(step, data.chat)) {
          var draftVal = (claimUiDraftState.stageChatDrafts && claimUiDraftState.stageChatDrafts[code]) || "";
          chatPart +=
            '<div class="ork-sc-compose">' +
            '<textarea class="ork-textarea ork-sc-input" id="ork-stage-chat-input" data-testid="ork-stage-chat-input" rows="1" placeholder="Написать агенту">' +
            esc(draftVal) +
            "</textarea>" +
            '<button type="button" class="ork-sc-send" data-testid="ork-stage-chat-send" aria-label="Отправить">' +
            claimIco("arrow-up", 20) +
            "</button></div>" +
            '<p class="ork-sc-compose-hint">Сообщение увидят все участники рекламации. Отвечает ' +
            esc((data.chat_responder && data.chat_responder.title) || "агент") +
            ".</p>";
        } else if (step.state === "current" && data.chat && data.chat.cannot_write_reason) {
          chatPart +=
            '<p class="ork-muted">' + esc(formatClaimChatCannotWrite(data.chat.cannot_write_reason)) + "</p>";
        }
      }
    }
    return (
      chatPart +
      '<button type="button" class="ork-k4-stage-more-btn" data-stage-more="' +
      esc(code) +
      '" aria-expanded="' +
      (moreOpenDesktop ? "true" : "false") +
      '" aria-controls="ork-stage-more">Подробнее об этапе' +
      claimIco("chevron-down", 16) +
      "</button>"
    );
  }

  function renderK4DesktopBlock(data, c, mine) {
    var k4 = window.OrkClaimK4DesktopUi;
    var ui = window.OrkClaimNowUi;
    var k3 = window.OrkClaimK3StagesUi;
    var scUi = window.OrkClaimStageChatUi;
    if (!k4 || !ui) return renderNowBlock(data, c, mine) + renderK3StagesBlock(data, c, mine) + renderK3DetailsBlock(data, c, mine);
    var scale = data.stage_scale;
    if (!scale || !scale.length) return renderNowBlock(data, c, mine) + renderK3DetailsBlock(data, c, mine);
    var presInput = buildNowPresentationInput(data, c, mine);
    var pres = ui.resolveNowPresentation(presInput);
    var summary = ui.buildNowSummary(presInput, pres, {
      answerSelf: claimAqAnswerSelf,
      detailLines: buildNowDetailLines(data, c, pres, false),
    });
    var parts = buildNowActionCardParts(data, c, mine, pres, summary);
    ensureK4StageSelection(scale, c);
    if (!claimStagePanelUserTouched && c.closed_at) claimStagePanelOpen = scale[scale.length - 1].code;
    var buckets = buildK3StageChatBuckets(data, scale);
    var selected =
      scale.find(function (s) { return s.code === claimStagePanelOpen; }) ||
      scale.find(function (s) { return s.state === "current"; }) ||
      scale[scale.length - 1];
    var selectedCode = selected ? selected.code : scale[0].code;
    if (claimStagePanelOpen !== selectedCode) claimStagePanelOpen = selectedCode;
    var stageTitle = k3 ? k3.stepTitleShort(selected, ui) : selected.title || selected.code;
    var stageCap = "";
    var stageHeadCap = "";
    var stageHeadCapTone = "";
    if (selected.state === "current" && !c.closed_at) {
      stageHeadCap = "сейчас";
      if (summary.tone === "mine") stageHeadCapTone = "mine";
      else if (summary.tone === "wait") stageHeadCapTone = "wait";
    } else if (scUi) {
      stageCap = scUi.stepCaption(selected, data.stage_history || [], { long: true });
    }
    var stageBody = renderK4StageCardInner(data, c, mine, selected, buckets[selectedCode] || [], pres);
    var actionHtml = "";
    var inlineActionHtml = "";
    var inlineQuoteHtml = "";
    if (parts.mode === "card") {
      actionHtml = k4.renderActionCard(summary.actionTitle, parts.innerHtml, esc);
    } else if (parts.mode === "inline") {
      inlineActionHtml = parts.actionsHtml
        ? '<div class="ork-sum__inline-action">' + parts.actionsHtml + "</div>"
        : "";
    } else if (parts.mode === "none" && parts.hasQuote && parts.bodyMain) {
      inlineQuoteHtml = '<div class="ork-sum__quote ork-sum__quote--clamp">' + parts.bodyMain + "</div>";
    }
    var summaryHtml = k4.renderSummaryBar(summary, escDisp, {
      inlineActionHtml: inlineActionHtml,
      inlineQuoteHtml: inlineQuoteHtml,
      inlineTailHtml: parts.summaryTailHtml || "",
    });
    var stagesHtml = k4.renderHorizontalStages(
      {
        scale: scale,
        openStepCode: selectedCode,
        history: data.stage_history,
        claimClosed: Boolean(c.closed_at),
        approvals: data.approvals || [],
        summary: summary,
      },
      esc,
    );
    var fullChatLink = scUi
      ? scUi.renderStageChatFullLink(c.id, escDisp)
      : '<a class="ork-sc-full" href="/ork/chats?claim=' + esc(c.id) + '">Весь чат</a>';
    var stageCard = k4.renderStageCard(stageTitle, stageCap, stageBody, esc, {
      fullChatHtml: fullChatLink,
      headCap: stageHeadCap,
      headCapTone: stageHeadCapTone,
    });
    var cardsHtml = k4.renderCardsRow(actionHtml, stageCard, { singleColumn: parts.mode !== "card" });
    var stageMoreHtml = "";
    if (claimStageMoreOpen[selectedCode]) {
      var panelHtml = renderStagePanel(data, c, selected);
      stageMoreHtml = k4.renderStageMoreStrip(selectedCode, stageTitle, panelHtml, esc);
    }
    var detailsHtml = renderK3DetailsBlock(data, c, mine);
    return k4.renderDesktopStack({ summaryHtml: summaryHtml, stagesHtml: stagesHtml, cardsHtml: cardsHtml, stageMoreHtml: stageMoreHtml, detailsHtml: detailsHtml }, esc);
  }

  function k4StageChatWrap(root) {
    if (!root) return null;
    return root.querySelector(".ork-k4-stage-card .ork-sc-list-wrap");
  }

  function scrollK4StageChatToEnd(root, opts) {
    opts = opts || {};
    if (!root || !isClaimK4DesktopLayout()) return;
    if (!opts.force && !claimStageChatScrollPinned) return;
    var wrap = k4StageChatWrap(root);
    if (!wrap) return;
    wrap.scrollTop = wrap.scrollHeight;
  }

  function syncStageChatScrollFade(wrap) {
    if (!wrap) return;
    var canUp = wrap.scrollTop > 8 && wrap.scrollHeight - wrap.clientHeight > 16;
    wrap.classList.toggle("ork-sc-list-wrap--fade-top", canUp);
  }

  function autoGrowStageChatInput(el) {
    if (!el) return;
    var empty = !String(el.value || "").trim();
    el.style.height = "auto";
    var maxPx = 112;
    var next = Math.min(el.scrollHeight, maxPx);
    var h = Math.max(44, next);
    if (empty && h > 48) h = 44;
    el.style.height = h + "px";
    el.style.overflowY = el.scrollHeight > maxPx ? "auto" : "hidden";
  }

  function bindK4StageChatScroll(root) {
    var wrap = k4StageChatWrap(root);
    if (!wrap || wrap.getAttribute("data-k4-scroll-bound") === "1") return;
    wrap.setAttribute("data-k4-scroll-bound", "1");
    wrap.addEventListener(
      "scroll",
      function () {
        var maxScroll = wrap.scrollHeight - wrap.clientHeight;
        var atBottom = maxScroll <= 4 || wrap.scrollTop >= maxScroll - 4;
        claimStageChatScrollPinned = atBottom;
        syncStageChatScrollFade(wrap);
      },
      { passive: true },
    );
    syncStageChatScrollFade(wrap);
  }

  function fitK4SummaryWhoNames(root) {
    if (!root || !isClaimK4DesktopLayout()) return;
    var k4 = window.OrkClaimK4DesktopUi;
    if (k4 && typeof k4.fitSummaryWhoNames === "function") k4.fitSummaryWhoNames(root);
  }

  function syncVstageVerticalSpine(root) {
    if (!root || !document.body.classList.contains("ork-claim-page--mobile")) return;
    var list = root.querySelector(".ork-vstage__list");
    if (!list) return;
    var dots = list.querySelectorAll(".ork-vstage__dot");
    if (!dots.length) {
      list.style.removeProperty("--ork-vstage-spine-top");
      list.style.removeProperty("--ork-vstage-spine-height");
      return;
    }
    var lRect = list.getBoundingClientRect();
    var first = dots[0];
    var last = dots[dots.length - 1];
    var fRect = first.getBoundingClientRect();
    var lastRect = last.getBoundingClientRect();
    var top = fRect.top + fRect.height / 2 - lRect.top;
    var bottom = lastRect.top + lastRect.height / 2 - lRect.top;
    list.style.setProperty("--ork-vstage-spine-top", top + "px");
    list.style.setProperty("--ork-vstage-spine-height", Math.max(0, bottom - top) + "px");
  }

  function renderNeedYouBlockLegacy(data, c, mine) {
    var ex = data.open_expert_request;
    if (ex && ex.expert_user_id === window.__orkViewerUserId) {
      return (
        '<section class="ork-claim-card ork-claim-card--accent ork-need-you ork-need-you--decision">' +
        needYouTitle() +
        '<div class="ork-need-you__decision ork-need-you__decision--expert">' +
        '<div class="ork-need-you__decision-main">' +
        '<p class="ork-row__q">Запрос ОРК: ' + escLink(ex.question_text || "") + "</p>" +
        '<p class="ork-muted ork-row__meta">Запрошено ' +
        esc(fmtTimeShort(ex.requested_at) || "—") +
        ", срок " +
        esc(expertRequestDueMeta(ex.requested_at)) +
        "</p></div>" +
        '<div class="ork-need-you__decision-aside ork-need-you__decision-aside--btn">' +
        '<button type="button" class="workspace-button workspace-button--primary" data-claim-action="expert-reply">Ответить комментарием</button>' +
        "</div></div></section>"
      );
    }
    if (hasPendingDraftForNeedYou(data)) {
      var draftBlockEarly = renderDraftDecisionBlock(data, c);
      if (draftBlockEarly) {
        return (
          '<section class="ork-claim-card ork-claim-card--accent ork-need-you ork-need-you--decision">' +
          needYouTitle() +
          draftBlockEarly +
          "</section>"
        );
      }
    }
    if (mine.length) {
      return mine
        .map(function (a) {
          var drafts = c.drafts || [];
          var mgr = drafts.find(function (d) { return d.kind === "manager_task"; });
          var clientDraft = a.draft_text || (drafts.find(function (d) { return d.kind === "client_reply"; }) || {}).text;
          var controls = decisionControls(Object.assign({}, a, { draft_text: clientDraft, draft_kind: "client_reply" }), true);
          return (
            '<section class="ork-claim-card ork-claim-card--accent ork-need-you ork-need-you--decision">' +
            needYouTitle() +
            '<div class="ork-need-you__decision"><div class="ork-need-you__decision-main">' +
            '<p class="ork-row__q">' + esc(a.question) + "</p>" +
            '<p class="ork-muted ork-row__meta">' + esc(approvalMetaLine(a)) + "</p>" +
            (mgr
              ? '<div class="ork-draft-readonly"><div class="ork-draft-readonly__kind">Задача менеджеру</div><div class="ork-pre">' +
                esc(mgr.text) +
                "</div></div>"
              : "") +
            '</div><div class="ork-need-you__decision-aside">' +
            controls +
            "</div></div></section>"
          );
        })
        .join("");
    }
    if (ex) {
      var exName = ex.expert_name || "эксперт";
      return (
        '<section class="ork-claim-card ork-need-you">' +
        needYouTitle() +
        '<p class="ork-need-you__body--idle">От вас ничего не требуется</p>' +
        '<p class="ork-need-you__wait">Ждём: ' +
        esc(exName) +
        " · ответ эксперта</p></section>"
      );
    }
    var wait = data.waiting_on || {};
    var titles = agentTitleMap(data, c);
    var who = resolveAgentDisplayName(wait.label, titles);
    var dueRaw = wait.due_at || c.sla_due_at;
    var hasDue = dueRaw && !isNaN(new Date(dueRaw).getTime());
    var waitLine = who
      ? '<p class="ork-need-you__wait">Ждём: ' + esc(who) + (hasDue ? " · срок " + claimDueHtml(dueRaw, c.sla) : "") + "</p>"
      : "";
    return '<section class="ork-claim-card ork-need-you">' + needYouTitle() +
      '<p class="ork-need-you__body--idle">От вас ничего не требуется</p>' + waitLine + "</section>";
  }

  function renderAgentWorkBlock(data) {
    if (!window.OrkClaimAgentWorkUi || !data || !data.agent_work) return "";
    return window.OrkClaimAgentWorkUi.renderAgentWorkSection(
      data.agent_work,
      esc,
      fmtTimeShort,
      claimAgentWorkTextExpanded,
    );
  }

  function renderDraftsSection(data) {
    var list = data.enriched_drafts || [];
    if (!list.length) return '<p class="ork-muted">Черновиков нет.</p>';
    var lc = data.lifecycle_mode || "active";
    var viewOnly = data.isExpertViewer || lc === "archived" || lc === "deleted";
    var readonlyNote = viewOnly ? '<p class="ork-muted">только просмотр</p>' : "";
    return readonlyNote + list.map(function (d) {
      var chip = DRAFT_STATUS_CHIPS[d.status] || DRAFT_STATUS_CHIPS.draft;
      var text = d.final_text && (d.status === "agreed" || d.status === "edited") ? d.final_text : d.text;
      var editing = claimDraftEdit && claimDraftEdit.kind === d.kind && claimDraftEdit.place === "card";
      var bodyText = editing
        ? '<textarea class="ork-textarea" id="ork-draft-card-edit-' + esc(d.kind) + '" rows="4">' + esc(d.text || "") + "</textarea>"
        : '<div class="ork-pre">' + escLink(text || "") + "</div>";
      var btns = "";
      if (data.canEditClaimActions && lc === "active" && !data.isExpertViewer && d.status === "draft" && !d.linked_approval_id) {
        if (editing) {
          btns =
            '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
            esc(d.kind) +
            '" data-draft-mode="edited">' +
            orkActBtnInner("pencil", "Согласовать с правкой") +
            "</button>" +
            '<button type="button" class="workspace-button workspace-button--secondary" data-draft-cancel-edit>Отмена</button></div>';
        } else {
          btns =
            '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" data-draft-decide="' +
            esc(d.kind) +
            '" data-draft-mode="agreed">' +
            orkActBtnInner("check", "Согласовать как есть") +
            "</button>" +
            '<button type="button" class="workspace-button workspace-button--secondary" data-draft-edit="' +
            esc(d.kind) +
            '" data-draft-edit-place="card">' +
            orkActBtnInner("pencil", "Править") +
            "</button></div>";
        }
      }
      return '<div class="ork-draft-readonly"><div class="ork-draft-readonly__head"><div class="ork-draft-readonly__kind">' +
        esc(DRAFT_LABELS[d.kind] || d.kind || "Черновик") + '</div><span class="ork-chip ' + chip.cls + '">' +
        esc(chip.text) + "</span></div>" + bodyText + btns + "</div>";
    }).join("");
  }

  function approvalStatusClass(decision, pending) {
    if (pending) return "ork-approval-status--wait";
    if (decision === "ok") return "ork-approval-status--ok";
    if (decision === "edit") return "ork-approval-status--edit";
    if (decision === "no") return "ork-approval-status--no";
    return "ork-approval-status--wait";
  }

  function approvalStatusText(a, appr) {
    if (appr.closed_without_decision) {
      var note = appr.closed_note || "";
      if (note.indexOf("Ответил") === 0) return "не потребовался";
      if (note === "Переназначено" || note === "Маршрут изменён") return "снят";
      return "снят";
    }
    if (!appr.decision && a.status === "pending") return "Ждёт ответа";
    return DECISION_LABELS[appr.decision] || appr.decision || "Ждёт ответа";
  }

  function channelLabel(ch) {
    if (!ch) return "";
    if (ch === "lk") return "запрос в ЛК";
    if (ch === "max") return "MAX";
    return CHANNEL_LABELS[ch] || ch;
  }

  function routeApproverOptions(route) {
    return (route && route.approver_options) || { positions: [], users: [] };
  }

  function renderApprovalRoutePanel(route, data) {
    if (!route || !route.steps) return '<p class="ork-muted">Загрузка пути…</p>';
    var canEdit = route.can_edit && !route.read_only;
    var hint = canEdit
      ? "Кто подтверждает действия агента по этой рекламации. Поменяйте сотрудника в любом шаге: изменение действует только здесь."
      : "Кто подтверждает действия агента по этой рекламации. Меняют администратор, директор и руководитель ОРК.";
    var overriddenActions = route.claim_override_actions ? new Set(route.claim_override_actions) : null;
    function stepIsOverridden(st) {
      if (overriddenActions) return overriddenActions.has(st.action_code);
      return (st.slots || []).some(function (sl) { return sl.claim_override; });
    }
    function renderRouteStepRow(st) {
      var dotCls = st.state === "done" ? " ork-route-dot--done" : st.state === "current" ? " ork-route-dot--current" : "";
      var branch = st.branch_hint === "mechanical" ? ' <span class="ork-muted">· механика</span>'
        : st.branch_hint === "factory" ? ' <span class="ork-muted">· фабрика</span>' : "";
      var activePick =
        claimRoutePicker && claimRoutePicker.action === st.action_code ? claimRoutePicker.slot : null;
      var stepOverride = stepIsOverridden(st);
      var mark = stepOverride ? '<span class="ork-chip ork-chip--only-here">Только здесь</span>' : "";
      var stateMark = st.state_label ? ' <span class="ork-muted ork-route-step__state">' + esc(st.state_label) + "</span>" : "";
      var stepReset = st.can_edit && stepOverride
        ? '<button type="button" class="ork-route-reset-step" data-route-reset-step="' + esc(st.action_code) +
          '" title="Вернуть по правилам" aria-label="Сбросить шаг"></button>'
        : "";
      var tail = mark || stepReset ? '<div class="ork-route-step__tail">' + mark + stepReset + "</div>" : "";
      var slotsHtml = "";
      var pickerHtml = activePick
        ? '<div class="ork-route-inline-picker" data-route-picker-for="' + esc(st.action_code) + '"></div>'
        : "";
      if (st.state === "done") {
        slotsHtml = '<span class="ork-route-done-text">' + esc(st.decided_summary || "—") + "</span>";
      } else if (!canEdit || !st.can_edit) {
        var roNames = (st.slots || []).map(function (sl) { return routeSlotDisplayName(sl); }).filter(Boolean);
        slotsHtml = '<span class="ork-muted">' + esc(roNames.join(" · ")) + "</span>";
      } else {
        (st.slots || []).forEach(function (sl) {
          if (sl.answered_decision) {
            var ans = routeAnsweredDecisionLabel(sl.answered_decision);
            slotsHtml += '<span class="ork-chip ork-chip--ok ork-route-slot-answered" title="' +
              esc(sl.display_name + " · " + ans) + '"><span class="ork-route-slot-answered__name">' +
              esc(sl.display_name) + '</span><span class="ork-muted"> · ' + esc(ans) + "</span></span>";
            return;
          }
          var brokenCls = sl.broken ? " ork-route-slot--broken" : "";
          var label = routeSlotDisplayName(sl);
          var src =
            sl.source_label && sl.source !== "pending" && !sl.answered_decision
              ? '<span class="ork-route-slot-source">' + esc(sl.source_label) + "</span>"
              : "";
          slotsHtml += '<span class="ork-route-slot-cell">' +
            routePickerButton(label, ' data-route-action="' + esc(st.action_code) + '" data-route-slot="' + sl.slot + '"', brokenCls) +
            src + "</span>";
        });
        if (st.can_edit && !(st.slots || []).some(function (sl) { return sl.slot === 2; })) {
          slotsHtml += '<button type="button" class="ork-route-add-second" data-route-add-second="' +
            esc(st.action_code) + '">+ Второй</button>';
        }
      }
      var rowFb = claimRouteRowFeedback && claimRouteRowFeedback.action === st.action_code ? claimRouteRowFeedback : null;
      var errHidden = !rowFb || rowFb.kind !== "err";
      var okHidden = !rowFb || rowFb.kind !== "ok";
      var errText = rowFb && rowFb.kind === "err" ? rowFb.text : "";
      var okText = rowFb && rowFb.kind === "ok" ? rowFb.text : "";
      return '<div class="ork-route-step" data-route-step="' + esc(st.action_code) + '" data-route-stage="' + esc(st.stage_code || "") + '">' +
        '<span class="ork-route-dot' + dotCls + '" aria-hidden="true"></span>' +
        '<div class="ork-route-step__row">' +
        '<div class="ork-route-step__title"><span class="ork-route-step__code"><strong>' + esc(st.stage_code) + "</strong> " +
        esc(st.stage_short) + branch + stateMark + "</span></div>" +
        '<div class="ork-route-step__slots">' + slotsHtml + "</div>" +
        tail + "</div>" +
        pickerHtml +
        '<p class="ork-route-step__error' + (errHidden ? " clients-hidden" : "") + '" data-route-error-for="' + esc(st.action_code) + '">' +
        esc(errText) + "</p>" +
        '<p class="ork-route-step__note ork-route-step__note--ok' + (okHidden ? " clients-hidden" : "") + '" data-route-note-for="' +
        esc(st.action_code) + '">' + esc(okText) + "</p></div>";
    }
    var steps = (route.steps || []).map(renderRouteStepRow).join("");
    if (canEdit && claimRoutePicker) {
      var pickerOnPath = (route.steps || []).some(function (st) { return st.action_code === claimRoutePicker.action; });
      if (!pickerOnPath) {
        var addMeta = (route.addable_actions || []).find(function (a) { return a.code === claimRoutePicker.action; });
        steps += renderRouteStepRow({
          action_code: claimRoutePicker.action,
          stage_code: addMeta && addMeta.stage_code ? addMeta.stage_code : "",
          stage_short: addMeta ? addMeta.title : claimRoutePicker.action,
          branch_hint: null,
          state: "ahead",
          state_label: "",
          slots: [],
          decided_summary: null,
          can_edit: true,
          has_slot2: false,
        });
      }
    }
    var addable = canEdit && (route.addable_actions || []).length
      ? '<div class="ork-route-add"><label class="ork-muted">+ Согласование на другом этапе<select class="field__input" id="ork-route-addable">' +
        '<option value="">—</option>' +
        (route.addable_actions || []).map(function (a) {
          return '<option value="' + esc(a.code) + '">' + esc((a.stage_code ? a.stage_code + " · " : "") + a.title) + "</option>";
        }).join("") +
        "</select></label></div>"
      : "";
    var footer = canEdit
      ? '<div class="ork-route-footer"><button type="button" class="pc-link" data-route-reset-all' +
        (route.override_count ? "" : ' hidden') + '>Вернуть всё по правилам</button>' +
        '<a class="pc-link" href="/ork/settings">Общие правила</a></div>'
      : "";
    return '<p class="ork-muted ork-route-hint">' + esc(hint) + "</p>" + steps + addable + footer;
  }

  function renderApprovalsSection(data) {
    var showPath = data.can_view_approval_route;
    var pendingN = (data.approvals || []).filter(function (a) { return a.status === "pending"; }).length;
    var pathN = typeof data.approval_route_override_count === "number"
      ? data.approval_route_override_count
      : (claimApprovalRouteCache ? claimApprovalRouteCache.override_count || 0 : 0);
    var tabs = showPath
      ? '<div class="ork-claim-segment ork-approvals-tabs" role="tablist">' +
        '<button type="button" class="ork-claim-segment__btn' + (claimApprovalsTab === "requests" ? " ork-claim-segment__btn--active" : "") +
        '" data-approvals-tab="requests">Запросы' + (pendingN ? ' <span class="ork-count">' + pendingN + "</span>" : "") + "</button>" +
        '<button type="button" class="ork-claim-segment__btn' + (claimApprovalsTab === "path" ? " ork-claim-segment__btn--active" : "") +
        '" data-approvals-tab="path">Путь' + (pathN ? ' <span class="ork-count">' + pathN + "</span>" : "") + "</button></div>"
      : "";
    var body = claimApprovalsTab === "path" && showPath
      ? renderApprovalRoutePanel(claimApprovalRouteCache, data)
      : renderApprovalsList(data.approvals);
    return '<div class="ork-approvals-head"><h2 class="ork-h2">Согласования</h2>' + tabs + "</div>" + body;
  }

  function renderApprovalsList(approvals) {
    if (!approvals || !approvals.length) return '<p class="ork-muted">Согласований нет.</p>';
    return approvals.map(function (a) {
      var stageCode = a.stage || "";
      var people = (a.approvers || []).map(function (ap) {
        var pending = !ap.decision && a.status === "pending";
        var when = ap.decidedAt
          ? "ответ " + fmtDate(ap.decidedAt)
          : a.due_at ? "срок " + fmtDate(a.due_at) : "";
        var ch = channelLabel(ap.channel || (a.status === "pending" ? "lk" : ""));
        return '<div class="ork-approval-person"><div class="ork-approval-person__who"><div class="ork-approval-person__name">' + esc(ap.name || "—") +
          '</div><div class="ork-approval-person__role">' + esc(ROLE_LABELS[ap.role] || ap.role || "") + "</div></div>" +
          '<div class="ork-approval-person__meta">' +
          '<span class="ork-approval-status ' + approvalStatusClass(ap.decision, pending) + '">' +
          esc(approvalStatusText(a, ap)) + "</span>" +
          (ch ? '<span class="ork-approval-channel">' + esc(ch) + "</span>" : "") +
          '<span class="ork-approval-when">' + esc(when) + "</span></div></div>";
      }).join("");
      var stageHead = a.stage_name || a.stage_title || stageCode;
      return '<div class="ork-approval-block" data-approval-id="' + esc(a.id) + '"><p class="ork-approval-block__q"><span class="ork-approval-block__q-code" title="' +
        esc(stageCode) + '">' + esc(stageHead) + "</span>" + esc(a.question) + "</p>" + people + "</div>";
    }).join("");
  }

  var ORK_STAGE_SHORT = { P1: "Приём", P2: "Классификация", P3: "Проверка", P4: "Решение", P5: "Исполнение", P6: "Контроль", P7: "Закрытие" };

  function countClaimComments(events) {
    return (events || []).filter(function (e) { return e.kind === "comment" && eventBody(e); }).length;
  }

  function buildTimelineItems(events, agentBlocks, fallbackAgentTitle, commentsOnly, catalogTitles, approvals) {
    var titles = catalogTitles || blockTitleMap(agentBlocks);
    var items = [];
    var kinds = commentsOnly
      ? { comment: true }
      : {
          agent_log: true, comment: true, approval_decision: true, approval_created: true,
          claim_assigned: true, claim_stage_human: true, approval_requested_human: true,
          expert_requested: true, expert_answered: true, draft_decided: true,
          claim_manual_created: true, claim_manual_taken: true, claim_manual_released: true, claim_compensation: true,
          approval_route_changed: true,
        };
    var tlUi = window.OrkClaimTimelineUi;
    (events || []).forEach(function (e) {
      var included = tlUi && typeof tlUi.claimTimelineIncludesEvent === "function"
        ? tlUi.claimTimelineIncludesEvent(e, commentsOnly, kinds)
        : Boolean(kinds[e.kind]);
      if (!included) return;
      var body = eventBody(e);
      if (!commentsOnly) {
        if (e.kind === "approval_decision" && !body) return;
        if (e.kind !== "approval_created" && !body) return;
      } else if (!body) return;
      items.push({
        at: e.created_at,
        title: eventHeadline(e, titles, fallbackAgentTitle, approvals),
        text: body,
        eventKind: e.kind,
        eventId: e.id,
        approvalId: e.approval_id,
        agentCode: e.agent_code,
        payload: e.payload,
        rawEvent: e,
        commentCategory: e.kind === "comment" && e.payload && e.payload.category ? e.payload.category : null,
      });
    });
    if (!commentsOnly) {
      (agentBlocks || []).forEach(function (b) {
        if (!b || !b.text) return;
        var blockTitle = (b.title || "").trim();
        if (looksLikeAgentCode(blockTitle)) blockTitle = "";
        items.push({
          at: b.updated_at || b.created_at,
          title: blockTitle || (b.agent && titles[b.agent]) || resolveAgentDisplayName(fallbackAgentTitle, titles) || "Координатор",
          text: String(b.text || "").trim(),
          eventKind: "agent_block",
          agentCode: b.agent,
        });
      });
    }
    items.sort(function (a, b) { return new Date(b.at || 0).getTime() - new Date(a.at || 0).getTime(); });
    return items;
  }

  function timelineTextLong(text) {
    var s = String(text || "");
    return s.length > 110 || s.indexOf("\n") >= 0;
  }

  function renderTimelineItemContent(it, data, itemKey, navKey, extraHtml) {
    var ui = window.OrkClaimTimelineUi;
    var nav = ui ? ui.resolveTimelineNav(it, data.can_view_approval_route) : null;
    var dotCls = it.eventKind === "approval_created" ? " ork-timeline-item__dot--approval" : "";
    var catBadge = it.commentCategory
      ? '<span class="ork-comment-cat">' + esc(commentCategoryLabel(it.commentCategory)) + "</span>"
      : "";
    var longText = timelineTextLong(it.text);
    var expanded = claimTimelineTextExpanded[itemKey];
    var textCls = "ork-event-text" + (longText && !expanded ? " ork-event-text--clamp" : "");
    var textToggle = longText
      ? '<button type="button" class="pc-link ork-timeline-text-toggle" data-timeline-text-key="' + esc(itemKey) + '">' +
        (expanded ? "Свернуть" : "Показать полностью") + "</button>"
      : "";
    var titleInner = '<strong class="ork-event-title">' + esc(it.title) + catBadge + "</strong>";
    var navId = navKey || itemKey;
    if (nav) claimTimelineNavMap[navId] = nav;
    var titleHtml = nav
      ? '<button type="button" class="ork-timeline-item__head-btn" data-timeline-nav="' + esc(navId) + '" aria-label="' +
        esc(ui.navAriaLabel(nav, it.title)) + '">' + titleInner +
        '<span class="ork-timeline-item__chev" aria-hidden="true"></span></button>'
      : titleInner;
    var liCls = "ork-timeline-item" + (nav ? " ork-timeline-item--nav" : "");
    return '<li class="' + liCls + '" data-timeline-key="' + esc(itemKey) + '"><span class="ork-timeline-item__time">' +
      esc(fmtTimeShort(it.at) || "—") +
      '</span><span class="ork-timeline-item__rail"><span class="ork-timeline-item__dot' + dotCls + '"></span></span>' +
      '<div class="ork-timeline-item__body">' + titleHtml +
      '<div class="ork-event-text-wrap"><div class="' + textCls + '">' +
      escLink(it.text, { b24Url: data.claim && data.claim.b24_url }) +
      "</div>" + textToggle + "</div>" +
      (extraHtml || "") + "</div></li>";
  }

  function claimStickyScrollOffset() {
    var topbar = document.getElementById("workspace-topbar");
    return (topbar ? topbar.getBoundingClientRect().height : 0) + 8;
  }

  function flashClaimTarget(root, el) {
    if (!el) return;
    el.classList.remove("ork-timeline-flash");
    void el.offsetWidth;
    el.classList.add("ork-timeline-flash");
    window.setTimeout(function () { el.classList.remove("ork-timeline-flash"); }, 1800);
  }

  function runTimelineNav(root, nav) {
    if (!nav || !root) return;
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    function scrollElToStickyTop(el) {
      if (!el) return;
      var y = el.getBoundingClientRect().top + window.scrollY - claimStickyScrollOffset();
      window.scrollTo({ top: Math.max(0, y), behavior: reduce ? "auto" : "smooth" });
    }
    function runNav() {
      var sectionEl = nav.scrollTo ? root.querySelector(nav.scrollTo) : null;
      if (nav.agentCode) {
        var agentRow = root.querySelector(
          '#ork-claim-agents .ork-agent-work-row[data-agent-code="' + nav.agentCode + '"]',
        );
        if (!agentRow && nav.highlight) agentRow = root.querySelector(nav.highlight);
        if (agentRow) {
          scrollElToStickyTop(agentRow);
          flashClaimTarget(root, agentRow);
          return;
        }
      }
      scrollElToStickyTop(sectionEl);
      if (nav.highlightKeys && nav.highlightKeys.length) {
        nav.highlightKeys.forEach(function (k) {
          flashClaimTarget(root, root.querySelector('[data-timeline-key="' + k + '"]'));
        });
        return;
      }
      var flashEl = nav.highlight ? root.querySelector(nav.highlight) : null;
      if (!flashEl && nav.flashRoot) flashEl = root.querySelector(nav.flashRoot);
      if (!flashEl) flashEl = sectionEl;
      flashClaimTarget(root, flashEl);
    }
    window.setTimeout(runNav, 0);
  }

  function applyTimelineNav(data, nav) {
    if (!nav) return;
    if (nav.timelineExpand) claimTimelineExpanded = true;
    if (nav.timelineMode) claimTimelineMode = nav.timelineMode;
    if (nav.pane === "work" && claimPaneFromUrl() !== "work") {
      var url = new URL(window.location.href);
      url.searchParams.set("pane", "work");
      window.history.replaceState({}, "", url);
    }
    if (nav.approvalsTab) claimApprovalsTab = nav.approvalsTab;
    if (nav.section) claimSectionOpen[nav.section] = true;
    claimTimelinePendingNav = nav;
    if (nav.needRoutePanel && data.can_view_approval_route && !claimApprovalRouteCache) {
      request("/api/ork/claims/" + encodeURIComponent(data.claim.id) + "/approval-route").then(function (r) {
        claimApprovalRouteCache = r;
        renderClaim(data);
      }).catch(function () { renderClaim(data); });
      return;
    }
    renderClaim(data);
  }

  function renderTimelineSection(data, c) {
    claimTimelineNavMap = {};
    var commentN = countClaimComments(data.events);
    var catalogTitles = agentTitleMap(data, c);
    var items = buildTimelineItems(
      data.events, c.agent_blocks, c.agent_title, claimTimelineMode === "comments", catalogTitles, data.approvals,
    );
    var rows = window.OrkClaimTimelineUi
      ? window.OrkClaimTimelineUi.packTimelineRows(items)
      : items.map(function (it) { return { type: "single", item: it, key: it.at }; });
    var total = rows.length;
    var visible = claimTimelineExpanded ? rows : rows.slice(0, 7);
    var list = !visible.length
      ? '<li class="ork-muted">Пока записей нет.</li>'
      : visible.map(function (row) {
          if (row.type === "single") return renderTimelineItemContent(row.item, data, row.key, row.key);
          var ui = window.OrkClaimTimelineUi;
          var groupOpen = claimTimelineRouteGroupExpanded[row.key];
          var restHtml = "";
          if (groupOpen && row.rest && row.rest.length) {
            restHtml = '<ul class="ork-timeline-route-rest">' + row.rest.map(function (sub) {
              return '<li class="ork-timeline-route-rest__item"><span class="ork-timeline-route-rest__time">' +
                esc(fmtTimeShort(sub.at) || "—") + '</span><span class="ork-timeline-route-rest__text">' +
                escLink(sub.text, { b24Url: data.claim && data.claim.b24_url }) +
                "</span></li>";
            }).join("") + "</ul>";
          }
          var moreLabel = groupOpen ? "Свернуть" : "ещё " + (ui ? ui.pluralRouteChanges(row.count) : row.count);
          var toggleBtn = '<button type="button" class="pc-link ork-timeline-route-more" data-timeline-route-group="' +
            esc(row.key) + '">' + esc(moreLabel) + "</button>";
          return renderTimelineItemContent(row.lead, data, row.key + ":lead", row.key, restHtml + toggleBtn);
        }).join("");
    var more = !claimTimelineExpanded && total > 7
      ? '<button type="button" class="pc-link ork-link-more" data-claim-timeline-more>Показать все ' + total + "</button>"
      : "";
    var toggle = '<div class="ork-claim-segment" role="tablist">' +
      '<button type="button" class="ork-claim-segment__btn' + (claimTimelineMode === "work" ? " ork-claim-segment__btn--active" : "") +
      '" data-claim-timeline-mode="work">Ход работы</button>' +
      '<button type="button" class="ork-claim-segment__btn' + (claimTimelineMode === "comments" ? " ork-claim-segment__btn--active" : "") +
      '" data-claim-timeline-mode="comments">Комментарии' + (commentN ? ' <span class="ork-claim-tabs__count">' + commentN + "</span>" : "") +
      "</button></div>";
    var commentPh = data.manual_lead && data.manual_lead.active ? "Добавить запись" : "Добавить заметку";
    var commentAgentHint =
      data.manual_lead && data.manual_lead.active
        ? ""
        : '<p class="ork-muted">Чтобы спросить агента, откройте «Чат с агентом».</p>';
    var composer = claimTimelineMode === "comments" && data.canComment !== false
      ? '<div class="ork-agent-msg"><textarea class="ork-textarea" id="ork-comment-text" rows="2" placeholder="' + esc(commentPh) + '"></textarea>' +
        '<button type="button" class="workspace-button workspace-button--primary ork-send-btn" id="ork-comment-send" aria-label="Отправить"></button></div>' +
        commentAgentHint +
        '<span class="ork-status" id="ork-comment-status"></span>'
      : "";
    return '<section class="ork-claim-card" id="ork-timeline-card"><div class="ork-timeline-card__head"><h2 class="ork-h2">Ход работы</h2>' +
      toggle + '</div><ul class="ork-timeline-rail">' + list + "</ul>" + more + composer + "</section>";
  }

  function kvRow(k, v) {
    return '<div class="ork-kv__row"><span class="ork-kv__k">' + esc(k) + '</span><span class="ork-kv__v">' + v + "</span></div>";
  }

  function slaBarHtml(label, stageHint, normLabel, normMs, dueRaw) {
    var now = Date.now();
    var due = dueRaw ? new Date(dueRaw).getTime() : NaN;
    if (!normMs || !Number.isFinite(due)) {
      return '<div class="ork-sla-bar-row"><div class="ork-sla-bar-row__head"><strong>' + esc(label) + "</strong><span>—</span></div></div>";
    }
    var start = due - normMs;
    var elapsed = Math.max(0, now - start);
    var pct = Math.min(100, Math.round((elapsed / normMs) * 100));
    var over = now > due;
    var warn = !over && due - now < normMs * 0.25;
    var fillCls = over ? " ork-sla-bar__fill--over" : warn ? " ork-sla-bar__fill--warn" : "";
    var spent = over ? "просрочено на " + formatDurationHuman(now - due) : formatDurationHuman(elapsed) + " из " + normLabel;
    return '<div class="ork-sla-bar-row"><div class="ork-sla-bar-row__head"><strong>' + esc(label) +
      '</strong><span>' + esc(spent) + "</span></div>" +
      '<div class="ork-sla-bar-row__stages">' + esc(stageHint) + "</div>" +
      '<div class="ork-sla-bar"><div class="ork-sla-bar__fill' + fillCls + '" style="width:' + pct + '%"></div></div></div>';
  }

  function formatDurationShort(ms) {
    var h = Math.floor(ms / 3600000);
    if (h < 48) return h + " ч";
    return Math.round(h / 24) + " дн";
  }

  function formatDurationHuman(ms) {
    var totalH = Math.max(0, Math.floor(ms / 3600000));
    var d = Math.floor(totalH / 24);
    var h = totalH % 24;
    if (d > 0 && h > 0) return d + " дн " + h + " ч";
    if (d > 0) return d + " дн";
    return Math.max(1, h) + " ч";
  }

  function renderAnalysisPane(data, c) {
    var flags = renderClaimFlags(data.claim_badges);
    var norms = data.sla_norms || {};
    var targets = c.sla_targets || {};
    var client = '<section class="ork-claim-card"><h2 class="ork-h2">Клиент</h2><div class="ork-kv">' +
      kvRow("Название", esc(c.client_name || "")) +
      (c.client_inn ? kvRow("ИНН", esc(c.client_inn)) : "") +
      kvRow("Менеджер", esc(c.manager_name || "—")) +
      (flags ? kvRow("Метки", flags) : "") + "</div></section>";
    var decisionAmt = c.decision_amount != null && c.decision_amount > 0 ? c.decision_amount : null;
    var decisionLabel = typeof (c.fields || {}).decision_label === "string" ? c.fields.decision_label : "";
    var sums = '<section class="ork-claim-card"><h2 class="ork-h2">Суммы</h2><div class="ork-kv">' +
      kvRow("Оценка", esc(fmtRub(c.amount_estimate))) +
      kvRow("Решение", esc(decisionAmt ? fmtRub(decisionAmt) : decisionLabel || "—")) + "</div></section>";
    var crH = norms.clientReplyHours || 0;
    var mD = norms.materialsDays || 0;
    var dD = norms.decisionDays || 0;
    var fD = norms.factoryDays || 0;
    var sla = '<section class="ork-claim-card"><h2 class="ork-h2">Сроки против норм</h2>' +
      slaBarHtml("Ответ клиенту", "P1–P3", crH + " ч", crH * 3600000, targets.client_reply_due) +
      slaBarHtml("Материалы", "M1–M5", mD + " дн", mD * 86400000, targets.materials_due) +
      slaBarHtml("Решение", "P4–P7", dD + " дн", dD * 86400000, targets.decision_due) +
      slaBarHtml("Фабрика", "F1–F5", fD + " дн", fD * 86400000, targets.factory_due) +
      "</section>";
    var similar = (data.similar_cases || []).map(function (s) {
      var rel = s.relation === "repeat"
        ? '<a class="pc-link" href="/ork/claims/' + esc(s.id) + '">Повтор</a>'
        : esc("тот же клиент");
      var amt = s.amount_estimate > 0 ? fmtRub(s.amount_estimate) : "—";
      var delMark = s.is_deleted ? ' <span class="ork-chip ork-chip--danger-filled ork-chip--xs">Удалена</span>' : "";
      return '<div class="ork-similar-item"><a class="ork-similar-chip" href="/ork/claims/' + esc(s.id) + '">№' + esc(s.claim_no) +
        '</a><div><div>' + rel + delMark + (s.stage_name ? " · " + esc(s.stage_name) : "") +
        '</div><div class="ork-muted">' + esc(s.client_name || "") + " · " + esc(amt) + "</div></div></div>";
    }).join("");
    var similarSec = similar ? '<section class="ork-claim-card"><h2 class="ork-h2">Похожие случаи</h2>' + similar + "</section>" : "";
    return '<div class="ork-claim-cols"><div class="ork-claim-pane">' + client + sums + '</div><div class="ork-claim-pane">' + sla + similarSec + "</div></div>";
  }

  function renderAppealKv(c) {
    var f = c.fields || {};
    var mediaCount = (f.media || []).length;
    var desc = [f.defect_reason, f.client_requirement].filter(Boolean).join(". ");
    var amountText = c.amount_estimate > 0 ? fmtRub(c.amount_estimate) : "";
    var rows = "";
    if (f.realization_no || f.realization_date) {
      rows += kvRow("Реализация", esc((f.realization_no || "") + (f.realization_date ? " от " + fmtDayShort(f.realization_date) : "")));
    }
    if (f.product) rows += kvRow("Товар", esc(f.product));
    if (f.qty) rows += kvRow("Количество", esc(String(f.qty)) + " шт.");
    if (f.defect_reason) rows += kvRow("Причина", escLink(f.defect_reason));
    if (f.client_requirement) rows += kvRow("Требование", escLink(f.client_requirement));
    if (!f.product && !f.defect_reason) {
      rows += kvRow("Описание", escLink(desc || amountText || "—"));
    }
    rows += kvRow(
      "Фото и видео",
      mediaCount ? esc(mediaCount + " файла") : b24InTaskLabelHtml(c),
    );
    rows += kvRow("Принята", esc(c.appeal_created_at ? fmtDayShort(c.appeal_created_at) : "—"));
    return '<section class="ork-claim-card"><h2 class="ork-h2">Обращение</h2><div class="ork-kv">' + rows + "</div></section>";
  }

  function renderMediaList(c, showCountInHead) {
    var media = (c.fields && c.fields.media) || [];
    var head = '<div class="ork-card-head-split"><h2 class="ork-h2">Вложения</h2>' +
      (showCountInHead && media.length ? '<span class="ork-muted">' + media.length + "</span>" : "") + "</div>";
    if (!media.length) return '<section class="ork-claim-card">' + head + '<p class="ork-muted">Вложений в карточке нет.</p></section>';
    return '<section class="ork-claim-card">' + head +
      '<ul class="ork-attach-list">' + media.map(function (m) {
        var name = m.name || m.url || "Файл";
        var link = m.url
          ? '<a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(name) + "</a>"
          : esc(name);
        return '<li class="ork-attach-row"><span class="ork-attach-icon" aria-hidden="true"></span>' + link + "</li>";
      }).join("") + "</ul></section>";
  }

  function renderSrvSection(data, c) {
    if (c.category !== "SRV" && !(c.srv && c.srv.contractor_name)) return "";
    var s = c.srv || {};
    if (!data.canEditSrv) {
      return '<section class="ork-claim-card"><h2 class="ork-h2">Подрядчик и акты</h2><dl class="ork-dl">' +
        "<div><dt>Подрядчик</dt><dd>" + esc(s.contractor_name || "—") + "</dd></div>" +
        "<div><dt>Акт</dt><dd>" + esc(s.act_reference || "—") + "</dd></div>" +
        "<div><dt>Статус акта</dt><dd>" + esc(SRV_ACT_LABELS[s.act_status] || s.act_status || "—") + "</dd></div>" +
        "<div><dt>Ответственность</dt><dd>" + esc(SRV_RESP_LABELS[s.contractor_responsibility] || s.contractor_responsibility || "—") + "</dd></div>" +
        (s.recommendation ? "<div><dt>Рекомендация</dt><dd>" + esc(s.recommendation) + "</dd></div>" : "") +
        "</dl></section>";
    }
    return '<section class="ork-claim-card" id="ork-srv-card"><h2 class="ork-h2">Подрядчик и акты</h2>' +
      '<div class="ork-srv-grid"><label>Наименование подрядчика<input type="text" data-srv-field="contractor_name" value="' +
      esc(s.contractor_name || "") + '"></label>' +
      '<label>Ссылка / номер акта<input type="text" data-srv-field="act_reference" value="' + esc(s.act_reference || "") + '"></label>' +
      '<label>Статус акта<select data-srv-field="act_status">' +
      Object.keys(SRV_ACT_LABELS).map(function (k) {
        return '<option value="' + k + '"' + (s.act_status === k ? " selected" : "") + ">" + esc(SRV_ACT_LABELS[k]) + "</option>";
      }).join("") + "</select></label>" +
      '<label>Ответственность подрядчика<select data-srv-field="contractor_responsibility">' +
      Object.keys(SRV_RESP_LABELS).map(function (k) {
        return '<option value="' + k + '"' + (s.contractor_responsibility === k ? " selected" : "") + ">" + esc(SRV_RESP_LABELS[k]) + "</option>";
      }).join("") + "</select></label>" +
      '<label>Рекомендация<input type="text" data-srv-field="recommendation" value="' + esc(s.recommendation || "") + '"></label>' +
      '</div><div class="ork-srv-actions"><button type="button" class="workspace-button workspace-button--primary" id="ork-srv-save">Сохранить</button>' +
      '<span class="ork-status" id="ork-srv-status"></span></div></section>';
  }

  function renderClaimTabs(pane, mediaCount) {
    var tabs = [
      { id: "work", label: "Работа" },
      { id: "analysis", label: "Анализ" },
      { id: "docs", label: "Документы", count: mediaCount },
    ];
    return '<div class="ork-claim-segment ork-claim-tabs" role="tablist">' + tabs.map(function (t) {
      var cls = t.id === pane ? " ork-claim-segment__btn--active" : "";
      var cnt = t.count ? '<span class="ork-claim-tabs__count">' + t.count + "</span>" : "";
      return '<button type="button" class="ork-claim-segment__btn' + cls + '" data-claim-pane="' + t.id + '" role="tab">' +
        esc(t.label) + cnt + "</button>";
    }).join("") + "</div>";
  }

  function stopClaimChatPoll() {
    if (claimChatPollTimer) {
      clearInterval(claimChatPollTimer);
      claimChatPollTimer = null;
    }
  }

  function attachmentSourceLabel(src) {
    if (src === "b24_task") return "задача Битрикс24";
    if (src === "b24_comment" || src === "b24_task_chat") return "комментарий Битрикс24";
    return "ЛК";
  }

  function formatFileSize(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "";
    if (n < 1024) return n + " Б";
    if (n < 1024 * 1024) return Math.round(n / 1024) + " КБ";
    return (n / (1024 * 1024)).toFixed(1) + " МБ";
  }

  function renderClaimAttachmentsBlock(data, c) {
    var items = (data.claim_attachments || []).filter(function (a) {
      return a && a.source === "lk";
    });
    var media = (c.fields && c.fields.media) || [];
    var showB24Link = Boolean(data.b24_files_in_task);
    var total = items.length + media.length + (showB24Link ? 1 : 0);
    var head =
      '<div class="ork-card-head-split"><h2 class="ork-h2">Вложения</h2>' +
      (total ? '<span class="ork-muted">' + total + "</span>" : "") +
      "</div>";
    var uploadBtn =
      data.can_edit_intake && !c.closed_at && data.lifecycle_mode === "active"
        ? '<button type="button" class="workspace-button workspace-button--secondary ork-attach-upload" id="ork-attach-upload">Приложить файл</button>' +
          '<input type="file" id="ork-attach-file-input" class="clients-hidden" aria-hidden="true">'
        : "";
    var b24LinkRow = "";
    if (showB24Link) {
      var b24Label = "Файлы в задаче Битрикс24";
      var b24Inner = c.b24_url
        ? '<a class="ork-claim-link-strong" href="' +
          esc(c.b24_url) +
          '" target="_blank" rel="noopener noreferrer">' +
          esc(b24Label) +
          " ↗</a>"
        : esc(b24Label);
      b24LinkRow =
        '<li class="ork-attach-row ork-attach-row--b24-task"><span class="ork-attach-icon" aria-hidden="true"></span><span>' +
        b24Inner +
        "</span></li>";
    }
    var rows = items
      .map(function (a) {
        var size = formatFileSize(a.byte_size);
        var meta = "ЛК" + (size ? " · " + size : "");
        if (a.uploaded_by_name) meta += " · " + a.uploaded_by_name;
        var link =
          a.id
            ? '<a href="/api/ork/claims/' +
              esc(c.id) +
              "/attachments/" +
              esc(a.id) +
              '" target="_blank" rel="noopener noreferrer">' +
              esc(a.name) +
              "</a>"
            : esc(a.name);
        return '<li class="ork-attach-row"><span class="ork-attach-icon" aria-hidden="true"></span><span>' + link + '</span><span class="ork-muted"> · ' + esc(meta) + "</span></li>";
      })
      .join("");
    rows = b24LinkRow + rows;
    media.forEach(function (m) {
      var name = m.name || m.url || "Файл";
      var link = m.url
        ? '<a href="' + esc(m.url) + '" target="_blank" rel="noopener noreferrer">' + esc(name) + "</a>"
        : esc(name);
      rows +=
        '<li class="ork-attach-row"><span class="ork-attach-icon" aria-hidden="true"></span><span>' +
        link +
        '</span><span class="ork-muted"> · ЛК</span></li>';
    });
    if (!rows) rows = '<li class="ork-muted">Вложений в карточке нет.</li>';
    return '<section class="ork-claim-card" id="ork-attachments-card">' + head + uploadBtn + '<ul class="ork-attach-list">' + rows + "</ul></section>";
  }

  function bindClaimIntakeChatMedia(root, data) {
    var c = data.claim;
    stopClaimChatPoll();
    function showClaimToast(msg) {
      if (typeof showClaimFlash === "function") showClaimFlash(msg);
    }
    function persistChatCache() {
      claimChatCache.claimId = c.id;
      claimChatCache.messages = withoutLocalChatMessages(data.chat_messages || []);
      claimChatCache.afterId = claimChatAfterId;
      if (data.chat_responder && (data.chat_responder.title || data.chat_responder.stage_title)) {
        claimChatCache.responder = data.chat_responder;
        claimChatCache.responderKey = chatResponderKey(c);
      }
    }
    function refreshChatThreadDom() {
      var thread = root.querySelector("#ork-chat-thread");
      if (thread && window.OrkClaimChatUi) {
        var emptyHint =
          window.OrkClaimChatUi && window.OrkClaimChatUi.chatEmptyHint
            ? window.OrkClaimChatUi.chatEmptyHint(data)
            : "";
        thread.innerHTML = window.OrkClaimChatUi.renderChatThreadInner(data.chat_messages, esc, emptyHint);
      }
      scrollChatToBottom();
    }
    function ingestChatMessages(messages) {
      if (!messages || !messages.length) return false;
      data.chat_messages = reconcileAfterServerChatMessages(data.chat_messages, messages);
      messages.forEach(function (m) {
        if (!isLocalChatMessageId(m.id) && m.id > claimChatAfterId) claimChatAfterId = m.id;
      });
      syncChatSummaryFromMessages(data);
      persistChatCache();
      refreshChatThreadDom();
      updateChatSectionHead();
      return true;
    }
    function updateChatSectionHead() {
      syncChatSummaryFromMessages(data);
      var titleEl = root.querySelector('[data-claim-section="chat"] .ork-claim-section__title');
      if (titleEl && window.OrkClaimSectionsUi) titleEl.textContent = window.OrkClaimSectionsUi.chatSummary(data.chat);
    }
    function scrollChatToBottom() {
      var thread = root.querySelector("#ork-chat-thread");
      if (thread) thread.scrollTop = thread.scrollHeight;
    }
    function paintChatPanel() {
      var panel = root.querySelector("#ork-section-chat");
      if (!panel || !window.OrkClaimChatUi) return;
      panel.innerHTML = window.OrkClaimChatUi.renderChatSection(data, esc);
      var inp = root.querySelector("#ork-chat-input");
      if (inp && claimUiDraftState.chatDraft) inp.value = claimUiDraftState.chatDraft;
      bindChatSendButton();
      bindClaimUiDraftInputs(root);
      scrollChatToBottom();
    }
    function pollChatAppend() {
      return request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat?after_id=" + claimChatAfterId)
        .then(function (r) {
          if (r.messages && r.messages.length) return ingestChatMessages(r.messages);
          return false;
        })
        .catch(function () {
          return false;
        });
    }
    function loadChatInitial() {
      if (claimChatLoadedFor === c.id) return;
      claimChatLoadedFor = c.id;
      return request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat?after_id=0")
        .then(function (r) {
          data.chat_messages = r.messages || [];
          data.chat_responder = r.responder || data.chat_responder;
          if (!data.chat) data.chat = {};
          data.chat.can_write = r.can_write;
          data.chat.cannot_write_reason = r.cannot_write_reason;
          if (r.feed) data.chat.feed = r.feed;
          if (r.stages) data.chat.stages = r.stages;
          claimChatAfterId = 0;
          (data.chat_messages || []).forEach(function (m) {
            if (m.id > claimChatAfterId) claimChatAfterId = m.id;
          });
          persistChatCache();
          syncClaimUiDraftFromDom(root);
          claimChatLoadFailed = false;
          paintChatPanel();
          renderClaim(data);
        })
        .catch(function () {
          claimChatLoadedFor = null;
          claimChatLoadFailed = true;
          renderClaim(data);
        });
    }
    function updateDetailsChatRow() {
      syncChatSummaryFromMessages(data);
      var dui = window.OrkClaimDetailsUi;
      if (!dui) return;
      var row = root.querySelector(
        '[data-testid="ork-detail-chat"] .ork-dtile__sub, [data-testid="ork-detail-chat"] .ork-detail-row__sub',
      );
      if (row) row.textContent = dui.chatDetailSubtitle(data.chat);
    }
    function sendStageChatMessage() {
      var chatInput = root.querySelector("#ork-stage-chat-input");
      var chatSend = root.querySelector('[data-testid="ork-stage-chat-send"]');
      var errBox = root.querySelector(".ork-sc-compose-error");
      if (!chatInput || !chatSend) return;
      var text = String(chatInput.value || "").trim();
      var stepCode = claimStagePanelOpen || "";
      if (!text) {
        chatInput.classList.add("ork-field--error");
        chatInput.setAttribute("aria-invalid", "true");
        return;
      }
      chatInput.classList.remove("ork-field--error");
      chatInput.removeAttribute("aria-invalid");
      chatSend.disabled = true;
      var optimistic = {
        id: "local-" + Date.now(),
        text: text,
        author_name: "Вы",
        author_kind: "human",
        created_at: new Date().toISOString(),
        mine: true,
        stage: c.stage || stepCode || null,
      };
      data.chat_messages = mergeChatMessages(data.chat_messages || [], [optimistic]);
      chatInput.value = "";
      if (claimUiDraftState.stageChatDrafts) claimUiDraftState.stageChatDrafts[stepCode] = "";
      persistChatCache();
      claimStageChatScrollPinned = true;
      claimStageChatFocusPending = true;
      renderClaim(data);
      request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat", { method: "POST", body: { text: text } })
        .then(function () {
          return request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat?after_id=" + claimChatAfterId);
        })
        .then(function (r) {
          if (r && r.messages && r.messages.length) ingestChatMessages(r.messages);
          else pollChatAppend();
          updateDetailsChatRow();
          renderClaim(data);
        })
        .catch(function (err) {
          data.chat_messages = withoutLocalChatMessages(data.chat_messages || []);
          syncChatSummaryFromMessages(data);
          persistChatCache();
          chatSend.disabled = false;
          var inp = root.querySelector("#ork-stage-chat-input");
          if (inp) inp.value = text;
          if (claimUiDraftState.stageChatDrafts) claimUiDraftState.stageChatDrafts[stepCode] = text;
          var box = root.querySelector(".ork-sc-compose-error");
          if (!box) {
            var comp = root.querySelector(".ork-sc-compose");
            if (comp) {
              box = document.createElement("p");
              box.className = "ork-sc-compose-error ork-muted";
              comp.insertAdjacentElement("afterend", box);
            }
          }
          if (box) box.textContent = (err && err.message) || "Не удалось отправить.";
          renderClaim(data);
        });
    }
    function bindChatSendButton() {
      var chatSend = root.querySelector("#ork-chat-send");
      var chatInput = root.querySelector("#ork-chat-input");
      if (!chatSend || chatSend.dataset.bound === "1") return;
      chatSend.dataset.bound = "1";
      chatSend.addEventListener("click", function () {
        var text = String((chatInput && chatInput.value) || "").trim();
        var errBox = root.querySelector("#ork-chat-error");
        if (!text) {
          if (chatInput) {
            chatInput.classList.add("ork-field--error");
            chatInput.setAttribute("aria-invalid", "true");
          }
          if (errBox) errBox.textContent = "Введите сообщение.";
          return;
        }
        if (chatInput) {
          chatInput.classList.remove("ork-field--error");
          chatInput.removeAttribute("aria-invalid");
        }
        if (errBox) errBox.textContent = "";
        chatSend.disabled = true;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat", { method: "POST", body: { text: text } })
          .then(function () {
            if (chatInput) chatInput.value = "";
            return request("/api/ork/claims/" + encodeURIComponent(c.id) + "/chat?after_id=0");
          })
          .then(function (r) {
            data.chat_messages = (r && r.messages) || [];
            claimChatAfterId = 0;
            (data.chat_messages || []).forEach(function (m) {
              if (m.id > claimChatAfterId) claimChatAfterId = m.id;
            });
            syncChatSummaryFromMessages(data);
            persistChatCache();
            refreshChatThreadDom();
            updateChatSectionHead();
            claimUiDraftState.chatDraft = "";
          })
          .then(function () {
            chatSend.disabled = false;
            if (chatInput) chatInput.focus();
          })
          .catch(function (err) {
            chatSend.disabled = false;
            if (errBox) errBox.textContent = (err && err.message) || "Не удалось отправить.";
          });
      });
    }
    if (!data.chat_messages || claimChatLoadedFor !== c.id) loadChatInitial();
    if (!claimChatPollTimer) {
      var pollMs = typeof window.__orkClaimChatPollMs === "number" && window.__orkClaimChatPollMs > 0 ? window.__orkClaimChatPollMs : 12000;
      claimChatPollTimer = setInterval(function () {
        if (document.visibilityState !== "visible") return;
        pollChatAppend().then(function (changed) {
          if (!changed) return;
          if (claimLastCardData && claimLastCardData.claim && claimLastCardData.claim.id === c.id) {
            applyChatCacheToClaimData(claimLastCardData);
            var stageBody = document.querySelector('[data-testid="ork-stage-body"]');
            if (stageBody && claimStagePanelOpen) renderClaim(claimLastCardData);
            else updateDetailsChatRow();
          }
        });
      }, pollMs);
    }
    var stageSend = root.querySelector('[data-testid="ork-stage-chat-send"]');
    var stageInput = root.querySelector("#ork-stage-chat-input");
    if (stageSend && stageSend.dataset.bound !== "1") {
      stageSend.dataset.bound = "1";
      stageSend.addEventListener("click", sendStageChatMessage);
    }
    if (stageInput && stageInput.dataset.bound !== "1") {
      stageInput.dataset.bound = "1";
      autoGrowStageChatInput(stageInput);
      stageInput.addEventListener("input", function () {
        var code = claimStagePanelOpen || "";
        claimUiDraftState.stageChatDrafts = claimUiDraftState.stageChatDrafts || {};
        claimUiDraftState.stageChatDrafts[code] = stageInput.value;
        autoGrowStageChatInput(stageInput);
      });
      stageInput.addEventListener("keydown", function (ev) {
        if (ev.key !== "Enter" || ev.shiftKey || isClaimMobileLayout()) return;
        ev.preventDefault();
        sendStageChatMessage();
      });
    }
    root.querySelectorAll("[data-stage-chat-retry]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimChatLoadFailed = false;
        claimChatLoadedFor = null;
        loadChatInitial();
      });
    });
    function uploadAttachment(file, statusEl) {
      if (statusEl) statusEl.textContent = "Загрузка…";
      return fetch(window.location.origin + "/api/ork/claims/" + encodeURIComponent(c.id) + "/attachments", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-Filename": encodeURIComponent(file.name),
        },
        body: file,
      })
        .then(function (res) {
          return res.json().then(function (body) {
            if (!res.ok) {
              var msg =
                body && body.error && body.error.message ? body.error.message : "Не удалось загрузить файл.";
              throw new Error(msg);
            }
            return body;
          });
        })
        .then(function (res) {
          var intakeKey = claimUploadFeedback.intakeKey || "";
          var msg = (res && res.message) || "Файл загружен.";
          if (intakeKey === "photo") {
            claimUploadFeedback = { attach: c.id, intakeKey: "photo", message: msg, isError: false };
          } else if (intakeKey) {
            claimUploadFeedback = { attach: c.id, intakeKey: intakeKey, message: msg, isError: false };
          } else {
            claimUploadFeedback = { attach: c.id, intakeKey: "", message: msg, isError: false };
          }
          return loadClaim();
        })
        .catch(function (err) {
          var msg = (err && err.message) || "Не удалось загрузить файл.";
          var intakeKey = claimUploadFeedback.intakeKey || "";
          claimUploadFeedback = { attach: c.id, intakeKey: intakeKey, message: msg, isError: true };
          if (statusEl) {
            statusEl.textContent = msg;
            statusEl.classList.add("ork-inline-error");
            statusEl.classList.remove("ork-muted");
            statusEl.setAttribute("role", "alert");
          }
        });
    }
    var attachInput = root.querySelector("#ork-attach-file-input");
    var attachBtn = root.querySelector("#ork-attach-upload");
    if (attachBtn && attachInput) {
      attachBtn.addEventListener("click", function () {
        attachInput.click();
      });
      attachInput.addEventListener("change", function () {
        var file = attachInput.files && attachInput.files[0];
        attachInput.value = "";
        if (!file) return;
        claimUploadFeedback.intakeKey = "";
        var statusHost = root.querySelector("#ork-attachments-card") || attachBtn.parentElement;
        var statusEl = statusHost ? statusHost.querySelector(".ork-attach-upload-status") : null;
        if (!statusEl && statusHost) {
          statusEl = document.createElement("p");
          statusEl.className = "ork-status ork-attach-upload-status";
          statusEl.setAttribute("role", "alert");
          attachBtn.insertAdjacentElement("afterend", statusEl);
        }
        uploadAttachment(file, statusEl);
      });
    }
    root.querySelectorAll(".ork-intake-file").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-intake-key");
        var input = document.createElement("input");
        input.type = "file";
        input.className = "clients-hidden";
        document.body.appendChild(input);
        input.addEventListener("change", function () {
          var file = input.files && input.files[0];
          document.body.removeChild(input);
          if (!file) return;
          var row = btn.closest(".ork-intake-row");
          var statusEl = row ? row.querySelector(".ork-intake-upload-status") : null;
          if (row) {
            row.querySelectorAll(".ork-intake-upload-status").forEach(function (el, idx) {
              if (idx > 0) el.remove();
            });
          }
          if (!statusEl && row) {
            statusEl = document.createElement("p");
            statusEl.className = "ork-status ork-intake-upload-status ork-status--wrap";
            statusEl.setAttribute("role", "alert");
            var actions = row.querySelector(".ork-intake-row__actions");
            if (actions) actions.insertAdjacentElement("afterend", statusEl);
            else row.appendChild(statusEl);
          }
          if (statusEl) {
            statusEl.textContent = "";
            statusEl.classList.remove("ork-inline-error", "ork-muted");
          }
          claimUploadFeedback.intakeKey = key;
          uploadAttachment(file, statusEl);
        });
        input.click();
      });
    });
    function closeIntakeEditors() {
      root.querySelectorAll(".ork-intake-edit").forEach(function (el) {
        el.remove();
      });
    }
    root.querySelectorAll(".ork-intake-fill").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-intake-key");
        var row = btn.closest(".ork-intake-row");
        if (!row) return;
        closeIntakeEditors();
        var isCat = key === "category";
        var fieldHtml = isCat
          ? '<select class="field__input ork-intake-value">' +
            Object.keys(CATEGORY_LABELS)
              .map(function (code) {
                return '<option value="' + esc(code) + '">' + esc(CATEGORY_LABELS[code]) + "</option>";
              })
              .join("") +
            "</select>"
          : '<input type="text" class="field__input ork-intake-value" maxlength="' +
            (key === "contact" ? "300" : key === "defect" || key === "requirement" ? "2000" : "500") +
            '">';
        row.insertAdjacentHTML(
          "beforeend",
          '<div class="ork-intake-edit"><label class="ork-field"><span class="ork-field__label">Значение поля</span>' +
            fieldHtml +
            '</label><div class="ork-intake-edit__btns"><button type="button" class="workspace-button workspace-button--primary ork-intake-save" data-intake-key="' +
            esc(key) +
            '">Сохранить</button><button type="button" class="workspace-button workspace-button--secondary ork-intake-cancel">Отмена</button></div><span class="ork-status ork-intake-status"></span></div>',
        );
        row.querySelector(".ork-intake-cancel").addEventListener("click", closeIntakeEditors);
        bindClaimUiDraftInputs(root);
        row.querySelector(".ork-intake-save").addEventListener("click", function () {
          var saveBtn = row.querySelector(".ork-intake-save");
          var valEl = row.querySelector(".ork-intake-value");
          var st = row.querySelector(".ork-intake-status");
          var value = valEl ? String(valEl.value || "").trim() : "";
          if (!value) {
            if (valEl) valEl.classList.add("ork-field--error");
            return;
          }
          if (valEl) valEl.classList.remove("ork-field--error");
          if (saveBtn) saveBtn.disabled = true;
          request("/api/ork/claims/" + encodeURIComponent(c.id) + "/intake", { method: "PATCH", body: { key: key, value: value } })
            .then(function (res) {
              claimUiDraftState.intakeEdits = claimUiDraftState.intakeEdits.filter(function (e) {
                return e.key !== key;
              });
              if (res && res.message) showClaimToast(res.message);
              loadClaim();
            })
            .catch(function (err) {
              if (st) st.textContent = (err && err.message) || "Ошибка";
            })
            .finally(function () {
              if (saveBtn) saveBtn.disabled = false;
            });
        });
      });
    });
    root.querySelectorAll(".ork-intake-nodata").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-intake-key");
        var row = btn.closest(".ork-intake-row");
        if (!row) return;
        closeIntakeEditors();
        row.insertAdjacentHTML(
          "beforeend",
          '<div class="ork-intake-edit"><label class="ork-field"><span class="ork-field__label">Причина, почему данных нет</span>' +
            '<input type="text" class="field__input ork-intake-reason" maxlength="300"></label>' +
            '<div class="ork-intake-edit__btns"><button type="button" class="workspace-button workspace-button--primary ork-intake-save-nodata" data-intake-key="' +
            esc(key) +
            '">Сохранить</button><button type="button" class="workspace-button workspace-button--secondary ork-intake-cancel">Отмена</button></div><span class="ork-status ork-intake-status"></span></div>',
        );
        row.querySelector(".ork-intake-cancel").addEventListener("click", closeIntakeEditors);
        bindClaimUiDraftInputs(root);
        row.querySelector(".ork-intake-save-nodata").addEventListener("click", function () {
          var saveBtn = row.querySelector(".ork-intake-save-nodata");
          var valEl = row.querySelector(".ork-intake-reason");
          var st = row.querySelector(".ork-intake-status");
          var reason = valEl ? String(valEl.value || "").trim() : "";
          if (reason.length < 3) {
            if (valEl) valEl.classList.add("ork-field--error");
            if (st) st.textContent = "Причина: от 3 символов.";
            return;
          }
          if (saveBtn) saveBtn.disabled = true;
          request("/api/ork/claims/" + encodeURIComponent(c.id) + "/intake", {
            method: "PATCH",
            body: { key: key, no_data: true, reason: reason },
          })
            .then(function (res) {
              claimUiDraftState.intakeEdits = claimUiDraftState.intakeEdits.filter(function (e) {
                return e.key !== key;
              });
              if (res && res.message) showClaimToast(res.message);
              loadClaim();
            })
            .catch(function (err) {
              if (st) st.textContent = (err && err.message) || "Ошибка";
            })
            .finally(function () {
              if (saveBtn) saveBtn.disabled = false;
            });
        });
      });
    });
  }

  function bindClaimAgentWorkInteractions(root) {
    if (!root) return;
    root.querySelectorAll("[data-agent-work-text]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-agent-work-text");
        var wrap = btn.closest(".ork-agent-work-row__text");
        var body = wrap && wrap.querySelector(".ork-agent-work-row__text-flow");
        if (!body) return;
        var expanded;
        if (body.classList.contains("ork-agent-work-row__text-flow--clamp")) {
          body.classList.remove("ork-agent-work-row__text-flow--clamp");
          expanded = true;
        } else {
          body.classList.add("ork-agent-work-row__text-flow--clamp");
          expanded = false;
        }
        if (key) claimAgentWorkTextExpanded[key] = expanded;
        btn.setAttribute("aria-expanded", expanded ? "true" : "false");
        btn.textContent = expanded ? "Свернуть" : "Показать полностью";
      });
    });
  }

  function bindClaimInteractions(root, data, mine) {
    mine = mine || [];
    var c = data.claim;
    function refreshApprovalRoute(cb) {
      if (!data.can_view_approval_route) return cb && cb();
      request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-route").then(function (r) {
        claimApprovalRouteCache = r;
        if (cb) cb();
      }).catch(function () { if (cb) cb(); });
    }
    root.querySelectorAll("[data-approvals-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimApprovalsTab = btn.getAttribute("data-approvals-tab") || "requests";
        if (claimApprovalsTab === "path") refreshApprovalRoute(function () { renderClaim(data); });
        else renderClaim(data);
      });
    });
    var resetAllBtn = root.querySelector("[data-route-reset-all]");
    if (resetAllBtn) {
      resetAllBtn.addEventListener("click", function () {
        claimRouteRowFeedback = null;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-route", { method: "DELETE" })
          .then(function () {
            claimRoutePicker = null;
            loadClaim();
          })
          .catch(actionErr);
      });
    }
    function mountRouteInlinePicker(actionCode, slot, stagePanel) {
      var route = claimApprovalRouteCache;
      if (!route || !route.can_edit) return;
      var opts = routeApproverOptions(route);
      var host =
        stagePanel
          ? root.querySelector('[data-stage-route-picker-for="' + actionCode + '"]')
          : root.querySelector('[data-route-picker-for="' + actionCode + '"]');
      if (!host) return;
      var pickerKind = stagePanel ? "stage" : "path";
      host.innerHTML =
        '<input type="search" class="field__input ork-route-picker-search" placeholder="Сотрудник или должность" autocomplete="off">' +
        '<div class="ork-route-picker-list" data-route-picker-list></div>';
      var searchEl = host.querySelector(".ork-route-picker-search");
      var listEl = host.querySelector("[data-route-picker-list]");
      if (!searchEl || !listEl) return;
      function closeRoutePicker() {
        root.removeEventListener("click", onRootClick, true);
        if (pickerKind === "stage") claimStageRoutePicker = null;
        else claimRoutePicker = null;
        renderClaim(data);
      }
      function onRootClick(ev) {
        var t = ev.target;
        if (host.contains(t)) return;
        if (t && t.closest && t.closest(".ork-route-slot, .ork-route-add-second")) return;
        closeRoutePicker();
      }
      root.addEventListener("click", onRootClick, true);
      searchEl.focus();

      function renderPickList() {
        var needle = searchEl.value || "";
        var q = needle.toLowerCase();
        var users = (opts.users || []).filter(function (u) { return userMatchesSearch(u, needle); });
        var pos = (opts.positions || []).filter(function (p) { return positionMatchesSearch(p, needle); });
        var noneBtn = "";
        if (!needle) {
          if (slot === 1) {
            noneBtn = buildPickerItem("Без подтверждения", "Агент не спрашивает", ' data-route-pick="none"', " ork-picker-item--none");
          } else {
            noneBtn = buildPickerItem("Без второго", "", ' data-route-pick="none"', " ork-picker-item--none");
          }
        }
        listEl.innerHTML =
          noneBtn +
          (pos.length ? '<p class="ork-picker-section">Должность</p>' + renderPickerPositions(pos, null, null, "data-route-pick") : "") +
          (users.length ? '<p class="ork-picker-section">Сотрудник</p>' + renderPickerUsers(users, null, "data-route-pick") : "");
        listEl.querySelectorAll("[data-route-pick]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            root.removeEventListener("click", onRootClick, true);
            var kind = btn.getAttribute("data-route-pick");
            var body = {};
            if (kind === "none") {
              body[slot === 1 ? "slot1" : "slot2"] = { approver_kind: "none", approver_user_id: null, approver_role: null };
            } else if (kind === "user") {
              var part = { approver_kind: "user", approver_user_id: btn.getAttribute("data-user"), approver_role: null };
              body[slot === 1 ? "slot1" : "slot2"] = part;
            } else {
              var partR = { approver_kind: "role", approver_role: btn.getAttribute("data-role"), approver_user_id: null };
              body[slot === 1 ? "slot1" : "slot2"] = partR;
            }
            request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-route/" + encodeURIComponent(actionCode), {
              method: "PUT",
              body: body,
            }).then(function (res) {
              if (pickerKind === "stage") {
                claimStageRoutePicker = null;
                claimStageRouteRowFeedback = { action: actionCode, kind: "ok", text: (res && res.message) || "Сохранено." };
              } else {
                claimRoutePicker = null;
                claimRouteRowFeedback = { action: actionCode, kind: "ok", text: (res && res.message) || "Сохранено." };
              }
              refreshApprovalRoute(function () { loadClaim(); });
            }).catch(function (err) {
              var fb = { action: actionCode, kind: "err", text: (err && err.message) || "Не удалось сохранить." };
              if (pickerKind === "stage") {
                claimStageRouteRowFeedback = fb;
                claimStageRoutePicker = null;
              } else {
                claimRouteRowFeedback = fb;
                claimRoutePicker = null;
              }
              refreshApprovalRoute(function () { renderClaim(data); });
            });
          });
        });
      }
      searchEl.addEventListener("input", function () {
        renderPickList();
      });
      searchEl.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          closeRoutePicker();
        }
      });
      renderPickList();
    }
    root.querySelectorAll(".ork-route-slot").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var action = btn.getAttribute("data-route-action");
        var slot = Number(btn.getAttribute("data-route-slot") || 1);
        claimRoutePicker = { action: action, slot: slot };
        renderClaim(data);
        mountRouteInlinePicker(action, slot);
      });
    });
    root.querySelectorAll("[data-route-reset-step]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var code = btn.getAttribute("data-route-reset-step");
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-route/" + encodeURIComponent(code), { method: "DELETE" })
          .then(function (res) {
            claimRoutePicker = null;
            claimRouteRowFeedback = {
              action: code,
              kind: "ok",
              text: (res && res.message) || "Шаг возвращён по правилам.",
            };
            refreshApprovalRoute(function () { loadClaim(); });
          })
          .catch(function (err) {
            claimRouteRowFeedback = {
              action: code,
              kind: "err",
              text: (err && err.message) || "Не удалось сбросить.",
            };
            refreshApprovalRoute(function () { renderClaim(data); });
          });
      });
    });
    root.querySelectorAll("[data-route-add-second]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var action = btn.getAttribute("data-route-add-second");
        claimRoutePicker = { action: action, slot: 2 };
        renderClaim(data);
        mountRouteInlinePicker(action, 2);
      });
    });
    var addableSel = document.getElementById("ork-route-addable");
    if (addableSel) {
      addableSel.addEventListener("change", function () {
        var code = addableSel.value;
        if (!code) return;
        claimRoutePicker = { action: code, slot: 1 };
        addableSel.value = "";
        renderClaim(data);
        mountRouteInlinePicker(code, 1);
      });
    }
    root.querySelectorAll("[data-stage-route-action]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var action = btn.getAttribute("data-stage-route-action");
        var slot = Number(btn.getAttribute("data-stage-route-slot") || 1);
        claimStageRoutePicker = { action: action, slot: slot };
        renderClaim(data);
        mountRouteInlinePicker(action, slot, true);
      });
    });
    root.querySelectorAll("[data-stage-route-add-second]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var action = btn.getAttribute("data-stage-route-add-second");
        claimStageRoutePicker = { action: action, slot: 2 };
        renderClaim(data);
        mountRouteInlinePicker(action, 2, true);
      });
    });
    root.querySelectorAll("[data-stage-route-reset-step]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var code = btn.getAttribute("data-stage-route-reset-step");
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-route/" + encodeURIComponent(code), { method: "DELETE" })
          .then(function (res) {
            claimStageRoutePicker = null;
            claimStageRouteRowFeedback = { action: code, kind: "ok", text: (res && res.message) || "Шаг возвращён по правилам." };
            refreshApprovalRoute(function () { loadClaim(); });
          })
          .catch(function (err) {
            claimStageRouteRowFeedback = { action: code, kind: "err", text: (err && err.message) || "Не удалось сбросить." };
            refreshApprovalRoute(function () { renderClaim(data); });
          });
      });
    });
    if (claimRoutePicker && claimApprovalsTab === "path") {
      mountRouteInlinePicker(claimRoutePicker.action, claimRoutePicker.slot, false);
    }
    if (claimStageRoutePicker && claimStagePanelOpen) {
      mountRouteInlinePicker(claimStageRoutePicker.action, claimStageRoutePicker.slot, true);
    }
    if (data.can_view_approval_route && claimStagePanelOpen && !claimApprovalRouteCache) {
      refreshApprovalRoute(function () { renderClaim(data); });
    }
    var uiNow = window.OrkClaimNowUi;
    if (uiNow) {
      var presNow = uiNow.resolveNowPresentation(buildNowPresentationInput(data, c, mine));
      bindHandoffInteractions(root, data, c, mine, presNow);
    }
    function afterAction(res) {
      if (res && res.message) showClaimFlash(res.message);
      if (res && res.open_timeline_comments) {
        claimTimelineMode = "comments";
        claimTimelineExpanded = false;
      }
      claimDraftEdit = null;
      closeClaimActionPanel();
      loadClaim();
    }
    function actionErr(err) {
      var el = document.getElementById("ork-action-status");
      var msg = (err && err.message) || "Ошибка";
      if (el) {
        el.textContent = msg;
        el.classList.add("ork-status--wrap", "ork-action-status--alert");
        el.setAttribute("role", "alert");
      }
      if (err && err.code === "INTAKE_INCOMPLETE") showClaimFlash(msg);
    }
    var moreBtn = document.getElementById("ork-more-menu-btn");
    var moreMenu = document.getElementById("ork-more-menu");
    function closeMoreMenu() {
      if (moreMenu) moreMenu.classList.add("clients-hidden");
      if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
    }
    if (moreBtn && moreMenu) {
      moreBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        var open = moreMenu.classList.contains("clients-hidden");
        if (open) moreMenu.classList.remove("clients-hidden");
        else closeMoreMenu();
        if (moreBtn) moreBtn.setAttribute("aria-expanded", open ? "true" : "false");
      });
    } else if (moreBtn && !moreMenu) {
      moreBtn.setAttribute("hidden", "");
    }
    root.querySelectorAll("[data-claim-now-more]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var actCard = btn.closest(".ork-k4-act");
        var section = btn.closest(".ork-now");
        var list = btn.parentElement && btn.parentElement.querySelector(".ork-now__details");
        if (!list && section) list = section.querySelector(".ork-now__details");
        var open = list && list.classList.contains("clients-hidden");
        if (list) list.classList.toggle("clients-hidden", !open);
        if (actCard) {
          claimNowMoreCollapsed = !open;
        } else if (btn.closest(".ork-sum")) {
          claimNowMoreExpanded = Boolean(open);
        } else {
          claimNowMoreExpanded = Boolean(open);
        }
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        btn.classList.toggle("ork-now__more--open", Boolean(open));
      });
    });
    root.querySelectorAll("[data-claim-now-text]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-claim-now-text");
        var quote = btn.previousElementSibling;
        if (!quote || !quote.classList.contains("ork-now__quote")) return;
        var expanded = quote.classList.toggle("ork-now__quote--clamp");
        expanded = !quote.classList.contains("ork-now__quote--clamp");
        claimNowTextExpanded[key] = expanded;
        btn.textContent = expanded ? "Свернуть текст" : "Показать весь текст";
      });
    });
    bindClaimAgentWorkInteractions(root);
    (function bindAgentQuestionUi() {
      var aq = data.agent_question;
      if (!aq) return;
      function rerender() {
        renderClaim(data);
      }
      function paintAssignees(list) {
        var ul = document.getElementById("ork-aq-assignee-list");
        if (!ul) return;
        var q = (claimAqUi.assigneeQ || "").trim().toLowerCase();
        var items = (list || []).filter(function (row) {
          if (!q) return true;
          var hay = (row.full_name + " " + (row.subtitle || "")).toLowerCase();
          return hay.indexOf(q) >= 0;
        });
        ul.innerHTML = items
          .map(function (row) {
            return (
              '<li><button type="button" class="ork-aq__assignee" data-aq-pick-user="' +
              esc(row.user_id) +
              '"><span class="ork-aq__assignee-name">' +
              esc(row.full_name) +
              "</span>" +
              (row.subtitle ? '<span class="ork-muted"> · ' + esc(row.subtitle) + "</span>" : "") +
              "</button></li>"
            );
          })
          .join("");
        ul.querySelectorAll("[data-aq-pick-user]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var uid = btn.getAttribute("data-aq-pick-user");
            if (!uid || claimAqUi.busy) return;
            claimAqUi.busy = true;
            claimAqUi.error = "";
            request("/api/ork/agent-questions/" + encodeURIComponent(aq.id) + "/reassign", {
              method: "POST",
              body: { user_id: uid },
            })
              .then(function () {
                resetClaimAqUi();
                loadClaim();
              })
              .catch(function (err) {
                claimAqUi.busy = false;
                claimAqUi.error = (err && err.message) || "Не удалось передать.";
                rerender();
              });
          });
        });
      }
      function ensureAssignees(cb) {
        if (claimAqAssigneesCache) return cb(claimAqAssigneesCache);
        request("/api/ork/agent-questions/assignees")
          .then(function (res) {
            claimAqAssigneesCache = (res && res.items) || [];
            cb(claimAqAssigneesCache);
          })
          .catch(function () {
            cb([]);
          });
      }
      root.querySelectorAll("[data-aq-choice]").forEach(function (inp) {
        inp.addEventListener("change", function () {
          claimAqUi.choice = inp.getAttribute("data-aq-choice");
          claimAqUi.error = "";
          rerender();
        });
      });
      var ownTa = document.getElementById("ork-aq-own-text");
      if (ownTa) {
        ownTa.addEventListener("input", function () {
          claimAqUi.ownText = ownTa.value;
          claimAqUi.error = "";
        });
      }
      var rememberEl = document.getElementById("ork-aq-remember");
      if (rememberEl) {
        rememberEl.addEventListener("change", function () {
          claimAqUi.remember = Boolean(rememberEl.checked);
        });
      }
      root.querySelectorAll("[data-aq-edit-pick]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var key = claimAqUi.choice;
          if (!key || key === "own") return;
          var opt = (aq.options || []).find(function (o) { return o.key === key; });
          if (!opt || !opt.text) return;
          claimAqUi.choice = "own";
          claimAqUi.ownText = opt.text;
          claimAqUi.error = "";
          rerender();
        });
      });
      root.querySelectorAll("[data-aq-attach]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var fi = document.getElementById("ork-aq-file-input");
          if (fi) fi.click();
        });
      });
      var fileInput = document.getElementById("ork-aq-file-input");
      if (fileInput) {
        fileInput.addEventListener("change", function () {
          var files = Array.from(fileInput.files || []);
          files.forEach(function (file) {
            if (claimAqUi.files.length >= 5) return;
            var reader = new FileReader();
            reader.onload = function () {
              var b64 = String(reader.result || "").split(",")[1] || "";
              claimAqUi.files.push({
                name: file.name,
                mime: file.type || "application/octet-stream",
                content_base64: b64,
              });
              rerender();
            };
            reader.readAsDataURL(file);
          });
          fileInput.value = "";
        });
      }
      root.querySelectorAll("[data-aq-rm-file]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var idx = Number(btn.getAttribute("data-aq-rm-file"));
          if (!Number.isFinite(idx)) return;
          claimAqUi.files = claimAqUi.files.filter(function (_, i) { return i !== idx; });
          rerender();
        });
      });
      root.querySelectorAll("[data-aq-reassign-open]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          claimAqUi.reassignOpen = true;
          rerender();
          ensureAssignees(paintAssignees);
        });
      });
      root.querySelectorAll("[data-aq-reassign-cancel]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          claimAqUi.reassignOpen = false;
          rerender();
        });
      });
      var assigneeQ = document.getElementById("ork-aq-assignee-q");
      if (assigneeQ) {
        assigneeQ.addEventListener("input", function () {
          claimAqUi.assigneeQ = assigneeQ.value;
          ensureAssignees(paintAssignees);
        });
        ensureAssignees(paintAssignees);
      }
      root.querySelectorAll("[data-aq-self]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          claimAqAnswerSelf = true;
          claimAqUi.choice = null;
          claimAqUi.ownText = "";
          claimAqUi.error = "";
          rerender();
        });
      });
      root.querySelectorAll("[data-aq-self-cancel]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          claimAqAnswerSelf = false;
          claimAqUi.choice = null;
          claimAqUi.ownText = "";
          claimAqUi.remember = false;
          claimAqUi.error = "";
          rerender();
        });
      });
      root.querySelectorAll("[data-aq-remind]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (claimAqUi.remindDone || claimAqUi.busy) return;
          claimAqUi.busy = true;
          request("/api/ork/agent-questions/" + encodeURIComponent(aq.id) + "/remind", { method: "POST", body: {} })
            .then(function () {
              claimAqUi.remindDone = true;
              claimAqUi.busy = false;
              if (typeof showClaimFlash === "function") showClaimFlash("Напоминание отправлено.");
              rerender();
            })
            .catch(function (err) {
              claimAqUi.busy = false;
              claimAqUi.error = (err && err.message) || "Не удалось напомнить.";
              rerender();
            });
        });
      });
      root.querySelectorAll("[data-aq-submit]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (claimAqUi.busy) return;
          var choice = claimAqUi.choice;
          if (!choice) {
            claimAqUi.error = "Выберите вариант или напишите свой ответ.";
            rerender();
            return;
          }
          var body = { remember: Boolean(claimAqUi.remember) };
          if (choice === "own") {
            var txt = String(claimAqUi.ownText || "").trim();
            if (!txt) {
              claimAqUi.error = aq.kind === "client_text" ? "Напишите текст." : "Напишите ответ.";
              rerender();
              return;
            }
            body.own_text = claimAqUi.ownText;
          } else {
            body.option_key = choice;
            if (aq.kind === "client_text" && String(claimAqUi.ownText || "").trim()) {
              body.own_text = claimAqUi.ownText;
            }
          }
          if (aq.kind === "decision" && claimAqUi.files.length) {
            body.files = claimAqUi.files.map(function (f) {
              return { name: f.name, mime: f.mime, content_base64: f.content_base64 };
            });
          }
          claimAqUi.busy = true;
          claimAqUi.error = "";
          request("/api/ork/agent-questions/" + encodeURIComponent(aq.id) + "/answer", {
            method: "POST",
            body: body,
          })
            .then(function () {
              resetClaimAqUi();
              loadClaim();
            })
            .catch(function (err) {
              claimAqUi.busy = false;
              claimAqUi.error = (err && err.message) || "Не удалось ответить.";
              if (err && err.status === 409) loadClaim();
              else rerender();
            });
        });
      });
    })();
    root.querySelectorAll("[data-claim-details-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var card = btn.closest(".ork-claim-details");
        var dl = card && card.querySelector(".ork-claim-details__dl");
        var open = dl && dl.classList.contains("clients-hidden");
        if (dl) dl.classList.toggle("clients-hidden", !open);
        claimDetailsExpanded = Boolean(open);
        btn.setAttribute("aria-expanded", open ? "true" : "false");
        if (card) card.classList.toggle("ork-claim-details--open", Boolean(open));
      });
    });
  document.addEventListener("keydown", function escMenu(ev) {
      if (ev.key === "Escape") {
        if (claimLifecycleModal) { claimLifecycleModal = null; renderClaim(data); return; }
        closeMoreMenu(); closeClaimActionPanel(); renderClaim(data);
      }
    }, { once: true });
    root.querySelectorAll("[data-claim-action]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var act = btn.getAttribute("data-claim-action");
        closeMoreMenu();
        if (act === "expert-reply") claimActionPanel = "expert-reply";
        else claimActionPanel = act;
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-claim-action-cancel]").forEach(function (btn) {
      btn.addEventListener("click", function () { closeClaimActionPanel(); renderClaim(data); });
    });
    var stageSubmit = document.getElementById("ork-action-stage-submit");
    if (stageSubmit) {
      stageSubmit.addEventListener("click", function () {
        var stage = document.getElementById("ork-action-stage").value;
        var comment = document.getElementById("ork-action-stage-comment").value;
        request("/api/ork/claims/" + encodeURIComponent(c.id), { method: "PATCH", body: { stage: stage, work_comment: comment } })
          .then(afterAction).catch(actionErr);
      });
    }
    var assignSubmit = document.getElementById("ork-action-assign-submit");
    if (assignSubmit) {
      assignSubmit.addEventListener("click", function () {
        var uid = document.getElementById("ork-action-assign").value;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/assign", { method: "PATCH", body: { user_id: uid } })
          .then(afterAction).catch(actionErr);
      });
    }
    var aprStageSel = document.getElementById("ork-action-apr-stage");
    var aprUserSel = document.getElementById("ork-action-apr-user");
    if (aprStageSel && aprUserSel && data.approval_form) {
      aprStageSel.addEventListener("change", function () {
        var stage = aprStageSel.value;
        var list = (data.approval_form.approvers_by_stage && data.approval_form.approvers_by_stage[stage]) || [];
        aprUserSel.innerHTML = list
          .map(function (u, i) {
            return '<option value="' + esc(u.user_id) + '"' + (i === 0 ? " selected" : "") + ">" + esc(u.full_name) + "</option>";
          })
          .join("");
      });
    }
    var aprSubmit = document.getElementById("ork-action-apr-submit");
    if (aprSubmit) {
      aprSubmit.addEventListener("click", function () {
        var body = {
          stage: document.getElementById("ork-action-apr-stage").value,
          question: document.getElementById("ork-action-apr-q").value,
        };
        var appr = document.getElementById("ork-action-apr-user").value;
        if (appr) body.approver_user_id = appr;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/approval-requests", { method: "POST", body: body })
          .then(afterAction).catch(actionErr);
      });
    }
    var commentSubmit = document.getElementById("ork-action-comment-submit");
    if (commentSubmit) {
      commentSubmit.addEventListener("click", function () {
        var text = document.getElementById("ork-action-comment-text").value.trim();
        if (!text) {
          document.getElementById("ork-action-comment-text").classList.add("ork-field--error");
          return;
        }
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/comments", {
          method: "POST",
          body: { text: text, category: document.getElementById("ork-action-comment-cat").value },
        }).then(afterAction).catch(actionErr);
      });
    }
    var expertSubmit = document.getElementById("ork-action-expert-submit");
    if (expertSubmit) {
      expertSubmit.addEventListener("click", function () {
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/expert-requests", {
          method: "POST",
          body: {
            expert_user_id: document.getElementById("ork-action-expert").value,
            question: document.getElementById("ork-action-expert-q").value,
          },
        }).then(afterAction).catch(actionErr);
      });
    }
    var expertReplySubmit = document.getElementById("ork-action-expert-reply-submit");
    if (expertReplySubmit) {
      expertReplySubmit.addEventListener("click", function () {
        var text = document.getElementById("ork-action-expert-reply").value.trim();
        if (!text) return;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/comments", {
          method: "POST",
          body: { text: text, expert_reply: true },
        }).then(afterAction).catch(actionErr);
      });
    }
    var compSubmit = document.getElementById("ork-action-comp-submit");
    if (compSubmit) {
      compSubmit.addEventListener("click", function () {
        var amtRaw = document.getElementById("ork-action-comp-amount").value;
        var body = { comment: document.getElementById("ork-action-comp-comment").value };
        if (amtRaw !== "") body.amount = Number(amtRaw);
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/compensation", { method: "POST", body: body })
          .then(afterAction).catch(actionErr);
      });
    }
    function manualPatch(body, statusEl) {
      if (statusEl) statusEl.textContent = "Сохраняем…";
      return request("/api/ork/claims/" + encodeURIComponent(c.id) + "/manual", { method: "PATCH", body: body })
        .then(function (res) {
          if (statusEl) statusEl.textContent = res.message || "Сохранено.";
          return loadClaim();
        })
        .catch(function (err) {
          if (statusEl) statusEl.textContent = err.message;
        });
    }
    root.querySelectorAll("[data-claim-take-manual]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var st = document.getElementById("ork-manual-lead-status");
        if (st) st.textContent = "Сохраняем…";
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/take-manual", { method: "POST", body: {} })
          .then(afterAction).catch(function (err) {
            if (st) st.textContent = err.message;
          });
      });
    });
    root.querySelectorAll("[data-claim-release-manual]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var st = document.getElementById("ork-manual-lead-status");
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/release-manual", { method: "POST", body: {} })
          .then(afterAction).catch(function (err) {
            if (st) st.textContent = err.message;
          });
      });
    });
    var bizSel = document.getElementById("ork-manual-biz");
    if (bizSel) {
      bizSel.addEventListener("change", function () {
        manualPatch({ business_line: bizSel.value }, document.getElementById("ork-manual-lead-status"));
      });
    }
    var statusInp = document.getElementById("ork-manual-status");
    if (statusInp) {
      statusInp.addEventListener("change", function () {
        manualPatch({ status_label: statusInp.value }, document.getElementById("ork-manual-lead-status"));
      });
    }
    var dueInp = document.getElementById("ork-manual-due");
    if (dueInp) {
      dueInp.addEventListener("change", function () {
        manualPatch({ due_at: dueInp.value }, document.getElementById("ork-manual-lead-status"));
      });
    }
    var respSel = document.getElementById("ork-manual-resp");
    if (respSel) {
      respSel.addEventListener("change", function () {
        manualPatch({ responsible_user_id: respSel.value }, document.getElementById("ork-manual-lead-status"));
      });
    }
    var mgrSave = document.getElementById("ork-manager-summary-save");
    if (mgrSave) {
      mgrSave.addEventListener("click", function () {
        var ta = document.getElementById("ork-manager-summary-draft");
        manualPatch({ manager_summary: ta ? ta.value : "" }, document.getElementById("ork-manager-summary-status"));
      });
    }
    var mgrPub = document.getElementById("ork-manager-summary-publish");
    if (mgrPub) {
      mgrPub.addEventListener("click", function () {
        var ta = document.getElementById("ork-manager-summary-draft");
        manualPatch(
          { manager_summary: ta ? ta.value : "", publish_manager_summary: true },
          document.getElementById("ork-manager-summary-status"),
        );
      });
    }
    root.querySelectorAll("[data-draft-edit]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimDraftEdit = {
          kind: btn.getAttribute("data-draft-edit"),
          place: btn.getAttribute("data-draft-edit-place") || "card",
        };
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-draft-cancel-edit]").forEach(function (btn) {
      btn.addEventListener("click", function () { claimDraftEdit = null; renderClaim(data); });
    });
    root.querySelectorAll("[data-draft-decide]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var kind = btn.getAttribute("data-draft-decide");
        var mode = btn.getAttribute("data-draft-mode");
        var body = { decision: mode };
        if (mode === "edited") {
          var ta =
            document.getElementById("ork-draft-edit-text") || document.getElementById("ork-draft-card-edit-" + kind);
          body.text = ta ? ta.value : "";
        }
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/drafts/" + encodeURIComponent(kind) + "/decision", {
          method: "POST",
          body: body,
        }).then(afterAction).catch(actionErr);
      });
    });
    var sendBtn = document.getElementById("ork-comment-send");
    if (sendBtn) {
      sendBtn.addEventListener("click", function () {
        var text = document.getElementById("ork-comment-text").value.trim();
        if (!text) return;
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/comments", { method: "POST", body: { text: text } })
          .then(loadClaim)
          .catch(function (err) { document.getElementById("ork-comment-status").textContent = err.message; });
      });
    }
    root.querySelectorAll("[data-claim-pane]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var pane = btn.getAttribute("data-claim-pane");
        var url = new URL(window.location.href);
        url.searchParams.set("pane", pane);
        window.history.replaceState({}, "", url);
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-claim-section-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-claim-section-toggle") || "";
        claimSectionOpen[id] = !claimSectionOpen[id];
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-claim-detail-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-claim-detail-toggle") || "";
        claimUiFocusSelector = '[data-claim-detail-toggle="' + id + '"]';
        if (isClaimK4DesktopLayout()) {
          var wasOpen = Boolean(claimDetailOpen[id]);
          claimDetailOpen = {};
          if (!wasOpen) claimDetailOpen[id] = true;
        } else {
          claimDetailOpen[id] = !claimDetailOpen[id];
        }
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-claim-detail-collapse]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-claim-detail-collapse") || "";
        claimUiFocusSelector = '[data-claim-detail-toggle="' + id + '"]';
        claimDetailOpen[id] = false;
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-claim-timeline-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        claimTimelineMode = btn.getAttribute("data-claim-timeline-mode") || "work";
        claimTimelineExpanded = false;
        renderClaim(data);
      });
    });
    var moreBtn = root.querySelector("[data-claim-timeline-more]");
    if (moreBtn) {
      moreBtn.addEventListener("click", function () {
        claimTimelineExpanded = true;
        renderClaim(data);
      });
    }
    root.querySelectorAll("[data-timeline-text-key]").forEach(function (btn) {
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var key = btn.getAttribute("data-timeline-text-key") || "";
        claimTimelineTextExpanded[key] = !claimTimelineTextExpanded[key];
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-timeline-route-group]").forEach(function (btn) {
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var key = btn.getAttribute("data-timeline-route-group") || "";
        claimTimelineRouteGroupExpanded[key] = !claimTimelineRouteGroupExpanded[key];
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-timeline-nav]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-timeline-nav") || "";
        applyTimelineNav(data, claimTimelineNavMap[key]);
      });
    });
    root.querySelectorAll(
      ".ork-stage-scale__btn[data-stage-code], .ork-vstage__btn[data-stage-code], .ork-hstage__step[data-stage-code]",
    ).forEach(function (btn) {
      var code = btn.getAttribute("data-stage-code") || "";
      btn.addEventListener("click", function () {
        claimStagePanelUserTouched = true;
        claimStageFocusCode = code;
        if (isClaimK4DesktopLayout()) {
          if (claimStagePanelOpen !== code) {
            claimStagePanelOpen = code;
            claimStageMoreOpen = {};
          }
        } else {
          claimStagePanelOpen = claimStagePanelOpen === code ? null : code;
        }
        renderClaim(data);
      });
      btn.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape" && btn.getAttribute("aria-expanded") === "true") {
          ev.preventDefault();
          ev.stopPropagation();
          claimStagePanelUserTouched = true;
          claimStageFocusCode = code;
          claimStagePanelOpen = null;
          renderClaim(data);
          return;
        }
        if (ev.key !== "Enter" && ev.key !== " ") return;
        ev.preventDefault();
        btn.click();
      });
    });
    root.querySelectorAll("[data-stage-more]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var code = btn.getAttribute("data-stage-more") || "";
        claimUiFocusSelector = '[data-stage-more="' + code + '"]';
        if (isClaimK4DesktopLayout()) {
          var open = !claimStageMoreOpen[code];
          claimStageMoreOpen = {};
          if (open) claimStageMoreOpen[code] = true;
        } else {
          claimStageMoreOpen[code] = !claimStageMoreOpen[code];
        }
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-stage-more-close]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var code = btn.getAttribute("data-stage-more-close") || "";
        claimUiFocusSelector = code ? '[data-stage-more="' + code + '"]' : ".ork-k4-stage-more-btn";
        if (code) delete claimStageMoreOpen[code];
        else claimStageMoreOpen = {};
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-sc-all]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var code = claimStagePanelOpen;
        if (!code) return;
        claimStageChatShowAll[code] = !claimStageChatShowAll[code];
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-sc-expand]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-sc-expand") || "";
        claimStageChatMsgExpanded[id] = !claimStageChatMsgExpanded[id];
        renderClaim(data);
      });
    });
    var stageClose = root.querySelector("[data-stage-panel-close]");
    if (stageClose) {
      stageClose.addEventListener("click", function () {
        var focusCode = claimStagePanelOpen;
        claimStagePanelUserTouched = true;
        if (focusCode) claimStageFocusCode = focusCode;
        claimStagePanelOpen = null;
        renderClaim(data);
      });
    }
    root.querySelectorAll("[data-stage-panel-text]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-stage-panel-text") || "";
        claimStagePanelTextExpanded[key] = !claimStagePanelTextExpanded[key];
        renderClaim(data);
      });
    });
    root.querySelectorAll("[data-stage-nav]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var key = btn.getAttribute("data-stage-nav") || "";
        applyTimelineNav(data, claimStageNavMap[key]);
      });
    });
    if (!claimStageEscBound) {
      claimStageEscBound = true;
      document.addEventListener("keydown", function (ev) {
        if (ev.key !== "Escape" || !claimLastCardData) return;
        if (isClaimK4DesktopLayout()) {
          var anyMore = Object.keys(claimStageMoreOpen).some(function (k) { return claimStageMoreOpen[k]; });
          if (anyMore) {
            ev.preventDefault();
            claimStageMoreOpen = {};
            renderClaim(claimLastCardData);
          }
          return;
        }
        if (!claimStagePanelOpen) return;
        ev.preventDefault();
        var code = claimStagePanelOpen;
        claimStagePanelUserTouched = true;
        claimStageFocusCode = code;
        claimStagePanelOpen = null;
        renderClaim(claimLastCardData);
      });
    }
    if (claimUiFocusSelector) {
      var restoreSel = claimUiFocusSelector;
      claimUiFocusSelector = null;
      requestAnimationFrame(function () {
        var el = root.querySelector(restoreSel);
        if (el && typeof el.focus === "function") el.focus();
      });
    } else if (claimStageFocusCode) {
      var restoreCode = claimStageFocusCode;
      claimStageFocusCode = null;
      requestAnimationFrame(function () {
        var back =
          root.querySelector('.ork-hstage__step[data-stage-code="' + restoreCode + '"]') ||
          root.querySelector('.ork-vstage__btn[data-stage-code="' + restoreCode + '"]') ||
          root.querySelector('.ork-stage-scale__btn[data-stage-code="' + restoreCode + '"]');
        if (back) back.focus();
      });
    }
    if (claimTimelinePendingNav) {
      var pendingNav = claimTimelinePendingNav;
      claimTimelinePendingNav = null;
      window.setTimeout(function () { runTimelineNav(root, pendingNav); }, 0);
    }
    var srvSave = document.getElementById("ork-srv-save");
    if (srvSave) {
      srvSave.addEventListener("click", function () {
        var card = document.getElementById("ork-srv-card");
        var body = {};
        card.querySelectorAll("[data-srv-field]").forEach(function (el) {
          body["srv_" + el.getAttribute("data-srv-field")] = el.value;
        });
        document.getElementById("ork-srv-status").textContent = "Сохраняем…";
        request("/api/ork/claims/" + encodeURIComponent(c.id) + "/srv", { method: "PATCH", body: body })
          .then(function () { document.getElementById("ork-srv-status").textContent = "Сохранено."; loadClaim(); })
          .catch(function (err) { document.getElementById("ork-srv-status").textContent = err.message; });
      });
    }
    function lifecycleIds() { return { ids: [c.id] }; }
    root.querySelectorAll("[data-claim-unarchive]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        request("/api/ork/claims/unarchive", { method: "POST", body: lifecycleIds() }).then(afterAction).catch(actionErr);
      });
    });
    root.querySelectorAll("[data-claim-restore]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        request("/api/ork/claims/restore", { method: "POST", body: lifecycleIds() }).then(afterAction).catch(actionErr);
      });
    });
    function openCardLifecycleModal(kind) {
      closeMoreMenu();
      claimLifecycleModal = {
        kind: kind,
        ids: [c.id],
        rows: [{ num: c.claim_no, client: c.client_name }],
        reason: "",
        confirm: "",
      };
      renderClaim(data);
    }
    root.querySelectorAll("[data-claim-archive]").forEach(function (btn) {
      btn.addEventListener("click", function () { openCardLifecycleModal("archive"); });
    });
    root.querySelectorAll("[data-claim-delete]").forEach(function (btn) {
      btn.addEventListener("click", function () { openCardLifecycleModal("delete"); });
    });
    root.querySelectorAll("[data-claim-purge]").forEach(function (btn) {
      btn.addEventListener("click", function () { openCardLifecycleModal("purge"); });
    });
    if (claimLifecycleModal && window.OrkClaimLifecycleUi) {
      window.OrkClaimLifecycleUi.bindModal(
        root,
        function () { return claimLifecycleModal; },
        function (m) {
          claimLifecycleModal = m;
          if (!m) renderClaim(data);
        },
        function (path, body, stEl) {
          if (stEl) stEl.textContent = "Отправляем…";
          request("/api/ork/claims/" + path, { method: "POST", body: body })
            .then(function (res) {
              claimLifecycleModal = null;
              if (path === "delete" || path === "purge") {
                try { sessionStorage.setItem("orkListFlash", res.message || ""); } catch (e) { /* ignore */ }
                window.location.href = "/ork/claims";
                return;
              }
              afterAction(res);
            })
            .catch(function (err) {
              if (stEl) stEl.textContent = (err && err.message) || "Ошибка";
            });
        }
      );
    }
    bindClaimIntakeChatMedia(root, data);
  }

  function renderClaimActionForm(data, c) {
    if (!claimActionPanel) return "";
    var panel = claimActionPanel;
    var inner = "";
    if (panel === "stage") {
      inner = '<label>Новый этап<select id="ork-action-stage">' +
        (data.stages || []).map(function (s) {
          return '<option value="' + esc(s.code) + '"' + (c.stage === s.code ? " selected" : "") + ">" +
            esc(s.code) + " · " + esc(s.name) + "</option>";
        }).join("") +
        '</select></label><label>Комментарий в ход работы<input type="text" class="ork-input" id="ork-action-stage-comment" placeholder="Почему меняем этап" /></label>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-stage-submit">Сменить этап</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "assign") {
      inner = '<label>Ответственный<select id="ork-action-assign">' +
        (data.team_assignees || []).map(function (u) {
          return '<option value="' + esc(u.user_id) + '"' + (c.responsible_user_id === u.user_id ? " selected" : "") + ">" +
            esc(u.full_name) + "</option>";
        }).join("") +
        '</select></label><p class="ork-muted">Агент ведёт рекламацию по этапу. Ответственный человек получает запросы по ней в ЛК.</p>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-assign-submit">Назначить</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "approval") {
      var form = data.approval_form || {};
      var stages = form.stages || [];
      var defaultStage = form.default_stage || c.stage || "P4";
      var approvers = (form.approvers_by_stage && form.approvers_by_stage[defaultStage]) || [];
      var defaultApr = form.default_approver_user_id || (approvers[0] && approvers[0].user_id) || "";
      inner = '<label>Этап<select id="ork-action-apr-stage">' + stages.map(function (s) {
        return '<option value="' + esc(s.code) + '"' + (s.code === defaultStage ? " selected" : "") + ">" + esc(s.name) + "</option>";
      }).join("") + '</select></label><label>Кто согласует<select id="ork-action-apr-user">' +
        approvers.map(function (u) {
          return '<option value="' + esc(u.user_id) + '"' + (u.user_id === defaultApr ? " selected" : "") + ">" + esc(u.full_name) + "</option>";
        }).join("") +
        '</select></label><label>Вопрос<input type="text" class="ork-input" id="ork-action-apr-q" placeholder="Что нужно подтвердить" /></label>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-apr-submit">Запросить</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "comment") {
      var cat = c.category || "VH";
      inner = '<label>Комментарий<textarea id="ork-action-comment-text" rows="3" class="ork-textarea"></textarea></label>' +
        '<label>Категория<select id="ork-action-comment-cat">' +
        COMMENT_CATEGORY_OPTIONS.map(function (o) {
          return '<option value="' + o.code + '"' + (o.code === cat ? " selected" : "") + ">" + esc(o.label) + "</option>";
        }).join("") + '</select></label><div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-comment-submit">Добавить</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "expert") {
      inner = '<label>Эксперт<select id="ork-action-expert">' +
        (data.project_experts || []).map(function (e, i) {
          return '<option value="' + esc(e.user_id) + '"' + (i === 0 ? " selected" : "") + ">" + esc(e.label) + "</option>";
        }).join("") +
        '</select></label><label>Что нужно от эксперта<input type="text" class="ork-input" id="ork-action-expert-q" placeholder="Вопрос эксперту" /></label>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-expert-submit">Запросить эксперта</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "expert-reply") {
      inner = '<label>Комментарий<textarea id="ork-action-expert-reply" rows="3" class="ork-textarea"></textarea></label>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-expert-reply-submit">Добавить</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    } else if (panel === "compensation") {
      inner = '<label>Сумма ₽<input type="number" class="field__input" id="ork-action-comp-amount" min="0" step="0.01" placeholder="Необязательно"></label>' +
        '<label>Комментарий<textarea id="ork-action-comp-comment" rows="2" class="ork-textarea" placeholder="Необязательно"></textarea></label>' +
        '<div class="ork-action-form__btns"><button type="button" class="workspace-button workspace-button--primary" id="ork-action-comp-submit">Сохранить</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action-cancel>Отмена</button></div>';
    }
    return '<div class="ork-action-form" id="ork-action-form">' + inner + '<span class="ork-status" id="ork-action-status"></span></div>';
  }

  function formatLifecycleWhen(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function formatLifecycleDay(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString("ru-RU", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" });
  }

  function lifecycleBannerHtml(data) {
    var mode = data.lifecycle_mode;
    var b = data.lifecycle_banner;
    if (!mode || mode === "active" || !b) return "";
    var when = formatLifecycleWhen(b.at);
    var who = b.by ? " · " + b.by : "";
    var reason = b.reason ? " · " + b.reason : "";
    if (mode === "archived") {
      return '<section class="ork-claim-card ork-claim-card--accent"><p class="ork-lifecycle-note">' +
        "<strong>Рекламация в архиве:</strong> с " + esc(when) + esc(who) + esc(reason) +
        ".<br>Не участвует в сроках, дашборде и напоминаниях, агенты по ней не работают. Данные только для просмотра.</p></section>";
    }
    var purge = b.at ? new Date(b.at).getTime() + 30 * 86400000 : null;
    var purgeTxt = purge ? formatLifecycleDay(new Date(purge).toISOString()) : "";
    return '<section class="ork-claim-card ork-claim-card--accent ork-claim-card--danger"><p class="ork-lifecycle-note">' +
      "<strong>Рекламация удалена:</strong> с " + esc(when) + esc(who) + esc(reason) +
      ".<br>Сотрудники её не видят, агенты по ней не работают. Удалится окончательно " + esc(purgeTxt) +
      ". До этой даты администратор может восстановить её на вкладке «Архив».</p></section>";
  }

  function claimMoreMenuItems(data, c, mine, mobile) {
    var canEdit = data.canEditClaimActions;
    var canArchive = data.canArchiveClaimActions;
    var lifecycle = data.lifecycle_mode || "active";
    var closed = Boolean(c.closed_at);
    var ml = data.manual_lead || {};
    var items = "";
    if (lifecycle === "deleted" && data.canManageDeletedClaims) {
      return '<button type="button" role="menuitem" class="ork-menu-danger" data-claim-purge>Удалить навсегда</button>';
    }
    if (lifecycle === "archived" && canArchive) {
      return '<button type="button" role="menuitem" class="ork-menu-danger" data-claim-delete>Удалить</button>';
    }
    if (!canEdit || closed) return "";
    items += '<button type="button" role="menuitem" data-claim-action="stage">Сменить этап</button>';
    items += '<button type="button" role="menuitem" data-claim-action="assign">Назначить</button>' +
      '<button type="button" role="menuitem" data-claim-action="approval">Запросить согласование</button>' +
      '<button type="button" role="menuitem" data-claim-action="comment">Комментарий</button>' +
      '<button type="button" role="menuitem" data-claim-action="expert">Запросить эксперта</button>';
    if (ml.can_take && !ml.failure_agent_lead) {
      items += '<button type="button" role="menuitem" data-claim-take-manual>Взять в работу</button>';
    }
    if (ml.can_release) {
      items += '<button type="button" role="menuitem" data-claim-release-manual>Вернуть агенту</button>';
    }
    if (data.compensation_action && data.compensation_action.available) {
      items += '<button type="button" role="menuitem" data-claim-action="compensation">Отметить возмещение</button>';
    }
    if (canArchive) {
      items += '<span class="ork-menu-sep" role="separator"></span>' +
        '<button type="button" role="menuitem" data-claim-archive>В архив</button>' +
        '<button type="button" role="menuitem" class="ork-menu-danger" data-claim-delete>Удалить</button>';
    }
    return items;
  }

  function renderClaimActionBar(data, c, mine, mobile) {
    var canEdit = data.canEditClaimActions;
    var canArchive = data.canArchiveClaimActions;
    var isExpert = data.isExpertViewer;
    var lifecycle = data.lifecycle_mode || "active";
    var closed = Boolean(c.closed_at);
    var needs = needYouRequiresAction(data, mine);
    var expertTurn = expertTurnForViewerFromData(data);
    function moreMenuHtml() {
      var menu = claimMoreMenuItems(data, c, mine, mobile);
      if (!menu) return "";
      return '<div class="ork-menu-wrap"><button type="button" class="workspace-button workspace-button--secondary ork-more-menu-btn" id="ork-more-menu-btn" aria-expanded="false" aria-haspopup="true"><span>Ещё</span>' +
        claimIco("chevron-down", 16) +
        "</button>" +
        '<div class="ork-dropdown clients-hidden" id="ork-more-menu" role="menu">' + menu + "</div></div>";
    }
    function wrapActions(inner) {
      return inner ? '<div class="ork-claim-actions">' + inner + "</div>" : "";
    }
    function commentBtnHtml() {
      if (expertTurn) return "";
      if (isExpert || data.canComment) {
        return '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action="comment">Комментарий</button>';
      }
      return "";
    }
    if (mobile) {
      var more = moreMenuHtml();
      if (more) {
        return wrapActions(more);
      }
      var commentBtn = commentBtnHtml();
      if (commentBtn) {
        return wrapActions(commentBtn);
      }
      return "";
    }
    if (lifecycle === "deleted" && data.canManageDeletedClaims) {
      return '<div class="ork-claim-actions"><button type="button" class="workspace-button workspace-button--primary" data-claim-restore>Восстановить</button>' + moreMenuHtml() + "</div>";
    }
    if (lifecycle === "archived" && canArchive) {
      return '<div class="ork-claim-actions"><button type="button" class="workspace-button workspace-button--primary" data-claim-unarchive>Вернуть из архива</button>' + moreMenuHtml() + "</div>";
    }
    if (!canEdit && !isExpert && !data.canComment) return "";
    var actions = "";
    if (canEdit && !closed) {
      actions += moreMenuHtml();
    } else if (isExpert || data.canComment) {
      if (!expertTurn) {
        actions += '<button type="button" class="workspace-button workspace-button--secondary" data-claim-action="comment">Комментарий</button>';
      }
    }
    return actions ? '<div class="ork-claim-actions">' + actions + "</div>" : "";
  }

  function renderClaimMetaStrip(data, c) {
    var contact = [];
    if (!data.isExpertViewer && c.client_inn) contact.push("ИНН " + c.client_inn);
    if (!data.isExpertViewer && c.client_phone) contact.push(c.client_phone);
    var titles = agentTitleMap(data, c);
    var b24Task = c.b24_task_id
      ? '<a class="ork-claim-link-strong" href="' + esc(c.b24_url || "#") + '" target="_blank" rel="noopener noreferrer">Задача Б24 №' + esc(c.b24_task_id) + " ↗</a>"
      : (c.b24_url ? '<a class="ork-claim-link-strong" href="' + esc(c.b24_url) + '" target="_blank" rel="noopener noreferrer">Битрикс24 ↗</a>' : "");
    return '<div class="ork-claim-head__row ork-claim-head__row--meta" id="ork-claim-meta-strip">' +
      "<span>Менеджер: " + esc(c.manager_name || "—") + "</span>" +
      "<span>Отв.: " + esc(resolveAgentDisplayName(c.responsible_name || c.agent_title, titles) || "—") + "</span>" +
      (contact.length ? "<span>" + esc(contact.join(" · ")) + "</span>" : "") + b24Task + "</div>";
  }

  function renderClaimDetailsKv(data, c, badges, includeFlags) {
    var ml = data.manual_lead || {};
    var lc = data.lifecycle_mode || "active";
    var hideDue = lc === "archived" || lc === "deleted";
    var closed = Boolean(c.closed_at);
    var dueVal = c.sla_due_at ? String(c.sla_due_at).slice(0, 10) : "";
    function dlRow(label, valueHtml) {
      return "<div><dt>" + esc(label) + "</dt><dd>" + valueHtml + "</dd></div>";
    }
    var rows = "";
    if (includeFlags && badges) {
      var flags = renderClaimFlags(badges);
      var repeatLinks = (c.repeat_of || []).map(function (id) {
        return '<a class="pc-link" href="/ork/claims/' + esc(id) + '">№' + esc(id) + "</a>";
      }).join(" ");
      if (flags || repeatLinks) {
        rows += dlRow("Метки", (flags || "") + (repeatLinks ? (flags ? " " : "") + repeatLinks : ""));
      }
    }
    var dir = ml.can_edit_fields
      ? '<select class="field__input" id="ork-manual-biz" data-manual-field="business_line">' +
        MANUAL_BIZ_OPTIONS.map(function (o) {
          var sel = (ml.direction_label && ml.direction_label.toLowerCase().indexOf(o.label.toLowerCase().slice(0, 3)) >= 0) ? " selected" : "";
          return '<option value="' + esc(o.code) + '"' + sel + ">" + esc(o.label) + "</option>";
        }).join("") + "</select>"
      : esc(ml.direction_label || "—");
    var status = ml.can_edit_fields
      ? '<input class="field__input" id="ork-manual-status" data-manual-field="status_label" value="' + esc(ml.status_label || "") + '">'
      : esc(ml.status_label || "—");
    var due = ml.can_edit_fields
      ? '<input class="field__input" type="date" id="ork-manual-due" data-manual-field="due_at" value="' + esc(dueVal) + '">'
      : esc(dueVal ? fmtDayShort(dueVal) : "—");
    var resp = esc(c.responsible_name || "—");
    if (ml.can_edit_fields && (data.team_assignees || []).length) {
      resp = '<select class="field__input" id="ork-manual-resp" data-manual-field="responsible_user_id">' +
        (data.team_assignees || []).map(function (u) {
          return '<option value="' + esc(u.user_id) + '"' + (c.responsible_user_id === u.user_id ? " selected" : "") + ">" + esc(u.full_name) + "</option>";
        }).join("") + "</select>";
    }
    rows += dlRow("Менеджер", esc(c.manager_name || "—"));
    rows += dlRow("Ответственный", resp);
    if (!data.isExpertViewer && c.client_inn) rows += dlRow("ИНН", esc(c.client_inn));
    if (!data.isExpertViewer && c.client_phone) rows += dlRow("Телефон", esc(c.client_phone));
    var b24 = c.b24_task_id
      ? '<a class="ork-claim-link-strong" href="' + esc(c.b24_url || "#") + '" target="_blank" rel="noopener noreferrer">№' + esc(c.b24_task_id) + " ↗</a>"
      : "—";
    rows += dlRow("Задача Б24", b24);
    if (ml) {
      rows += dlRow("Направление", dir);
      rows += dlRow("Статус", status);
      if (!hideDue) rows += dlRow("Срок", due);
    }
    rows += dlRow("Принята", esc(c.appeal_created_at ? fmtDayShort(c.appeal_created_at) : "—"));
    if (data.isExpertViewer && !c.client_inn && !c.client_phone) {
      rows += dlRow("Контакты", '<span class="ork-muted">скрыты для вашей роли</span>');
    }
    return rows;
  }

  function renderClaimDetailsSection(data, c, badges) {
    if (data.card_mode === "manager_only") return "";
    var mobile = isClaimMobileLayout();
    var ml = data.manual_lead || {};
    var defaultOpen = Boolean(ml.can_edit_fields);
    var open = claimDetailsExpanded === null ? defaultOpen : claimDetailsExpanded;
    var includeFlags = mobile;
    return (
      '<section class="ork-claim-card ork-claim-details' + (open ? " ork-claim-details--open" : "") + '" id="ork-manual-lead-card">' +
      '<button type="button" class="ork-claim-details__toggle" data-claim-details-toggle aria-expanded="' + (open ? "true" : "false") + '">' +
      '<span class="ork-claim-details__toggle-label">Сведения</span>' +
      '<span class="ork-claim-details__chev" aria-hidden="true"></span></button>' +
      '<dl class="ork-claim-details__dl' + (open ? "" : " clients-hidden") + '">' + renderClaimDetailsKv(data, c, badges, includeFlags) + "</dl>" +
      '<p class="ork-status ork-manual-lead-status" id="ork-manual-lead-status" role="status"></p>' +
      "</section>"
    );
  }

  function renderClaimHead(data, c, badges, mine) {
    var mobile = isClaimMobileLayout();
    var backHref = "/ork/claims" + (window.location.search || "");
    var commentOnlyRow = mobile && isMobileClaimHeadCommentOnlyRow(data, c, mine);
    var stateHtml = claimDueHeadHtml(c.sla_due_at, c.sla, data.lifecycle_mode, Boolean(c.closed_at), {
      compact: commentOnlyRow,
      plain: true,
    });
    var flags = mobile ? "" : renderClaimFlags(badges);
    if (mobile) {
      return (
        '<header class="ork-claim-head ork-claim-head--mobile">' +
        '<div class="ork-claim-head__row ork-claim-head__row--mobile' +
        (commentOnlyRow ? " ork-claim-head__row--mobile-comment" : "") +
        '">' +
        '<a class="ork-claim-back-btn" href="' +
        esc(backHref) +
        '" aria-label="Все рекламации" title="Все рекламации">' +
        claimIco("arrow-left", 20) +
        "</a>" +
        '<span class="ork-claim-head__mobile-state">' + stateHtml + "</span>" +
        renderClaimActionBar(data, c, mine || [], true) +
        "</div></header>"
      );
    }
    return (
      '<header class="ork-claim-head">' +
      '<div class="ork-claim-head__row ork-claim-head__row--top">' +
      '<div class="ork-claim-head__top-left">' +
      '<a class="ork-claim-back-link" href="' +
      esc(backHref) +
      '">' +
      claimIco("arrow-left", 16) +
      "<span>Все рекламации</span></a>" +
      stateHtml + flags + "</div>" +
      renderClaimActionBar(data, c, mine || [], false) +
      "</div></header>"
    );
  }

  function renderClaimSectionInner(id, data, c, mine, agentWorkHtml) {
    agentWorkHtml = agentWorkHtml || "";
    if (id === "intake" && window.OrkClaimIntakeUi) {
      return window.OrkClaimIntakeUi.renderIntakeSection(data, esc);
    }
    if (id === "chat" && window.OrkClaimChatUi) {
      data.chat_messages = data.chat_messages || [];
      data.chat_responder = data.chat_responder || {};
      return window.OrkClaimChatUi.renderChatSection(data, esc);
    }
    if (id === "agents") return agentWorkHtml || '<p class="ork-muted">Нет данных агентов.</p>';
    if (id === "drafts") return renderDraftsSection(data);
    if (id === "approvals") return renderApprovalsSection(data);
    if (id === "timeline") {
      var head =
        agentWorkHtml
          ? '<div class="ork-detail-agents"><h3 class="ork-detail-subhead">Работа агентов</h3>' + agentWorkHtml + "</div>"
          : "";
      return head + renderTimelineSection(data, c);
    }
    if (id === "analysis") return renderAnalysisPane(data, c);
    if (id === "documents") {
      return (
        '<div class="ork-claim-cols"><div class="ork-claim-pane">' +
        renderAppealKv(c) +
        '</div><div class="ork-claim-pane">' +
        renderClaimAttachmentsBlock(data, c) +
        renderSrvSection(data, c) +
        "</div></div>"
      );
    }
    if (id === "meta") {
      return (
        '<dl class="ork-claim-details__dl">' +
        renderClaimDetailsKv(data, c, data.claim_badges, isClaimMobileLayout()) +
        '</dl><p class="ork-status ork-manual-lead-status" id="ork-manual-lead-status" role="status"></p>'
      );
    }
    if (id === "expert") return renderExpertRequestCard(data);
    return "";
  }

  function renderK3StageStepBody(data, c, mine, step, bucket, pres, summary) {
    var scUi = window.OrkClaimStageChatUi;
    var stUi = window.OrkClaimStageUi;
    if (!step) return "";
    var code = step.code;
    if (step.state !== "done" && step.state !== "current") {
      var future = "";
      if (stUi && step.kind === "branch" && step.branch && step.branch.variant === "none" && step.state === "done") {
        future = '<p class="ork-muted">Ветка не понадобилась: решение принято без неё.</p>';
      }
      var desc = stUi && stUi.STAGE_DESCRIPTIONS ? stUi.STAGE_DESCRIPTIONS[code] || "" : "";
      var moreOpen = Boolean(claimStageMoreOpen[code]);
      var panel = renderStagePanel(data, c, step);
      return (
        future +
        '<h3 class="ork-sc-heading">Что будет</h3><p class="ork-vstage__desc">' +
        esc(desc) +
        '</p><button type="button" class="ork-vstage__more-btn" data-stage-more="' +
        esc(code) +
        '" aria-expanded="' +
        (moreOpen ? "true" : "false") +
        '">Подробнее об этапе' + claimIco("chevron-down", 16) + "</button>" +
        '<div class="ork-vstage__more-panel' +
        (moreOpen ? "" : " clients-hidden") +
        '" id="ork-stage-more-' +
        esc(code) +
        '">' +
        panel +
        "</div>"
      );
    }
    var chatPart = "";
    if (scUi) {
      if (claimChatLoadFailed && claimChatLoadedFor !== c.id) {
        chatPart =
          '<p class="ork-muted">Не удалось загрузить переписку.</p>' +
          '<button type="button" class="workspace-button workspace-button--secondary" data-stage-chat-retry>Повторить</button>';
      } else if (claimChatLoadedFor !== c.id && !(data.chat_messages && data.chat_messages.length)) {
        chatPart = '<p class="ork-muted">Загружаем переписку…</p>';
      } else {
        chatPart = scUi.renderStageChatList(bucket, {
          esc: escDisp,
          formatStamp: function (iso) {
            return fmtTimeShort(iso) || "";
          },
          limit: 3,
          showAll: Boolean(claimStageChatShowAll[code]),
          expandedIds: claimStageChatMsgExpanded,
          stepState: step.state,
        });
        if (scUi.canWriteOnStep(step, data.chat)) {
          var draftVal = (claimUiDraftState.stageChatDrafts && claimUiDraftState.stageChatDrafts[code]) || "";
          chatPart +=
            '<div class="ork-sc-compose">' +
            '<textarea class="ork-textarea ork-sc-input" id="ork-stage-chat-input" data-testid="ork-stage-chat-input" rows="1" placeholder="Написать агенту">' +
            esc(draftVal) +
            "</textarea>" +
            '<button type="button" class="ork-sc-send" data-testid="ork-stage-chat-send" aria-label="Отправить">' +
            claimIco("arrow-up", 20) +
            "</button></div>" +
            '<p class="ork-sc-compose-hint">Сообщение увидят все участники рекламации. Отвечает ' +
            esc((data.chat_responder && data.chat_responder.title) || "агент") +
            ".</p>";
        } else if (step.state === "current" && data.chat && data.chat.cannot_write_reason) {
          chatPart +=
            '<p class="ork-muted">' + esc(formatClaimChatCannotWrite(data.chat.cannot_write_reason)) + "</p>";
        }
        chatPart += scUi.renderStageChatFullLink
          ? scUi.renderStageChatFullLink(c.id, escDisp)
          : '<a class="ork-sc-full" href="/ork/chats?claim=' + esc(c.id) + '">Весь чат</a>';
      }
    }
    var moreOpenCur = Boolean(claimStageMoreOpen[code]);
    var panelCur = renderStagePanel(data, c, step);
    var mobileChat = isClaimMobileLayout();
    if (mobileChat && chatPart) {
      chatPart = '<div class="ork-vstage-chat-well">' + chatPart + "</div>";
    }
    return (
      '<h3 class="ork-sc-heading">Чат по этапу</h3>' +
      chatPart +
      '<button type="button" class="ork-vstage__more-btn" data-stage-more="' +
      esc(code) +
      '" aria-expanded="' +
      (moreOpenCur ? "true" : "false") +
      '">Подробнее об этапе' + claimIco("chevron-down", 16) + "</button>" +
      '<div class="ork-vstage__more-panel' +
      (moreOpenCur ? "" : " clients-hidden") +
      '" id="ork-stage-more-' +
      esc(code) +
      '">' +
      panelCur +
      "</div>"
    );
  }

  function buildK3StageChatBuckets(data, scale) {
    var scUi = window.OrkClaimStageChatUi;
    if (!scUi || !scale || !scale.length) return {};
    var chatMeta = data.chat || {};
    return scUi.groupByScaleStep({
      scale: scale,
      history: data.stage_history || [],
      chat: {
        messages: data.chat_messages || [],
        feed: chatMeta.feed || [],
        stages: chatMeta.stages || [],
        can_write: chatMeta.can_write,
        cannot_write_reason: chatMeta.cannot_write_reason,
      },
      viewerName: "Вы",
    });
  }

  function renderK3StagesBlock(data, c, mine) {
    var k3 = window.OrkClaimK3StagesUi;
    var scUi = window.OrkClaimStageChatUi;
    var ui = window.OrkClaimNowUi;
    var scale = data.stage_scale;
    if (!k3 || !scale || !scale.length) return renderStageScale(scale, data, c);
    var presInput = buildNowPresentationInput(data, c, mine);
    var pres = ui ? ui.resolveNowPresentation(presInput) : {};
    var summary = ui
      ? ui.buildNowSummary(presInput, pres, { answerSelf: claimAqAnswerSelf, detailLines: buildNowDetailLines(data, c, pres, isClaimMobileLayout()) })
      : {};
    var buckets = buildK3StageChatBuckets(data, scale);
    if (claimStagePanelInitedFor !== c.id) {
      claimStagePanelInitedFor = c.id;
      claimStagePanelUserTouched = false;
      if (c.closed_at) {
        claimStagePanelOpen = null;
      } else if (scUi) {
        claimStagePanelOpen = scUi.defaultStepCode(scale);
      } else {
        claimStagePanelOpen = null;
      }
    } else if (!c.closed_at && !claimStagePanelUserTouched && claimStagePanelOpen === null && scUi) {
      claimStagePanelOpen = scUi.defaultStepCode(scale);
    }
    var bodies = {};
    scale.forEach(function (step) {
      if (claimStagePanelOpen === step.code) {
        bodies[step.code] = renderK3StageStepBody(data, c, mine, step, buckets[step.code] || [], pres, summary);
      }
    });
    return k3.renderVerticalStages(
      {
        scale: scale,
        openStepCode: claimStagePanelOpen,
        history: data.stage_history,
        chatBuckets: buckets,
        pres: pres,
        summary: summary,
        stepBodyHtml: bodies,
        claimClosed: Boolean(c.closed_at),
        approvals: data.approvals || [],
      },
      escDisp,
    );
  }

  function renderK3DetailsBlock(data, c, mine) {
    var dui = window.OrkClaimDetailsUi;
    if (!dui) return renderClaimSectionsBody(data, c, mine);
    var pane = claimPaneFromUrl();
    if (pane === "analysis") claimDetailOpen.analysis = true;
    if (pane === "docs") claimDetailOpen.documents = true;
    var agentWorkHtml = renderAgentWorkBlock(data);
    var lkAttachCount = (data.claim_attachments || []).filter(function (a) {
      return a && a.source === "lk";
    }).length;
    var mediaCount = lkAttachCount + (((c.fields && c.fields.media) || []).length);
    var rows = dui.buildDetailRows({
      intake: data.intake,
      chat: data.chat,
      agent_work: data.agent_work,
      approvals: data.approvals,
      events: data.events,
      mediaCount: mediaCount,
      b24FilesInTask: Boolean(data.b24_files_in_task),
      claim: c,
      openExpertRequest: data.open_expert_request,
      enriched_drafts: data.enriched_drafts,
      hasApprovals: data.can_view_approval_route || (data.approvals && data.approvals.length),
      hasAgentWork: Boolean(agentWorkHtml),
      viewerUserId: window.__orkViewerUserId,
      mineApprovalsCount: (mine || []).filter(function (a) { return a.mine; }).length,
    });
    var panels = {};
    rows.forEach(function (row) {
      if (row.link) return;
      panels[row.id] = renderClaimSectionInner(row.id, data, c, mine, row.id === "timeline" ? agentWorkHtml : "");
    });
    if (isClaimK4DesktopLayout() && dui.renderDetailsTilesCard) {
      return dui.renderDetailsTilesCard(rows, escDisp, { openMap: claimDetailOpen, claimId: c.id, panelHtml: panels });
    }
    return dui.renderDetailsCard(rows, escDisp, { openMap: claimDetailOpen, claimId: c.id, panelHtml: panels });
  }

  function renderClaimSectionsBody(data, c, mine) {
    var sui = window.OrkClaimSectionsUi;
    var pane = claimPaneFromUrl();
    if (pane === "analysis") claimSectionOpen.analysis = true;
    if (pane === "docs") claimSectionOpen.documents = true;
    if (pane === "chat") claimSectionOpen.chat = true;
    var mv = data.manager_view || {};
    var agentWorkHtml = renderAgentWorkBlock(data);
    var draftsInner = renderDraftsSection(data);
    var approvalsInner = renderApprovalsSection(data);
    var hasDrafts = (data.enriched_drafts || []).length > 0;
    var lkAttachCountLegacy = (data.claim_attachments || []).filter(function (a) {
      return a && a.source === "lk";
    }).length;
    var sections = sui
      ? sui.defaultSections({
          intake: data.intake,
          chat: data.chat,
          agent_work: data.agent_work,
          approvals: data.approvals,
          events: data.events,
          mediaCount: lkAttachCountLegacy + (((c.fields && c.fields.media) || []).length),
          b24FilesInTask: Boolean(data.b24_files_in_task),
          claim: c,
          hasExpert: Boolean(data.open_expert_request),
          hasDrafts: hasDrafts,
          hasApprovals: data.can_view_approval_route || (data.approvals && data.approvals.length),
          hasAgentWork: Boolean(agentWorkHtml),
        })
      : [];
    function sectionPanel(id, inner, extraId) {
      return '<div class="ork-claim-section__panel" id="' + esc(extraId || "ork-section-" + id) + '">' + inner + "</div>";
    }
    function innerFor(id) {
      return renderClaimSectionInner(id, data, c, mine, agentWorkHtml);
    }
    return (
      '<div class="ork-claim-sections">' +
      sections
        .map(function (sec) {
          var open = Boolean(claimSectionOpen[sec.id]);
          return (
            '<section class="ork-claim-section' +
            (open ? " ork-claim-section--open" : "") +
            '" data-claim-section="' +
            esc(sec.id) +
            '"><button type="button" class="ork-claim-section__head" data-claim-section-toggle="' +
            esc(sec.id) +
            '" aria-expanded="' +
            (open ? "true" : "false") +
            '"><span class="ork-claim-section__title">' +
            esc(sec.title) +
            '</span><span class="ork-claim-section__chev" aria-hidden="true"></span></button>' +
            '<div class="ork-claim-section__body' +
            (open ? "" : " clients-hidden") +
            '">' +
            sectionPanel(sec.id, innerFor(sec.id), sec.id === "timeline" ? "ork-timeline-card" : sec.id === "approvals" ? "ork-claim-approvals" : sec.id === "agents" ? "ork-agent-work-card" : "") +
            (sec.id === "timeline" ? managerViewCard(mv, data) : "") +
            "</div></section>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderClaim(data) {
  applyChatCacheToClaimData(data);
    var root = document.getElementById("ork-claim");
    ensureClaimLayoutListener();
    var uiSnap = root && data.claim && claimLastCardData && claimLastCardData.claim && claimLastCardData.claim.id === data.claim.id
      ? captureClaimUiState(root)
      : null;
    var mv = data.manager_view || {};
    if (data.card_mode === "manager_only") {
      var mc = data.claim || {};
      var sub = [mc.category_label, mc.type_label].filter(Boolean).join(" · ");
      var mgrTitle =
        window.OrkClaimNowUi && window.OrkClaimNowUi.formatClaimPageTitle
          ? esc(window.OrkClaimNowUi.formatClaimPageTitle(mc.claim_no, mc.client_name))
          : "№" + esc(mc.claim_no) + (String(mc.client_name || "").trim() ? " · " + esc(mc.client_name) : "");
      var mgrAgentWork = renderAgentWorkBlock(data);
      root.innerHTML =
        '<header class="ork-claim-head ork-claim-head--compact"><h1 class="clients-page-title">' +
        mgrTitle + "</h1>" +
        (sub ? '<p class="ork-muted">' + esc(sub) + "</p>" : "") +
        "</header>" +
        '<div class="ork-claim-layout ork-claim-layout--manager">' +
        renderAppealCard(mc) +
        (mgrAgentWork || "") +
        managerViewCard(mv, data) +
        "</div>";
      bindClaimAgentWorkInteractions(root);
      bindOrkTextLinkStop(root);
      return;
    }
    var c = data.claim;
    if (claimTimelineUiClaimId !== c.id) {
      claimTimelineUiClaimId = c.id;
      stopClaimChatPoll();
      claimChatAfterId = 0;
      claimChatLoadedFor = null;
      claimChatCache = { claimId: null, messages: [], afterId: 0, responder: null, responderKey: null };
      claimUiDraftState = { claimId: null, chatDraft: "", intakeEdits: [], stageChatDrafts: {} };
      claimUploadFeedback = { attach: "", intakeKey: "", message: "", isError: false };
      claimAttachmentsCache = { claimId: null, items: [] };
      claimTimelineTextExpanded = {};
      claimTimelineRouteGroupExpanded = {};
      claimStagePanelOpen = null;
      claimStagePanelInitedFor = null;
      claimStagePanelUserTouched = false;
      claimStageChatFocusPending = false;
      claimStagePanelTextExpanded = {};
      claimNowMoreExpanded = false;
      claimNowMoreCollapsed = false;
      claimNowTextExpanded = {};
      claimAgentWorkTextExpanded = {};
      resetClaimAqUi();
      claimAqAnswerSelf = false;
      claimAqAssigneesCache = null;
      claimDetailsExpanded = null;
      claimSectionOpen = {};
      claimDetailOpen = {};
      claimStageChatShowAll = {};
      claimStageChatMsgExpanded = {};
      claimStageChatScrollPinned = true;
      claimStageMoreOpen = {};
      claimChatLoadFailed = false;
      claimHandoffUi = window.OrkClaimHandoffUi ? window.OrkClaimHandoffUi.initialState() : { step: "idle" };
      claimHandoffAssigneesCache = null;
      claimStageRoutePicker = null;
      claimStageRouteRowFeedback = null;
    }
    claimLastCardData = data;
    var mine = (data.approvals || []).filter(function (a) { return a.mine; });
    var showFull = data.card_mode !== "approver";
    var pane = showFull ? claimPaneFromUrl() : "work";
    var testBanner = c.effective_test_mode
      ? '<div class="ork-test-banner">ТЕСТ · решения уходят агенту, но он не пишет в Б24, клиентам и фабрике</div>'
      : "";
    var clientTitle = c.client_display_name || c.client_name || "Клиент не указан";
    var titleText =
      window.OrkClaimNowUi && window.OrkClaimNowUi.formatClaimPageTitle
        ? window.OrkClaimNowUi.formatClaimPageTitle(c.claim_no, clientTitle)
        : "№" + c.claim_no + " · " + clientTitle;
    var b24Sub = c.b24_task_subtitle ? "Задача Битрикс24: " + c.b24_task_subtitle : "";
    var titleBlock =
      '<h1 class="clients-page-title ork-claim-page-title">' + esc(titleText) + "</h1>" +
      (b24Sub ? '<p class="ork-claim-page-sub">' + esc(b24Sub) + "</p>" : "") +
      (claimSubtitleLine(c) ? '<p class="ork-claim-page-sub">' + esc(claimSubtitleLine(c)) + "</p>" : "");
    if (data.agent_link) renderManualLeadLinkBanner(data.agent_link);
    var mobileLayout = isClaimMobileLayout();
    var headShell =
      '<div class="ork-claim-shell-card ork-claim-shell-card--head">' +
      renderClaimHead(data, c, data.claim_badges, mine) +
      renderSrvPaymentBanner(data.payment_hint, data.payment_hint_text, mobileLayout) +
      renderManualFailureBanner(data, c, mine) +
      "</div>";
    var actionCard = claimActionPanel
      ? '<div class="ork-claim-shell-card ork-claim-action-card"><h2 class="ork-h2">' +
        esc(CLAIM_ACTION_TITLES[claimActionPanel] || "Действие") +
        "</h2>" +
        renderClaimActionForm(data, c) +
        "</div>"
      : "";
    var k4Desktop = showFull && isClaimK4DesktopLayout();
    var nowBlock = k4Desktop ? "" : renderNowBlock(data, c, mine);
    var k4Block = k4Desktop ? renderK4DesktopBlock(data, c, mine) : "";
    var scaleShell = showFull && !k4Desktop ? renderK3StagesBlock(data, c, mine) : "";
    var detailsBlock = showFull && !k4Desktop ? renderK3DetailsBlock(data, c, mine) : "";
    var body = "";
    if (!showFull) {
      body = '<div class="ork-claim-layout ork-claim-layout--manager">' + managerViewCard(mv, data) + "</div>";
    }
    var agentWorkBelowNow = !showFull ? renderAgentWorkBlock(data) : "";
    var lcModal = claimLifecycleModal && window.OrkClaimLifecycleUi
      ? window.OrkClaimLifecycleUi.renderModalHtml(esc, claimLifecycleModal, meCache)
      : "";
    root.classList.add("ork-claim-root");
    root.classList.toggle("ork-claim-root--mobile", mobileLayout);
    root.classList.toggle("ork-claim-root--k4", k4Desktop);
    document.body.classList.toggle("ork-claim-page--mobile", mobileLayout);
    document.body.classList.toggle("ork-claim-page--k4", k4Desktop);
    root.innerHTML =
      renderClaimFlash() + testBanner + titleBlock + headShell + actionCard + nowBlock +
      agentWorkBelowNow + k4Block + scaleShell + detailsBlock + body + lcModal;
    bindClaimInteractions(root, data, mine);
    bindOrkTextLinkStop(root);
    applyClaimUiDraftState(root);
    bindClaimUiDraftInputs(root);
    restoreClaimUiState(root, uiSnap);
    fitK4SummaryWhoNames(root);
    requestAnimationFrame(function () {
      syncVstageVerticalSpine(root);
    });
    if (claimPaneFromUrl() === "chat") {
      var stageChat = root.querySelector('[data-testid="ork-stage-chat-input"], [data-testid="ork-stage-chat"]');
      if (stageChat) stageChat.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    if (root.querySelector(".ork-decision")) {
      bindDecisions(root, function () { setTimeout(loadClaim, 800); });
    }
    scrollStageScaleToCurrent(root);
    function restoreStageChatFocusFromSnap(snap) {
      if (!snap || !snap.stageChatFocus || snap.stageChatFocus.code !== claimStagePanelOpen) {
        if (claimStageChatFocusPending) {
          claimStageChatFocusPending = false;
          requestAnimationFrame(function () {
            var chatInp = root.querySelector('[data-testid="ork-stage-chat-input"]');
            if (chatInp && "focus" in chatInp) chatInp.focus();
          });
        }
        return;
      }
      claimStageChatFocusPending = false;
      requestAnimationFrame(function () {
        var chatInp = root.querySelector('[data-testid="ork-stage-chat-input"]');
        if (!chatInp || !("focus" in chatInp)) return;
        chatInp.focus();
        var start = snap.stageChatFocus.start;
        var end = snap.stageChatFocus.end;
        if (typeof start === "number" && typeof end === "number" && "setSelectionRange" in chatInp) {
          try {
            chatInp.setSelectionRange(start, end);
          } catch (_e) { /* ignore */ }
        }
      });
    }
    restoreStageChatFocusFromSnap(uiSnap);
    bindK4StageChatScroll(root);
    requestAnimationFrame(function () {
      var wrap = k4StageChatWrap(root);
      if (uiSnap && uiSnap.stageChatScroll && uiSnap.stageChatScroll.pinned === false && wrap) {
        wrap.scrollTop = uiSnap.stageChatScroll.top;
        claimStageChatScrollPinned = false;
      } else {
        scrollK4StageChatToEnd(root);
      }
      syncStageChatScrollFade(wrap);
    });
  }

  function loadClaim() {
    var id = decodeURIComponent(window.location.pathname.split("/").pop() || "");
    return request("/api/ork/claims/" + encodeURIComponent(id))
      .then(function (data) {
        document.title = "Претензия №" + data.claim.claim_no + " | Тандор";
        return request("/api/ork/claims/" + encodeURIComponent(id) + "/attachments")
          .then(function (att) {
            data.claim_attachments = (att && att.items) || [];
            data.b24_files_in_task = Boolean(att && att.b24_files_in_task);
            return data;
          })
          .catch(function () {
            data.claim_attachments = [];
            data.b24_files_in_task = false;
            return data;
          });
      })
      .then(function (data) {
        applyChatCacheToClaimData(data);
        function showClaimUi() {
          renderClaim(data);
          stateEl.classList.add("clients-hidden");
          appEl.classList.remove("clients-hidden");
        }
        if (data.can_view_approval_route && (claimApprovalsTab === "path" || claimStagePanelOpen)) {
          return request("/api/ork/claims/" + encodeURIComponent(id) + "/approval-route").then(function (r) {
            claimApprovalRouteCache = r;
            showClaimUi();
          });
        }
        showClaimUi();
      })
      .catch(handleLoadError);
  }

  function handleLoadError(err) {
    if (err && err.status === 403) {
      return showState(
        "Недоступно для вашей роли",
        "Раздел «ОРК» видят сотрудники ОРК, администратор и директор.",
      );
    }
    if (err && err.status === 404 && err.code === "claim_deleted") return showState("Рекламация удалена", "");
    if (err && err.status === 404) return showState("Не найдено", "Претензия не найдена или недоступна.");
    showState("Ошибка", (err && err.message) || "Повторите попытку позже.");
  }

  shell.ensureAuthenticated(function (user, reason) {
    window.__orkViewerUserId = user && user.id ? user.id : null;
    shell.mountShell("ork", { showClients: Boolean(user && shell.canReadClients(user)) });
    if (reason) return showState("Ошибка доступа", "Повторите попытку позже.");
    if (view === "claim" || pageFromPath() === "claim") loadClaim();
    else loadHub();
  });
})();
