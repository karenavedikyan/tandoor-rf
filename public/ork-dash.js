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
      var label = String(fieldVal(row, meta.field) || "(пусто)");
      var bucket = map.get(label) || { label: label, n: 0, sum: 0, overdue: 0 };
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

  function claimsHref(query) {
    return "/ork/claims" + (query ? "?" + query : "");
  }

  function renderBar(ok, warn, overdue, total) {
    if (!total) return '<div class="ork-dash-bar ork-dash-bar--empty"></div>';
    var pOk = Math.round((ok / total) * 100);
    var pWarn = Math.round((warn / total) * 100);
    var pOver = Math.max(0, 100 - pOk - pWarn);
    return '<div class="ork-dash-bar" aria-hidden="true">' +
      '<span class="ork-dash-bar__ok" style="width:' + pOk + '%"></span>' +
      '<span class="ork-dash-bar__warn" style="width:' + pWarn + '%"></span>' +
      '<span class="ork-dash-bar__over" style="width:' + pOver + '%"></span></div>';
  }

  function renderShareBar(n, max) {
    var pct = max ? Math.round((n / max) * 100) : 0;
    return '<span class="ork-dash-share"><span class="ork-dash-share__fill" style="width:' + pct + '%"></span></span>';
  }

  function bindClicks(root, data) {
    root.querySelectorAll("[data-dash-link]").forEach(function (el) {
      el.addEventListener("click", function (e) {
        if (el.tagName !== "A") {
          var href = el.getAttribute("data-href");
          if (href) window.location.href = href;
        }
      });
      if (el.tagName === "BUTTON" || el.classList.contains("ork-dash-kpi")) {
        el.style.cursor = "pointer";
      }
    });
    var cutSelect = root.querySelector("#ork-dash-cut");
    if (cutSelect) {
      cutSelect.addEventListener("change", function () {
        renderSlice(root, data, cutSelect.value);
      });
    }
    root.querySelectorAll("[data-dash-tab]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var tab = btn.getAttribute("data-dash-tab");
        setTab(tab);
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
      var q = encodeURIComponent(row.label);
      var param = agg.cutId + "=" + q;
      return '<button type="button" class="ork-dash-slice-row" data-dash-link data-href="' + esc(claimsHref(param)) + '">' +
        '<span class="ork-dash-slice-row__label">' + esc(row.label) + "</span>" +
        renderShareBar(row.n, maxN) +
        '<span class="ork-dash-slice-row__n">' + row.n + "</span>" +
        (row.overdue ? '<span class="ork-dash-slice-row__late">' + row.overdue + " просрочено</span>" : "") +
        '<span class="ork-dash-slice-row__sum">' + esc(fmtAmountShort(row.sum)) + "</span></button>";
    }).join("") || '<p class="ork-dash-muted">Нет открытых рекламаций.</p>';
    var hint = root.querySelector("#ork-dash-slice-hint");
    if (hint) {
      hint.textContent = "открытые: " + agg.total + ", сумма " + fmtAmountShort(agg.totalAmount);
    }
    var sumLinks = root.querySelector("#ork-dash-slice-links");
    if (sumLinks) {
      var cutParam = "view=summary&cut=" + encodeURIComponent(agg.cutId);
      sumLinks.innerHTML =
        '<a class="pc-link" href="' + esc(claimsHref(cutParam)) + '">Свод в списке</a>' +
        ' · <a class="pc-link" href="' + esc(claimsHref(cutParam)) + '">Сводная таблица</a>';
    }
  }

  function render(root, data) {
    if (!root || !data) return;
    var tab = parseTab();
    var s = data.summary || {};
    var kpis =
      '<div class="ork-dash-kpis">' +
      '<a class="ork-dash-kpi" href="' + esc(claimsHref("tab=open")) + '"><span class="ork-dash-kpi__n">' + (s.open || 0) +
      '</span><span class="ork-dash-kpi__l">Открыто</span></a>' +
      '<a class="ork-dash-kpi' + (s.overdue ? " ork-dash-kpi--danger" : "") + '" href="' + esc(claimsHref("sla=overdue")) +
      '"><span class="ork-dash-kpi__n">' + (s.overdue || 0) + '</span><span class="ork-dash-kpi__l">Просрочено</span></a>' +
      '<a class="ork-dash-kpi" href="' + esc(claimsHref("status=" + encodeURIComponent("Ждёт решения (вас или других)"))) +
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

    var normsHtml = (data.sla_norms || []).map(function (n) {
      var total = (n.open || 0);
      var okN = Math.max(0, total - (n.warn || 0) - (n.overdue || 0));
      var onTime = n.on_time_pct_30d != null ? "в срок за 30 дн: " + n.on_time_pct_30d + "%" : "в срок за 30 дн: —";
      var avgLate = n.avg_overdue_ms != null ? " · просрочка в среднем " + fmtDuration(n.avg_overdue_ms) : "";
      return '<button type="button" class="ork-dash-norm" data-dash-link data-href="' + esc(claimsHref("stage=" + encodeURIComponent(n.stage_filter))) + '">' +
        '<div class="ork-dash-norm__head"><div><strong>' + esc(n.title) + '</strong><div class="ork-dash-muted">' + esc(n.subtitle) + "</div></div>" +
        '<div class="ork-dash-norm__nums"><span>' + (n.open || 0) + '</span>' +
        (n.warn ? '<span class="ork-dash-warn">' + n.warn + " на грани</span>" : "") +
        (n.overdue ? '<span class="ork-dash-danger">' + n.overdue + " просрочено</span>" : "") +
        "</div></div>" + renderBar(okN, n.warn || 0, n.overdue || 0, total || 1) +
        '<div class="ork-dash-muted">' + esc(onTime + avgLate) + "</div></button>";
    }).join("");

    var overview =
      '<div class="ork-dash-grid ork-dash-grid--overview">' +
      '<section class="ork-dash-card"><div class="ork-dash-card__head"><h2>Разрезы</h2><span class="ork-dash-muted" id="ork-dash-slice-hint"></span></div>' +
      '<label class="ork-dash-field"><span class="ork-dash-muted">Разрез</span><select id="ork-dash-cut" class="workspace-input">' + cutOptions + "</select></label>" +
      '<div id="ork-dash-slice-rows" class="ork-dash-slice-rows"></div>' +
      '<div class="ork-dash-card__foot" id="ork-dash-slice-links"></div></section>' +
      '<section class="ork-dash-card"><h2>Просрочки по нормам</h2><div class="ork-dash-norms">' + normsHtml + "</div></section></div>";

    var stageMax = 0;
    (data.stages || []).forEach(function (st) { if (st.count > stageMax) stageMax = st.count; });
    var stagesHtml = (data.stages || []).map(function (st) {
      return '<button type="button" class="ork-dash-stage-row" data-dash-link data-href="' + esc(claimsHref("stage=" + encodeURIComponent(st.stage_name))) + '">' +
        '<span class="ork-dash-stage-row__code">' + esc(st.code) + "</span>" +
        '<span class="ork-dash-stage-row__title">' + esc(st.title) + "</span>" +
        renderShareBar(st.count, stageMax) +
        '<span class="ork-dash-stage-row__n">' + st.count + "</span>" +
        (st.overdue ? '<span class="ork-dash-danger">' + st.overdue + " просрочено</span>" : "") +
        "</button>";
    }).join("");

    var agentMax = 0;
    (data.agents || []).forEach(function (a) { if (a.count > agentMax) agentMax = a.count; });
    var agentsHtml = (data.agents || []).map(function (a) {
      return '<button type="button" class="ork-dash-agent-row" data-dash-link data-href="' + esc(claimsHref("agent=" + encodeURIComponent(a.title))) + '">' +
        '<span class="ork-dash-agent-row__title">' + esc(a.title) + "</span>" +
        renderShareBar(a.count, agentMax) +
        '<span class="ork-dash-agent-row__n">' + a.count + "</span>" +
        (a.overdue ? '<span class="ork-dash-danger">' + a.overdue + " просрочено</span>" : "") +
        (a.waiting_you ? '<span class="ork-dash-warn">' + a.waiting_you + " ждут вас</span>" : "") +
        "</button>";
    }).join("") || '<p class="ork-dash-muted">Нет открытых задач агентов.</p>';

    var m = data.more || {};
    var appr = data.approvers || [];
    var apprMax = appr[0] ? appr[0].avg_ms : 0;
    var apprRows = appr.map(function (p) {
      var total = p.ok + p.edit + p.no;
      return '<div class="ork-dash-appr-row">' +
        '<div class="ork-dash-appr-row__who"><strong>' + esc(p.name) + '</strong><div class="ork-dash-muted">' + esc(p.role) + "</div></div>" +
        '<span class="ork-dash-appr-row__n">' + p.decisions + "</span>" +
        '<div class="ork-dash-appr-row__time"><span>' + esc(fmtDuration(p.avg_ms)) + "</span>" + renderShareBar(p.avg_ms, apprMax || 1) + "</div>" +
        '<div class="ork-dash-appr-row__mix">' + renderBar(p.ok, p.edit, p.no, total || 1) +
        '<span class="ork-dash-muted">' + p.ok + " / " + p.edit + " / " + p.no + ", %</span></div></div>";
    }).join("");

    var tot = data.approver_totals || {};
    var more =
      '<div class="ork-dash-more-kpis">' +
      '<a class="ork-dash-mini-kpi" href="' + esc(claimsHref("sla=warn")) + '"><span class="ork-dash-warn ork-dash-mini-kpi__n">' + (m.warn || 0) +
      '</span><span>Меньше 25% до срока</span></a>' +
      '<div class="ork-dash-mini-kpi"><span class="ork-dash-mini-kpi__n">' + esc(fmtDuration(m.avg_approval_ms)) +
      '</span><span>Среднее согласование, 30 дн</span></div>' +
      '<div class="ork-dash-mini-kpi"><span class="ork-dash-mini-kpi__n">' + (m.closed_30d || 0) +
      '</span><span>Закрыто за 30 дн</span></div></div>' +
      '<div class="ork-dash-grid ork-dash-grid--more">' +
      '<section class="ork-dash-card"><h2>Рекламации по этапам</h2>' + stagesHtml + "</section>" +
      '<section class="ork-dash-card"><h2>Нагрузка агентов</h2>' + agentsHtml +
      '<div class="ork-dash-card__foot"><a class="pc-link" href="' + esc(claimsHref("tab=open")) + '">Все открытые</a> · ' +
      '<a class="pc-link" href="' + esc(claimsHref("sla=overdue")) + '">Просроченные</a></div></section>' +
      '<section class="ork-dash-card ork-dash-card--wide"><div class="ork-dash-card__head"><h2>Среднее время согласования по людям</h2>' +
      '<span class="ork-dash-muted">30 дней</span></div>' + apprRows +
      '<div class="ork-dash-appr-total"><span>Всего за 30 дней: ' + (tot.decisions || 0) + " решений</span>" +
      renderBar(Math.round((tot.ok_pct || 0) * (tot.decisions || 0) / 100), Math.round((tot.edit_pct || 0) * (tot.decisions || 0) / 100), Math.round((tot.no_pct || 0) * (tot.decisions || 0) / 100), tot.decisions || 1) +
      '<span class="ork-dash-muted">Ок ' + (tot.ok_pct || 0) + "% · Правка " + (tot.edit_pct || 0) + "% · Нет " + (tot.no_pct || 0) + "%</span></div></section></div>";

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