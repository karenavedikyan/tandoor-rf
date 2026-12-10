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
  var CATEGORY_LABELS = { VH: "ВХ", MK: "МК", HW: "фурнитура", NP: "НП" };
  var TYPE_LABELS = { defect: "брак", mechanical: "механика", unclear: "неясно" };

  function esc(v) {
    return shell.escapeHtml(v === null || v === undefined ? "" : String(v));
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
    return api.apiRequest(path, options).then(function (r) {
      if (!r.response.ok) {
        var err = new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
        err.status = r.response.status;
        throw err;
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

  function decisionControls(a, withDraft) {
    var opts = a.options || ["ok", "no", "edit"];
    var draft = withDraft && a.draft_text !== null && a.draft_text !== undefined
      ? '<label class="ork-label">Черновик (' + esc(DRAFT_LABELS[a.draft_kind] || a.draft_kind || "текст") + ')' +
        '<textarea class="ork-textarea" data-role="draft" rows="5">' + esc(a.draft_text) + "</textarea></label>"
      : "";
    return (
      '<div class="ork-decision" data-approval="' + esc(a.id) + '">' +
      draft +
      '<div class="ork-actions">' +
      (opts.indexOf("ok") >= 0 ? '<button type="button" class="workspace-button workspace-button--primary" data-decision="ok">Ок</button>' : "") +
      (opts.indexOf("no") >= 0 ? '<button type="button" class="workspace-button workspace-button--secondary" data-decision="no">Нет</button>' : "") +
      (opts.indexOf("edit") >= 0 ? '<button type="button" class="workspace-button workspace-button--secondary" data-decision="edit">Правка</button>' : "") +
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
    });
  }

  var meCache = null;
  var currentSection = "approvals";

  function pageFromPath() {
    var p = window.location.pathname;
    if (/\/ork\/claims\/[^/]+/.test(p)) return "claim";
    if (p.indexOf("/ork/claims") === 0) return "claims";
    if (p.indexOf("/ork/agents") === 0) return "agents";
    if (p.indexOf("/ork/settings") === 0) return "settings";
    return "approvals";
  }

  function renderTabs(me) {
    var nav = document.getElementById("ork-tabs");
    if (!nav || !me.menu) return;
    var links = [];
    if (me.menu.approvals) links.push({ href: "/ork/approvals", label: "Согласования", count: me.pendingCount, id: "approvals" });
    if (me.menu.claims) links.push({ href: "/ork/claims", label: "Рекламации", id: "claims" });
    if (me.menu.agents) links.push({ href: "/ork/agents", label: "Агенты", id: "agents" });
    if (me.menu.settings) links.push({ href: "/ork/settings", label: "Настройка", id: "settings" });
    nav.hidden = !links.length;
    nav.innerHTML = links.map(function (l) {
      var cur = l.id === currentSection ? ' aria-current="page"' : "";
      var badge = l.count ? ' <span class="ork-count">' + l.count + "</span>" : "";
      return '<a href="' + l.href + '"' + cur + ">" + esc(l.label) + badge + "</a>";
    }).join("");
  }

  function showPanel(name) {
    document.querySelectorAll("[data-ork-panel]").forEach(function (el) {
      el.classList.toggle("clients-hidden", el.getAttribute("data-ork-panel") !== name);
    });
    var titles = { approvals: "Согласования", claims: "Рекламации", agents: "Агенты", settings: "Настройка согласований" };
    document.title = (titles[name] || "Согласования") + " | Тандор";
    var titleEl = document.getElementById("ork-page-title");
    if (titleEl && titleEl.firstChild) titleEl.firstChild.textContent = (titles[name] || "Согласования") + " ";
  }

  function renderAgentBanner(link) {
    var el = document.getElementById("ork-agent-banner");
    if (!el || !link) { if (el) el.classList.add("clients-hidden"); return; }
    el.classList.remove("clients-hidden");
    el.classList.toggle("ork-agent-banner--warn", !link.healthy);
    el.innerHTML = "<p>" + esc(link.message) + '</p>' +
      (link.canRetry ? '<button type="button" class="workspace-button workspace-button--secondary" id="ork-agent-retry">Повторить сейчас</button>' : "");
    var btn = document.getElementById("ork-agent-retry");
    if (btn) btn.addEventListener("click", function () {
      request("/api/ork/agent-link/retry", { method: "POST", body: {} }).then(loadHub);
    });
  }

  function renderApprovals(tab, items) {
    var el = document.getElementById("ork-approvals");
    var tabs = '<div class="ork-actions"><button type="button" data-tab="waiting_me" class="workspace-button' + (tab === "waiting_me" ? " workspace-button--primary" : " workspace-button--secondary") + '">Ждут меня</button>' +
      '<button type="button" data-tab="waiting_second" class="workspace-button workspace-button--secondary">Ждут второго</button>' +
      '<button type="button" data-tab="decided_today" class="workspace-button workspace-button--secondary">Решено сегодня</button></div>';
    if (!items.length) {
      el.innerHTML = tabs + '<p class="ork-muted">Запросов нет.</p>';
    } else {
      el.innerHTML = tabs + items.map(function (a, i) {
        var open = i === 0 && tab === "waiting_me" ? " open" : "";
        var stage = esc(a.stage_name || a.stage || "—");
        var cat = esc(CATEGORY_LABELS[a.category] || a.category || "");
        var typ = esc(TYPE_LABELS[a.claim_type] || a.claim_type || "");
        var second = a.has_second && a.awaiting_second
          ? '<p class="ork-muted">Нужен второй ответ: ' + esc(REASON_LABELS[a.reason] || a.reason || "—") + "</p>"
          : (a.has_second ? '<p class="ork-muted">Нужен второй ответ</p>' : "");
        var summary = "№" + esc(a.claim_no) + " · " + esc(a.client_name || "—") + " · срок " + fmtDate(a.due_at);
        return '<details class="ork-approval-card"' + open + ">" +
          "<summary>" + summary + "</summary>" +
          '<div class="ork-row__meta">' + stage + " · №" + esc(a.claim_no) + " · " + esc(a.client_name || "—") +
          " · " + cat + (typ ? " · " + typ : "") + " · " + fmtRub(a.amount) + "</div>" +
          '<div class="ork-row__meta">Срок ответа: ' + fmtDate(a.due_at) + "</div>" +
          '<div class="ork-row__q">' + esc(a.question) + "</div>" +
          second +
          decisionControls(a, !!a.draft_text) +
          '<p><a class="pc-link" href="/ork/claims/' + esc(a.claim_id) + '">Открыть рекламацию</a></p></details>';
      }).join("");
      bindDecisions(el, function () { setTimeout(function () { loadApprovals(tab); }, 800); });
    }
    el.querySelectorAll("[data-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () { loadApprovals(btn.getAttribute("data-tab")); });
    });
  }

  function loadApprovals(tab) {
    tab = tab || "waiting_me";
    return request("/api/ork/approvals?tab=" + encodeURIComponent(tab)).then(function (r) { renderApprovals(tab, r.items); });
  }

  function renderClaimsList(items) {
    var el = document.getElementById("ork-claims");
    if (!items.length) { el.innerHTML = '<p class="ork-muted">Рекламаций нет.</p>'; return; }
    el.innerHTML =
      '<table class="ork-table"><thead><tr><th>Рекламация</th><th>Клиент и менеджер</th><th>Этап</th><th>Срок</th><th>Статус</th></tr></thead><tbody>' +
      items.map(function (c) {
        var badges = (c.client_is_top ? ' <span class="ork-tag">ТОП</span>' : "") + (c.client_is_key ? ' <span class="ork-tag">Повтор</span>' : "");
        return "<tr><td><a class=\"pc-link\" href=\"/ork/claims/" + esc(c.id) + "\">№" + esc(c.claim_no) + "</a></td><td>" +
          esc(c.client_name) + badges + "<br><span class=\"ork-muted\">" + esc(c.manager_name) + "</span></td><td>" +
          esc(c.stage || "—") + (c.current_agent_code ? '<br><span class="ork-muted">' + esc(c.current_agent_code) + "</span>" : "") +
          "</td><td>" + fmtDate((c.sla && c.sla.decision_due) || c.updated_at) + "</td><td>" + esc(c.agent_status_label || c.agent_status || "—") + "</td></tr>";
      }).join("") + "</tbody></table>";
  }

  function renderAgents(data) {
    var el = document.getElementById("ork-agents");
    renderAgentBanner(data.link);
    el.innerHTML = (data.items || []).map(function (a) {
      var claims = (a.claims || []).map(function (c) { return '<span class="ork-tag">№' + esc(c.claim_no) + "</span>"; }).join(" ");
      return '<div class="ork-row"><strong>' + esc(a.title || a.code) + "</strong><br><span class=\"ork-muted\">" + esc(a.responsibility) +
        "</span><br>" + (claims || "—") + " · " + esc(a.state) + (a.active ? "" : " · Отключён") + "</div>";
    }).join("") || '<p class="ork-muted">Агенты появятся после первой синхронизации состава.</p>';
  }

  function renderSettings(data) {
    var el = document.getElementById("ork-settings");
    el.innerHTML = (data.actions || []).map(function (a) {
      var who = a.approver_kind === "none" ? "Без подтверждения" : a.approver_kind === "user" ? a.approver_user_id : a.approver_role;
      return "<div class=\"ork-row\"><strong>" + esc(a.title) + "</strong><br><span class=\"ork-muted\">" + esc(a.description) +
        "</span><br>Подтверждает: " + esc(who || "—") + "</div>";
    }).join("");
  }

  function loadHub() {
    currentSection = pageFromPath();
    if (currentSection === "claim") return loadClaim();
    return request("/api/ork/me").then(function (me) {
      meCache = me;
      document.getElementById("ork-test-badge").hidden = !me.settings.globalTestMode;
      renderTabs(me);
      showPanel(currentSection);
      stateEl.classList.add("clients-hidden");
      appEl.classList.remove("clients-hidden");
      if (currentSection === "claims") return request("/api/ork/claims").then(function (r) { renderClaimsList(r.items); });
      if (currentSection === "agents") return request("/api/ork/agents").then(renderAgents);
      if (currentSection === "settings") {
        if (!me.menu.settings) {
          window.location.replace("/ork/approvals");
          return null;
        }
        return request("/api/ork/settings/approvals").then(renderSettings);
      }
      return loadApprovals("waiting_me");
    }).catch(handleLoadError);
  }

  /* -------------------------------------------------------------- card */

  function field(label, value) {
    return '<div class="ork-field"><span class="ork-field__label">' + esc(label) + '</span><span class="ork-field__value">' + (value || "—") + "</span></div>";
  }

  function renderClaim(data) {
    var c = data.claim;
    var f = c.fields || {};
    var media = (f.media || []).map(function (m) {
      return '<a class="pc-link" target="_blank" rel="noopener noreferrer" href="' + esc(m.url) + '">' + esc(m.name || "файл") + "</a>";
    }).join(", ");
    var sla = c.sla || {};
    var passed = {};
    var order = data.stages.map(function (s) { return s.code; });
    var idx = order.indexOf(c.stage);
    data.stages.forEach(function (s, i) { passed[s.code] = idx >= 0 && i < idx; });
    var stagesHtml = data.stages.map(function (s) {
      var cls = s.code === c.stage ? " ork-stage--current" : passed[s.code] ? " ork-stage--done" : "";
      return '<li class="ork-stage' + cls + '" title="' + esc(s.name) + '">' + esc(s.code) + "</li>";
    }).join("");
    var blocks = (c.agent_blocks || []).map(function (b) {
      return '<div class="ork-block"><div class="ork-block__head"><strong>' + esc(b.title || b.agent) + '</strong><span class="ork-muted">' + fmtDate(b.updated_at) + "</span></div>" +
        '<div class="ork-pre">' + esc(b.text) + "</div></div>";
    }).join("") || '<p class="ork-muted">Агент ещё не заполнил разбор.</p>';
    var drafts = (c.drafts || []).map(function (d) {
      return '<div class="ork-block"><div class="ork-block__head"><strong>' + esc(DRAFT_LABELS[d.kind] || d.kind) + '</strong></div><div class="ork-pre">' + esc(d.text) + "</div></div>";
    }).join("") || '<p class="ork-muted">Черновиков нет.</p>';
    var mine = data.approvals.filter(function (a) { return a.mine; });
    var mineHtml = mine.map(function (a) {
      return '<div class="ork-block ork-block--accent"><div class="ork-block__head"><strong>Ждёт вашего решения · ' + esc(a.stage) + "</strong><span class=\"ork-muted\">Срок: " + fmtDate(a.due_at) + "</span></div>" +
        '<div class="ork-row__q">' + esc(a.question) + "</div>" + decisionControls(a, true) + "</div>";
    }).join("");
    var history = data.approvals.map(function (a) {
      var who = (a.approvers || []).map(function (x) {
        return esc(x.name) + " (" + esc(REASON_LABELS[x.reason] || x.reason) + "): " +
          (x.decision ? esc(DECISION_LABELS[x.decision]) + " · " + fmtDate(x.decidedAt) + (x.channel ? " · " + esc(x.channel === "max" ? "MAX" : "ЛК") : "") + (x.comment ? " — " + esc(x.comment) : "") : "ждём") +
          (x.maxDelivery && x.maxDelivery !== "sent" ? ' <span class="ork-muted">[MAX: ' + esc(x.maxDelivery) + "]</span>" : "");
      }).join("<br>");
      var st = a.status === "pending" ? "Ожидает" : a.status === "cancelled" ? "Отменён" : DECISION_LABELS[a.decision] || a.decision;
      return '<div class="ork-block"><div class="ork-block__head"><strong>' + esc(a.stage) + " · " + esc(st) + '</strong><span class="ork-muted">' + fmtDate(a.created_at) + "</span></div>" +
        '<div class="ork-row__q">' + esc(a.question) + "</div><div class=\"ork-row__meta\">" + who + "</div></div>";
    }).join("") || '<p class="ork-muted">Запросов не было.</p>';
    var events = data.events.map(function (e) {
      return "<li><span class=\"ork-muted\">" + fmtDate(e.created_at) + "</span> · <strong>" + esc(e.actor_label || "—") + "</strong> · " + esc(e.text || e.kind) + "</li>";
    }).join("");
    var root = document.getElementById("ork-claim");
    root.innerHTML =
      (c.effective_test_mode ? '<div class="ork-test-banner">ТЕСТ · решения уходят агенту, но он не пишет в Б24, клиентам и фабрике</div>' : "") +
      '<header class="ork-panel ork-card-head"><h1 class="clients-page-title">Претензия №' + esc(c.claim_no) + "</h1>" +
      '<div class="ork-row__meta">' +
      (c.b24_url ? '<a class="pc-link" target="_blank" rel="noopener noreferrer" href="' + esc(c.b24_url) + '">Задача Б24 #' + esc(c.b24_task_id) + "</a>" : "Задача Б24 #" + esc(c.b24_task_id)) +
      " · Клиент: " + esc(c.client_name || "—") + (c.client_is_top ? ' <span class="ork-tag">ТОП</span>' : "") + (c.client_is_key ? ' <span class="ork-tag">ключевой</span>' : "") +
      " · Менеджер: " + esc(c.manager_name || "—") + " · Этап: " + esc(c.stage_name || "—") +
      " · " + esc(CATEGORY_LABELS[c.category] || c.category || "") + " " + esc(TYPE_LABELS[c.claim_type] || c.claim_type || "") + "</div>" +
      '<div class="ork-row__meta">SLA: ответ клиенту ' + fmtDate(sla.client_reply_due) + " · материалы " + fmtDate(sla.materials_due) + " · решение " + fmtDate(sla.decision_due) + "</div>" +
      '<ol class="ork-stages">' + stagesHtml + "</ol></header>" +
      mineHtml +
      '<section class="ork-panel"><h2 class="ork-h2">Данные клиента</h2><div class="ork-fields">' +
      field("№ и дата реализации", esc([f.realization_no, f.realization_date].filter(Boolean).join(" от "))) +
      field("Дата обращения", esc(f.appeal_date)) +
      field("Товар и количество", esc([f.product, f.qty ? f.qty + " шт." : ""].filter(Boolean).join(" · "))) +
      field("Причина брака", esc(f.defect_reason)) +
      field("Организация и телефон", esc([f.organization || c.client_name, c.client_phone].filter(Boolean).join(" · "))) +
      field("Менеджер Тандор", esc(c.manager_name)) +
      field("Фото и видео", media) +
      field("Требование клиента", esc(f.client_requirement)) +
      "</div></section>" +
      '<section class="ork-panel"><h2 class="ork-h2">Разбор агентов</h2>' + blocks + "</section>" +
      '<section class="ork-panel"><h2 class="ork-h2">Черновики агента</h2>' + drafts + "</section>" +
      '<section class="ork-panel"><h2 class="ork-h2">Согласования</h2>' + history + "</section>" +
      '<section class="ork-panel"><h2 class="ork-h2">История и комментарии</h2>' +
      '<div class="ork-comment-form"><textarea class="ork-textarea" id="ork-comment-text" rows="2" placeholder="Комментарий (уйдёт агенту)"></textarea>' +
      '<button type="button" class="workspace-button workspace-button--secondary" id="ork-comment-send">Добавить</button> <span class="ork-status" id="ork-comment-status"></span></div>' +
      '<ul class="ork-events">' + events + "</ul></section>";
    bindDecisions(root, function () { setTimeout(loadClaim, 800); });
    document.getElementById("ork-comment-send").addEventListener("click", function () {
      var text = document.getElementById("ork-comment-text").value.trim();
      if (!text) return;
      request("/api/ork/claims/" + encodeURIComponent(c.id) + "/comments", { method: "POST", body: { text: text } })
        .then(loadClaim)
        .catch(function (err) { document.getElementById("ork-comment-status").textContent = err.message; });
    });
  }

  function loadClaim() {
    var id = decodeURIComponent(window.location.pathname.split("/").pop() || "");
    return request("/api/ork/claims/" + encodeURIComponent(id))
      .then(function (data) {
        document.title = "Претензия №" + data.claim.claim_no + " | Тандор";
        renderClaim(data);
        stateEl.classList.add("clients-hidden");
        appEl.classList.remove("clients-hidden");
      })
      .catch(handleLoadError);
  }

  function handleLoadError(err) {
    if (err && err.status === 403) return showState("Нет доступа", "Раздел «Рекламации» доступен участникам ОРК, РОП и менеджерам по своим клиентам.");
    if (err && err.status === 404) return showState("Не найдено", "Претензия не найдена или недоступна.");
    showState("Ошибка", (err && err.message) || "Повторите попытку позже.");
  }

  shell.ensureAuthenticated(function (user, reason) {
    shell.mountShell("ork", { showClients: Boolean(user && shell.canReadClients(user)) });
    if (reason) return showState("Ошибка доступа", "Повторите попытку позже.");
    if (view === "claim" || pageFromPath() === "claim") loadClaim();
    else loadHub();
  });
})();
