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

  /* ------------------------------------------------------------- inbox */

  function renderProfile(me) {
    var el = document.getElementById("ork-profile");
    var maxHtml = me.max.linked
      ? '<span class="ork-tag ork-tag--ok">MAX подключён</span> <button type="button" class="pc-link" id="ork-max-unlink">Отключить</button>'
      : me.max.available
        ? '<button type="button" class="workspace-button workspace-button--secondary" id="ork-max-link">Подключить MAX</button> <span id="ork-max-link-out"></span>'
        : '<span class="ork-muted">Бот MAX «ИИ-агент ОРК» ещё не настроен.</span>';
    el.innerHTML =
      '<div class="ork-profile">' +
      "<div><strong>" + esc(me.user.fullName) + "</strong> · " + esc(me.user.orkRoleLabel || (me.user.isAdmin ? "Администратор" : "")) +
      (me.user.b24UserId ? ' · <span class="ork-muted">ID Б24 ' + esc(me.user.b24UserId) + "</span>" : "") + "</div>" +
      "<div>" + maxHtml + "</div></div>";
    var link = document.getElementById("ork-max-link");
    if (link) {
      link.addEventListener("click", function () {
        link.disabled = true;
        request("/api/ork/profile/max-link", { method: "POST", body: {} })
          .then(function (r) {
            document.getElementById("ork-max-link-out").innerHTML =
              '<a class="pc-link" target="_blank" rel="noopener" href="' + esc(r.deepLink) + '">Открыть бота в MAX</a> <span class="ork-muted">(ссылка одноразовая, до ' + fmtDate(r.expiresAt) + ")</span>";
          })
          .catch(function (err) {
            document.getElementById("ork-max-link-out").textContent = err.message;
            link.disabled = false;
          });
      });
    }
    var unlink = document.getElementById("ork-max-unlink");
    if (unlink) {
      unlink.addEventListener("click", function () {
        request("/api/ork/profile/max-unlink", { method: "POST", body: {} }).then(loadInbox);
      });
    }
  }

  function renderInbox(items) {
    var el = document.getElementById("ork-inbox");
    document.getElementById("ork-inbox-count").textContent = String(items.length);
    if (!items.length) {
      el.innerHTML = '<p class="ork-muted">Открытых запросов нет.</p>';
      return;
    }
    el.innerHTML = items.map(function (a) {
      var tags = [a.test_mode ? '<span class="ork-test-badge">ТЕСТ</span>' : "",
        a.approvers_total > 1 ? '<span class="ork-tag">Два «Ок»: ' + esc(a.approvers_ok) + "/" + esc(a.approvers_total) + "</span>" : ""].join(" ");
      return (
        '<article class="ork-row">' +
        '<div class="ork-row__head"><a class="pc-link" href="/ork/claims/' + esc(a.claim_id) + '">№' + esc(a.claim_no) + "</a> · " +
        esc(a.client_name || "—") + " · " + esc(a.stage_name) + " " + tags + "</div>" +
        '<div class="ork-row__q">' + esc(a.question) + "</div>" +
        '<div class="ork-row__meta">Сумма: ' + fmtRub(a.amount) + " · Ждёт: " + waited(a.created_at) + " · Срок: " + fmtDate(a.due_at) +
        (a.reason !== "requested" ? " · Вы добавлены: " + esc(REASON_LABELS[a.reason] || a.reason) : "") + "</div>" +
        decisionControls(a, false) +
        "</article>"
      );
    }).join("");
    bindDecisions(el, function () { setTimeout(loadInbox, 800); });
  }

  function renderClaims(items) {
    var el = document.getElementById("ork-claims");
    if (!items.length) {
      el.innerHTML = '<p class="ork-muted">Претензий нет.</p>';
      return;
    }
    el.innerHTML =
      '<table class="ork-table"><thead><tr><th>№</th><th>Клиент</th><th>Менеджер</th><th>Товар</th><th>Этап</th><th>Обновлено</th></tr></thead><tbody>' +
      items.map(function (c) {
        return "<tr><td><a class=\"pc-link\" href=\"/ork/claims/" + esc(c.id) + "\">№" + esc(c.claim_no) + "</a>" +
          (c.test_mode ? ' <span class="ork-test-badge">ТЕСТ</span>' : "") + "</td><td>" + esc(c.client_name) + "</td><td>" +
          esc(c.manager_name) + "</td><td>" + esc(c.product) + "</td><td>" + esc(c.stage || "—") + "</td><td>" + fmtDate(c.updated_at) + "</td></tr>";
      }).join("") + "</tbody></table>";
  }

  function loadInbox() {
    return Promise.all([request("/api/ork/me"), request("/api/ork/inbox"), request("/api/ork/claims")])
      .then(function (r) {
        document.getElementById("ork-test-badge").hidden = !r[0].settings.globalTestMode;
        renderProfile(r[0]);
        renderInbox(r[1].items);
        renderClaims(r[2].items);
        stateEl.classList.add("clients-hidden");
        appEl.classList.remove("clients-hidden");
      })
      .catch(handleLoadError);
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
    if (view === "claim") loadClaim();
    else loadInbox();
  });
})();
