/* global window, document */
(function () {
  "use strict";

  var GROUP_ORDER = ["Работа", "Товар", "Продажи", "Клиент", "Сроки и суммы", "Согласования"];

  function sliceFields() {
    return {
      biz: { id: "biz", label: "Направление", group: "Продажи", type: "list" },
      type_label: { id: "type", label: "Вид обращения", group: "Работа", type: "list", key: "type_label" },
      stage_name: { id: "stage", label: "Этап", group: "Работа", type: "list", key: "stage_name" },
      status: { id: "status", label: "Статус", group: "Работа", type: "list" },
      agent: { id: "agent", label: "Агент", group: "Работа", type: "list", empty: "Нет (закрыта)" },
      resp: { id: "resp", label: "Ответственный", group: "Работа", type: "list" },
      cause: { id: "cause", label: "Причина", group: "Работа", type: "list" },
      fault: { id: "fault", label: "Чья вина", group: "Работа", type: "list", empty: "Не определена" },
      decision: { id: "decision", label: "Решение", group: "Работа", type: "list", empty: "Не принято" },
      repeat: { id: "repeat", label: "Повтор", group: "Работа", type: "bool" },
      expert: { id: "expert", label: "Эксперт привлечён", group: "Работа", type: "list" },
      contr: { id: "contr", label: "Подрядчик SRV", group: "Работа", type: "list" },
      svc: { id: "svc", label: "Вид услуги SRV", group: "Работа", type: "list" },
      cat: { id: "cat", label: "Категория", group: "Товар", type: "list" },
      product: { id: "product", label: "Товар", group: "Товар", type: "text" },
      defect: { id: "defect", label: "Дефект", group: "Товар", type: "text" },
      factory: { id: "factory", label: "Фабрика", group: "Товар", type: "list", empty: "Без фабрики" },
      terr: { id: "terr", label: "Территория", group: "Продажи", type: "list" },
      mgr: { id: "mgr", label: "Менеджер", group: "Продажи", type: "list" },
      regional: { id: "regional", label: "Региональный", group: "Продажи", type: "list" },
      rop: { id: "rop", label: "РОП", group: "Продажи", type: "list" },
      client: { id: "client", label: "Клиент", group: "Клиент", type: "text" },
      legal: { id: "legal", label: "Юрлицо", group: "Клиент", type: "text" },
      ctype: { id: "ctype", label: "Тип клиента", group: "Клиент", type: "list" },
      ccat: { id: "ccat", label: "Категория клиента", group: "Клиент", type: "list" },
      city: { id: "city", label: "Город", group: "Клиент", type: "list" },
      cstat: { id: "cstat", label: "Статус клиента", group: "Клиент", type: "list" },
      pay: { id: "pay", label: "Вид оплаты", group: "Клиент", type: "list" },
      sla: { id: "sla", label: "Срок SLA", group: "Сроки и суммы", type: "list" },
      amount: { id: "amount", label: "Сумма", group: "Сроки и суммы", type: "number" },
      month: { id: "month", label: "Месяц приёма", group: "Сроки и суммы", type: "list" },
      waits: { id: "waits", label: "Ждёт согласования у", group: "Согласования", type: "list", empty: "Никого" },
      second: { id: "second", label: "Второй согласующий", group: "Согласования", type: "bool" },
      channel: { id: "channel", label: "Канал решения", group: "Согласования", type: "list", empty: "Решения нет" },
    };
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtDuration(ms) {
    if (ms == null || !Number.isFinite(ms)) return "—";
    var totalMin = Math.round(ms / 60000);
    if (totalMin < 1) return "< 1 мин";
    var h = Math.floor(totalMin / 60);
    var m = totalMin % 60;
    if (h && m) return h + " ч " + m + " мин";
    if (h) return h + " ч";
    return m + " мин";
  }

  function fmtAmountShort(n) {
    if (!n || n < 1000) return String(Math.round(n || 0));
    var thousands = n / 1000;
    if (n < 1000000) {
      var rounded = thousands >= 100 ? Math.round(thousands) : Math.round(thousands * 10) / 10;
      return String(rounded).replace(".", ",") + " тыс.";
    }
    var millions = n / 1000000;
    var r2 = millions >= 100 ? Math.round(millions) : Math.round(millions * 10) / 10;
    return String(r2).replace(".", ",") + " млн";
  }

  function fieldVal(row, f) {
    if (f.key) return row[f.key];
    if (f.id === "repeat" || f.id === "second") return row[f.id] ? "1" : "0";
    if (f.id === "waits" && Array.isArray(row.waits)) return row.waits.join(", ");
    var v = row[f.id];
    if (v === null || v === undefined || v === "") return f.empty || "";
    return v;
  }

  function emptySliceLabel(field) {
    if (field.id === "biz") return "Без направления";
    return "Без " + field.label.toLowerCase();
  }

  function aggregateSlice(rows, cutId) {
    var fields = sliceFields();
    var meta = null;
    Object.keys(fields).forEach(function (k) {
      var f = fields[k];
      if (f.id === cutId) meta = { key: k, field: f };
    });
    if (!meta) meta = { key: "biz", field: fields.biz };
    var map = new Map();
    var total = 0;
    var totalAmount = 0;
    rows.forEach(function (row) {
      total += 1;
      totalAmount += Number(row.amount) || 0;
      var raw = fieldVal(row, meta.field);
      var isEmpty = raw === "";
      var label = isEmpty ? emptySliceLabel(meta.field) : String(raw);
      var bucket = map.get(label) || { label: label, n: 0, sum: 0, overdue: 0, isEmpty: isEmpty };
      bucket.n += 1;
      bucket.sum += Number(row.amount) || 0;
      if (row.sla === "overdue") bucket.overdue += 1;
      map.set(label, bucket);
    });
    var items = Array.from(map.values()).sort(function (a, b) {
      return b.n - a.n || a.label.localeCompare(b.label, "ru");
    });
    return { items: items, total: total, totalAmount: totalAmount, cutId: meta.field.id, fieldKey: meta.key };
  }

  function claimsHref(query) {
    return "/ork/claims" + (query ? "?" + query : "");
  }

  function sliceRowHref(cutId, row) {
    if (row.isEmpty) return claimsHref(cutId + "=");
    return claimsHref(cutId + "=" + encodeURIComponent(row.label));
  }

  function parseTab() {
    var q = new URLSearchParams(window.location.search);
    return q.get("tab") === "more" ? "more" : "overview";
  }

  function setTab(tab) {
    var p = new URLSearchParams(window.location.search);
    if (tab === "more") p.set("tab", "more");
    else p.delete("tab");
    var next = window.location.pathname + (p.toString() ? "?" + p.toString() : "");
    window.history.replaceState(null, "", next);
  }

  function renderBar(ok, warn, overdue, total) {
    if (!total) return '<div class="ork-dash-bar ork-dash-bar--muted" aria-hidden="true"></div>';
    var pOk = Math.max(0, Math.round((ok / total) * 100));
    var pWarn = Math.max(0, Math.round((warn / total) * 100));
    var pOver = Math.max(0, 100 - pOk - pWarn);
    return '<div class="ork-dash-bar" aria-hidden="true">' +
      '<span class="ork-dash-bar__ok" style="width:' + pOk + '%"></span>' +
      '<span class="ork-dash-bar__warn" style="width:' + pWarn + '%"></span>' +
      '<span class="ork-dash-bar__over" style="width:' + pOver + '%"></span></div>';
  }

  function renderShareBar(n, max) {
    var pct = n > 0 && max > 0 ? Math.round((n / max) * 100) : 0;
    return '<span class="ork-dash-share" aria-hidden="true"><span class="ork-dash-share__fill" style="width:' + pct + '%"></span></span>';
  }

  function bindClicks(root, data) {
    root.querySelectorAll("[data-dash-link]").forEach(function (el) {
      el.addEventListener("click", function () {
        if (el.tagName !== "A") {
          var href = el.getAttribute("data-href");
          if (href) window.location.href = href;
        }
      });
    });
    var cutSelect = root.querySelector("#ork-dash-cut");
    if (cutSelect) {
      cutSelect.addEventListener("change", function () {
        renderSlice(root, data, cutSelect.value);
      });
    }
    root.querySelectorAll("[data-dash-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        setTab(btn.getAttribute("data-dash-tab"));
        render(root, data);
      });
    });
  }

  function renderSlice(root, data, cutId) {
    var box = root.querySelector("#ork-dash-slice-rows");
    if (!box) return;
    var agg = aggregateSlice(data.slice_items || [], cutId || "biz");
    var maxN = agg.items[0] ? agg.items[0].n : 0;
    box.innerHTML = agg.items.slice(0, 12).map(function (row) {
      var sliceTags = "";
      if (row.overdue) sliceTags += '<span class="ork-dash-danger">' + row.overdue + " просрочено</span>";
      sliceTags += '<span class="ork-dash-bar-row__sum">' + esc(fmtAmountShort(row.sum)) + "</span>";
      return '<button type="button" class="ork-dash-bar-row ork-dash-bar-row--slice" data-dash-link data-href="' +
        esc(sliceRowHref(agg.cutId, row)) + '">' +
        '<span class="ork-dash-bar-row__label">' + esc(row.label) + "</span>" +
        '<span class="ork-dash-bar-slot">' + renderShareBar(row.n, maxN) + "</span>" +
        '<span class="ork-dash-bar-row__n">' + row.n + "</span>" +
        '<span class="ork-dash-bar-row__tags">' + sliceTags + "</span></button>";
    }).join("") || '<p class="ork-dash-muted">Нет открытых рекламаций.</p>';
    var hint = root.querySelector("#ork-dash-slice-hint");
    if (hint) {
      hint.textContent = "открытые: " + agg.total + ", сумма " + fmtAmountShort(agg.totalAmount);
    }
    var sumLinks = root.querySelector("#ork-dash-slice-links");
    if (sumLinks) {
      sumLinks.innerHTML =
        '<a class="ork-dash-link" href="' + esc(claimsHref("tab=open")) + '">Свод в списке</a>' +
        '<span class="ork-dash-dot" aria-hidden="true">·</span>' +
        '<a class="ork-dash-link" href="' + esc(claimsHref("view=summary&cut=" + encodeURIComponent(agg.cutId))) + '">Сводная таблица</a>';
    }
  }

  function renderNorm(n) {
    var total = n.open || 0;
    var okN = Math.max(0, total - (n.warn || 0) - (n.overdue || 0));
    var pct = n.on_time_pct_30d;
    var onTime = pct != null
      ? 'в срок за 30 дн: <strong>' + pct + "%</strong>"
      : "в срок за 30 дн: —";
    var avgLate = n.avg_overdue_ms != null ? " · просрочка в среднем " + fmtDuration(n.avg_overdue_ms) : "";
    var tags = "";
    if (n.overdue) tags += '<span class="ork-dash-danger">' + n.overdue + " просрочено</span>";
    if (n.warn) tags += '<span class="ork-dash-warn">' + n.warn + " на грани</span>";
    return '<button type="button" class="ork-dash-norm" data-dash-link data-href="' + esc(claimsHref("stage=" + encodeURIComponent(n.stage_filter))) + '">' +
      '<div class="ork-dash-norm__row"><strong class="ork-dash-norm__title">' + esc(n.title) + '</strong>' +
      '<span class="ork-dash-norm__tags"><span class="ork-dash-norm__open">' + (n.open || 0) + "</span>" + tags + "</span></div>" +
      '<div class="ork-dash-muted ork-dash-norm__sub">' + esc(n.subtitle) + "</div>" +
      renderBar(okN, n.warn || 0, n.overdue || 0, total || 1) +
      '<div class="ork-dash-norm__foot ork-dash-muted">' + onTime + avgLate + "</div></button>";
  }

  function renderApprovers(appr, tot) {
    var apprMax = 0;
    appr.forEach(function (p) { if (p.avg_ms > apprMax) apprMax = p.avg_ms; });
  var head =
      '<table class="ork-dash-appr-table"><thead><tr>' +
      '<th>Согласующий</th><th>Решений</th><th>Среднее время</th><th>Ок / правка / нет, %</th></tr></thead><tbody>';
    if (!appr.length) {
      return head + '</tbody></table><p class="ork-dash-muted">За 30 дней решений нет.</p>';
    }
    var rows = appr.map(function (p) {
      var total = p.ok + p.edit + p.no;
      return "<tr>" +
        '<td><strong>' + esc(p.name) + '</strong><div class="ork-dash-muted">' + esc(p.role) + "</div></td>" +
        '<td class="ork-dash-appr-table__n">' + p.decisions + "</td>" +
        '<td><span class="ork-dash-appr-table__time">' + esc(fmtDuration(p.avg_ms)) + "</span>" +
        renderShareBar(p.avg_ms, apprMax || 1) + "</td>" +
        "<td>" + renderBar(p.ok, p.edit, p.no, total || 1) +
        '<span class="ork-dash-muted">' + p.ok + " / " + p.edit + " / " + p.no + "</span></td></tr>";
    }).join("");
    var foot = "</tbody></table>" +
      '<div class="ork-dash-appr-total"><span>Всего за 30 дней: ' + (tot.decisions || 0) + " решений</span>" +
      renderBar(
        tot.decisions ? Math.round((tot.ok_pct || 0) * tot.decisions / 100) : 0,
        tot.decisions ? Math.round((tot.edit_pct || 0) * tot.decisions / 100) : 0,
        tot.decisions ? Math.round((tot.no_pct || 0) * tot.decisions / 100) : 0,
        tot.decisions || 0,
      ) +
      '<p class="ork-dash-legend">' +
      '<span class="ork-dash-legend__item"><span class="ork-dash-legend__dot ork-dash-legend__dot--ok"></span>Ок ' + (tot.ok_pct || 0) + "%</span> " +
      '<span class="ork-dash-legend__sep">·</span> ' +
      '<span class="ork-dash-legend__item"><span class="ork-dash-legend__dot ork-dash-legend__dot--edit"></span>Правка ' + (tot.edit_pct || 0) + "%</span> " +
      '<span class="ork-dash-legend__sep">·</span> ' +
      '<span class="ork-dash-legend__item"><span class="ork-dash-legend__dot ork-dash-legend__dot--no"></span>Нет ' + (tot.no_pct || 0) + "%</span></p></div>";
    return head + rows + foot;
  }

  function render(root, data) {
    if (!root || !data) return;
    var tab = parseTab();
    var s = data.summary || {};
    var statusWait = encodeURIComponent("Ждёт решения (вас или других)");
    var kpis =
      '<div class="ork-dash-kpis">' +
      '<a class="ork-dash-kpi" href="' + esc(claimsHref("tab=open")) + '"><span class="ork-dash-kpi__n">' + (s.open || 0) +
      '</span><span class="ork-dash-kpi__l">Открыто</span></a>' +
      '<a class="ork-dash-kpi' + (s.overdue ? " ork-dash-kpi--danger" : "") + '" href="' + esc(claimsHref("sla=overdue")) +
      '"><span class="ork-dash-kpi__n">' + (s.overdue || 0) + '</span><span class="ork-dash-kpi__l">Просрочено</span></a>' +
      '<a class="ork-dash-kpi" href="' + esc(claimsHref("status=" + statusWait)) +
      '"><span class="ork-dash-kpi__n">' + (s.waiting_decision || 0) + '</span><span class="ork-dash-kpi__l">Ждут решения</span></a>' +
      '<a class="ork-dash-kpi" href="' + esc(claimsHref("tab=open&sort=amount&rev=1")) +
      '"><span class="ork-dash-kpi__n">' + esc(s.amount_in_work_label || "0") +
      '</span><span class="ork-dash-kpi__l">Сумма в работе</span></a></div>';

    var tabs =
      '<div class="ork-dash-tabs" role="tablist">' +
      '<button type="button" class="ork-dash-tabs__btn' + (tab === "overview" ? " is-active" : "") +
      '" data-dash-tab="overview">Обзор</button>' +
      '<button type="button" class="ork-dash-tabs__btn' + (tab === "more" ? " is-active" : "") +
      '" data-dash-tab="more">Подробнее</button></div>';

    var fields = sliceFields();
    var groups = {};
    Object.keys(fields).forEach(function (k) {
      var f = fields[k];
      if (!groups[f.group]) groups[f.group] = [];
      groups[f.group].push(f);
    });
    var cutOptions = GROUP_ORDER.map(function (g) {
      var opts = (groups[g] || []).map(function (f) {
        return '<option value="' + esc(f.id) + '"' + (f.id === "biz" ? " selected" : "") + ">" + esc(f.label) + "</option>";
      }).join("");
      return opts ? '<optgroup label="' + esc(g) + '">' + opts + "</optgroup>" : "";
    }).join("");

    var normsHtml = (data.sla_norms || []).map(renderNorm).join("");

    var overview =
      '<div class="ork-dash-grid ork-dash-grid--overview">' +
      '<section class="ork-dash-card">' +
      '<div class="ork-dash-slice-head">' +
      '<div class="ork-dash-slice-head__left"><h2>Разрезы</h2><span class="ork-dash-muted" id="ork-dash-slice-hint"></span></div>' +
      '<label class="ork-dash-slice-head__cut"><span class="ork-dash-muted">Разрез</span>' +
      '<select id="ork-dash-cut" class="ork-dash-select">' + cutOptions + "</select></label></div>" +
      '<div id="ork-dash-slice-rows" class="ork-dash-slice-rows"></div>' +
      '<div class="ork-dash-card__foot ork-dash-card__foot--inline" id="ork-dash-slice-links"></div></section>' +
      '<section class="ork-dash-card"><h2>Просрочки по нормам</h2><div class="ork-dash-norms">' + normsHtml + "</div></section></div>";

    var stageMax = 0;
    (data.stages || []).forEach(function (st) { if (st.count > stageMax) stageMax = st.count; });
    var stagesHtml = (data.stages || []).map(function (st) {
      var stageTags = st.overdue ? '<span class="ork-dash-danger">' + st.overdue + " просрочено</span>" : "";
      return '<button type="button" class="ork-dash-bar-row ork-dash-bar-row--stage" data-dash-link data-href="' +
        esc(claimsHref("stage=" + encodeURIComponent(st.stage_filter))) + '">' +
        '<span class="ork-dash-bar-row__label"><strong>' + esc(st.code) + "</strong> " + esc(st.title) + "</span>" +
        '<span class="ork-dash-bar-slot">' + renderShareBar(st.count, stageMax) + "</span>" +
        '<span class="ork-dash-bar-row__n">' + st.count + "</span>" +
        (stageTags ? '<span class="ork-dash-bar-row__tags">' + stageTags + "</span>" : "") +
        "</button>";
    }).join("");

    var agentMax = 0;
    (data.agents || []).forEach(function (a) { if (a.count > agentMax) agentMax = a.count; });
    var agentsHtml = (data.agents || []).map(function (a) {
      var meta = "";
      if (a.overdue) meta += '<span class="ork-dash-danger">' + a.overdue + " просрочено</span>";
      if (a.waiting_you) meta += '<span class="ork-dash-warn">' + a.waiting_you + " ждут вас</span>";
      var agentFilter = a.agent_filter || a.title;
      return '<button type="button" class="ork-dash-bar-row ork-dash-bar-row--agent" data-dash-link data-href="' +
        esc(claimsHref("agent=" + encodeURIComponent(agentFilter))) + '">' +
        '<span class="ork-dash-bar-row__label">' + esc(a.title) + "</span>" +
        '<span class="ork-dash-bar-slot">' + renderShareBar(a.count, agentMax || 1) + "</span>" +
        '<span class="ork-dash-bar-row__n">' + a.count + "</span>" +
        (meta ? '<span class="ork-dash-bar-row__tags">' + meta + "</span>" : "") +
        "</button>";
    }).join("");

    var m = data.more || {};
    var appr = data.approvers || [];
    var tot = data.approver_totals || {};
    var apprHtml = renderApprovers(appr, tot);

    var more =
      '<div class="ork-dash-more-kpis">' +
      '<a class="ork-dash-mini-kpi" href="' + esc(claimsHref("sla=" + encodeURIComponent("На грани"))) + '">' +
      '<span class="ork-dash-warn ork-dash-mini-kpi__n">' + (m.warn || 0) + '</span><span>Меньше 25% до срока</span></a>' +
      '<div class="ork-dash-mini-kpi"><span class="ork-dash-mini-kpi__n">' + esc(fmtDuration(m.avg_approval_ms)) +
      '</span><span>Среднее согласование, 30 дн</span></div>' +
      '<div class="ork-dash-mini-kpi"><span class="ork-dash-mini-kpi__n">' + (m.closed_30d || 0) +
      '</span><span>Закрыто за 30 дн</span></div></div>' +
      '<div class="ork-dash-grid ork-dash-grid--more">' +
      '<div class="ork-dash-more-col ork-dash-more-col--main">' +
      '<section class="ork-dash-card"><h2>Рекламации по этапам</h2><div class="ork-dash-stage-list">' + stagesHtml + "</div></section>" +
      '<section class="ork-dash-card"><div class="ork-dash-card__head"><h2>Среднее время согласования по людям</h2>' +
      '<span class="ork-dash-muted">30 дней</span></div>' + apprHtml + "</section></div>" +
      '<section class="ork-dash-card ork-dash-more-col ork-dash-more-col--side"><h2>Нагрузка агентов</h2>' +
      '<div class="ork-dash-agent-list">' + agentsHtml + "</div>" +
      '<div class="ork-dash-card__foot ork-dash-card__foot--inline">' +
      '<a class="ork-dash-link" href="' + esc(claimsHref("tab=open")) + '">Все открытые</a>' +
      '<span class="ork-dash-dot">·</span>' +
      '<a class="ork-dash-link" href="' + esc(claimsHref("sla=overdue")) + '">Просроченные</a></div></section></div>';

    root.innerHTML = kpis + tabs + (tab === "more" ? more : overview);
    if (tab === "overview") {
      var sel = root.querySelector("#ork-dash-cut");
      renderSlice(root, data, sel ? sel.value : "biz");
    }
    bindClicks(root, data);
  }

  function load(ctx) {
    var root = document.getElementById("ork-dash");
    if (!root) return Promise.resolve();
    root.innerHTML = '<p class="ork-dash-muted">Загрузка…</p>';
    return ctx.request("/api/ork/dashboard").then(function (data) {
      render(root, data);
    });
  }

  window.OrkDash = { load: load, render: render };
})();