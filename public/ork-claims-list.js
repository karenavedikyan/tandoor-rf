/* global window, document */
(function () {
  "use strict";

  var STORAGE_KEY = "orkClaimsListV1";
  var DEFAULT_COLS = ["claim", "client", "stage", "due", "status"];
  var QUICK = [
    { id: "sla", value: "overdue", label: "Просрочено" },
    { id: "repeat", value: "1", label: "Повторные" },
    { id: "ctype", value: "ТОП|Ключевой", label: "Ключевые и ТОП" },
    { id: "amount", value: "20000..", label: "Свыше 20 000 ₽" },
    { id: "biz", value: "retail", label: "Розница" },
  ];

  function fieldsForExpert(me) {
    var isExpert = me && me.user && (me.user.orkRoles || []).indexOf("project_expert") >= 0;
    return {
      claim: { id: "claim", label: "Рекламация", group: "Работа", type: "text", pinned: true },
      num: { id: "num", label: "Номер", group: "Работа", type: "text" },
      type: { id: "type", label: "Вид обращения", group: "Работа", type: "list", key: "type_label" },
      stage: { id: "stage", label: "Этап", group: "Работа", type: "list", key: "stage_name" },
      status: { id: "status", label: "Статус", group: "Работа", type: "list" },
      agent: { id: "agent", label: "Агент", group: "Работа", type: "list", empty: "Нет (закрыта)" },
      resp: { id: "resp", label: "Ответственный", group: "Работа", type: "list", hidden: isExpert },
      cause: { id: "cause", label: "Причина", group: "Работа", type: "list" },
      fault: { id: "fault", label: "Чья вина", group: "Работа", type: "list", empty: "Не определена" },
      decision: { id: "decision", label: "Решение", group: "Работа", type: "list", empty: "Не принято" },
      repeat: { id: "repeat", label: "Повтор", group: "Работа", type: "bool" },
      expert: { id: "expert", label: "Эксперт привлечён", group: "Работа", type: "list", empty: "Нет" },
      contr: { id: "contr", label: "Подрядчик SRV", group: "Работа", type: "list", empty: "Не SRV" },
      svc: { id: "svc", label: "Вид услуги SRV", group: "Работа", type: "list", empty: "Не SRV" },
      cat: { id: "cat", label: "Категория", group: "Товар", type: "list" },
      product: { id: "product", label: "Товар", group: "Товар", type: "text" },
      defect: { id: "defect", label: "Дефект", group: "Товар", type: "text" },
      factory: { id: "factory", label: "Фабрика", group: "Товар", type: "list", empty: "Без фабрики" },
      biz: { id: "biz", label: "Направление", group: "Продажи", type: "list" },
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
      inn: { id: "inn", label: "ИНН", group: "Клиент", type: "text", hidden: isExpert },
      phone: { id: "phone", label: "Телефон", group: "Клиент", type: "text", hidden: isExpert },
      sla: { id: "sla", label: "Срок SLA", group: "Сроки и суммы", type: "list", slaLabels: { overdue: "Просрочено", warn: "На грани", ok: "В норме", "": "Закрыта" } },
      amount: { id: "amount", label: "Сумма", group: "Сроки и суммы", type: "number" },
      created: { id: "created", label: "Принята", group: "Сроки и суммы", type: "date" },
      due: { id: "due", label: "Срок", group: "Сроки и суммы", type: "date" },
      closed: { id: "closed", label: "Закрыта", group: "Сроки и суммы", type: "date" },
      month: { id: "month", label: "Месяц приёма", group: "Сроки и суммы", type: "list" },
      waits: { id: "waits", label: "Ждёт согласования у", group: "Согласования", type: "list", empty: "Никого" },
      second: { id: "second", label: "Второй согласующий", group: "Согласования", type: "bool" },
      channel: { id: "channel", label: "Канал решения", group: "Согласования", type: "list", empty: "Решения нет" },
    };
  }

  function readStore() {
    try {
      var raw = window.name && window.name.indexOf(STORAGE_KEY) === 0 ? window.name.slice(STORAGE_KEY.length + 1) : "";
      if (!raw) return { views: [] };
      return JSON.parse(decodeURIComponent(raw));
    } catch (e) {
      return { views: [] };
    }
  }

  function writeStore(data) {
    try {
      window.name = STORAGE_KEY + ":" + encodeURIComponent(JSON.stringify(data));
    } catch (e) { /* ignore */ }
  }

  function parseQuery() {
    var q = new URLSearchParams(window.location.search);
    var out = { cond: {}, cols: null, sort: "due", rev: false, view: "list", tab: "open", q: "", fs: false, cut: "", cut2: "", pm: "n" };
    q.forEach(function (v, k) {
      if (k === "sort") out.sort = v;
      else if (k === "rev" && v === "1") out.rev = true;
      else if (k === "view") out.view = v;
      else if (k === "tab") out.tab = v;
      else if (k === "q") out.q = v;
      else if (k === "fs" && v === "1") out.fs = true;
      else if (k === "cols") out.cols = v.split("|").filter(Boolean);
      else if (k === "cut") out.cut = v;
      else if (k === "cut2") out.cut2 = v;
      else if (k === "pm") out.pm = v;
      else if (fieldsForExpert(null)[k] && !fieldsForExpert(null)[k].hidden) out.cond[k] = v;
    });
    return out;
  }

  function syncQuery(state, fields) {
    var p = new URLSearchParams();
    if (state.tab && state.tab !== "open") p.set("tab", state.tab);
    if (state.q) p.set("q", state.q);
    if (state.sort && state.sort !== "due") p.set("sort", state.sort);
    if (state.rev) p.set("rev", "1");
    if (state.view === "summary") p.set("view", "summary");
    if (state.fs) p.set("fs", "1");
    if (state.cut) p.set("cut", state.cut);
    if (state.cut2) p.set("cut2", state.cut2);
    if (state.pm && state.pm !== "n") p.set("pm", state.pm);
    if (state.cols && state.cols.length) p.set("cols", state.cols.join("|"));
    Object.keys(state.cond).forEach(function (k) {
      if (fields[k] && !fields[k].hidden) p.set(k, state.cond[k]);
    });
    var next = p.toString();
    var url = window.location.pathname + (next ? "?" + next : "");
    if (url !== window.location.pathname + window.location.search) {
      window.history.replaceState(null, "", url);
    }
  }

  function fieldVal(row, f) {
    if (f.id === "claim") return (row.num || "") + " " + (row.amount || "");
    if (f.key) return row[f.key];
  if (f.id === "waits" && Array.isArray(row.waits)) return row.waits.join(", ");
    var v = row[f.id];
    if (f.type === "bool") return v ? "1" : "0";
    if (f.id === "sla" && f.slaLabels) return f.slaLabels[v] || f.slaLabels[""];
    if (v === null || v === undefined || v === "") return f.empty || "";
    return v;
  }

  function matchCond(row, id, expr, fields) {
    if (!expr) return true;
    var f = fields[id];
    if (!f || f.hidden) return true;
    var raw = fieldVal(row, f);
    if (f.type === "text") return String(raw).toLowerCase().indexOf(expr.toLowerCase()) >= 0;
    if (f.type === "bool") return (expr === "1" ? raw === "1" : raw !== "1");
    if (f.type === "number") {
      var parts = expr.split("..");
      var n = Number(row.amount) || 0;
      var lo = parts[0] ? Number(parts[0]) : null;
      var hi = parts[1] ? Number(parts[1]) : null;
      if (lo !== null && !(n >= lo)) return false;
      if (hi !== null && !(n <= hi)) return false;
      return true;
    }
    if (f.type === "date") {
      var t = raw ? new Date(raw).getTime() : NaN;
      if (!Number.isFinite(t)) return false;
      var range = expr.split("..");
      if (range[0]) {
        var a = Date.parse(range[0]);
        if (Number.isFinite(a) && t < a) return false;
      }
      if (range[1]) {
        var b = Date.parse(range[1]);
        if (Number.isFinite(b) && t > b) return false;
      }
      return true;
    }
    if (id === "biz" && expr === "retail") return row.biz_code === "retail";
    if (id === "sla" && expr === "overdue") return row.sla === "overdue";
    var opts = expr.split("|");
    var s = String(raw);
    if (id === "status" && opts.indexOf("Ждёт решения (вас или других)") >= 0) {
      return row.status === "Ждёт вас" || row.status === "Ждёт согласования";
    }
    return opts.some(function (o) { return s === o || (o === "" && !s); });
  }

  function isClosed(row) {
    return Boolean(row.closed);
  }

  function applyTab(row, tab) {
    if (tab === "closed") return isClosed(row);
    if (isClosed(row)) return false;
    if (tab === "waiting_me") return row.waiting_me;
    if (tab === "overdue") return row.sla === "overdue";
    return true;
  }

  function sortRows(rows, sort, rev, fields) {
    var mult = rev ? -1 : 1;
    rows.sort(function (a, b) {
      var av;
      var bv;
      if (sort === "amount" || sort === "repeat") {
        av = Number(a[sort]) || 0;
        bv = Number(b[sort]) || 0;
      } else if (sort === "sla") {
        av = a.sla_due_at || "";
        bv = b.sla_due_at || "";
      } else if (sort === "upd") {
        av = a.updated_at || "";
        bv = b.updated_at || "";
      } else if (fields[sort]) {
        av = fieldVal(a, fields[sort]);
        bv = fieldVal(b, fields[sort]);
      } else {
        av = a[sort];
        bv = b[sort];
      }
      if (av < bv) return -1 * mult;
      if (av > bv) return 1 * mult;
      return 0;
    });
  }

  window.OrkClaimsList = {
    load: function (ctx) {
      var root = document.getElementById("ork-claims");
      if (!root) return Promise.resolve();
      root.innerHTML = '<p class="ork-muted">Загрузка списка…</p>';
      return ctx.request("/api/ork/claims").then(function (data) {
        window.OrkClaimsList.render(ctx, data);
      });
    },
    render: function (ctx, data) {
      var root = document.getElementById("ork-claims");
      if (!root) return;
      var esc = ctx.esc;
      var fmtRub = ctx.fmtRub;
      var me = ctx.meCache;
      var fields = fieldsForExpert(me);
      var state = parseQuery();
      if (!state.cols) state.cols = DEFAULT_COLS.slice();
      state.cols = state.cols.filter(function (id) { return fields[id] && !fields[id].hidden; });
      if (!state.cols.length) state.cols = DEFAULT_COLS.slice();
      var store = readStore();
      var all = data.items || [];
      var tabs = data.tabs || { open: 0, waiting_me: 0, overdue: 0, closed: 0 };

      function filtered() {
        var needle = (state.q || "").trim().toLowerCase();
        return all.filter(function (row) {
          if (!applyTab(row, state.tab)) return false;
          if (needle && !(String(row.num).toLowerCase().indexOf(needle) >= 0 || String(row.client).toLowerCase().indexOf(needle) >= 0)) {
            return false;
          }
          return Object.keys(state.cond).every(function (k) { return matchCond(row, k, state.cond[k], fields); });
        });
      }

      function renderMain() {
        var rows = filtered();
        sortRows(rows, state.sort, state.rev, fields);
        var sum = rows.reduce(function (acc, r) { return acc + (Number(r.amount) || 0); }, 0);
        var condCount = Object.keys(state.cond).length;
        var isExpert = me && me.user && (me.user.orkRoles || []).indexOf("project_expert") >= 0;
        var expertNote = isExpert && me.user.expertCategoryLabels && me.user.expertCategoryLabels.length
          ? " · только ваши категории" : "";

        if (state.fs) document.body.classList.add("ork-claims-fs");
        else document.body.classList.remove("ork-claims-fs");

        var tabBtns = [
          ["open", "Открытые", tabs.open],
          ["waiting_me", "Ждут меня", tabs.waiting_me],
          ["overdue", "Просрочены", tabs.overdue],
          ["closed", "Закрытые", tabs.closed],
        ].map(function (t) {
          var act = state.tab === t[0] ? " ork-subtabs__btn--active" : "";
          return '<button type="button" class="ork-subtabs__btn' + act + '" data-cl-tab="' + t[0] + '">' + esc(t[1]) +
            (t[2] ? '<span class="ork-tab-count">' + t[2] + "</span>" : "") + "</button>";
        }).join("");

        var quickHtml = QUICK.map(function (q) {
          var on = state.cond[q.id] === q.value ? " ork-chip--on" : "";
          return '<button type="button" class="ork-chip' + on + '" data-cl-quick="' + esc(q.id) + '" data-cl-qval="' + esc(q.value) + '">' + esc(q.label) + "</button>";
        }).join("");

        var viewsOpts = (store.views || []).map(function (v, i) {
          return '<option value="' + i + '">' + esc(v.name) + "</option>";
        }).join("");

        var condChips = Object.keys(state.cond).map(function (k) {
          var f = fields[k];
          if (!f) return "";
          return '<span class="ork-chip ork-chip--cond">' + esc(f.label) + ": " + esc(state.cond[k]) +
            '<button type="button" class="ork-chip__x" data-cl-rm="' + esc(k) + '" aria-label="Убрать">×</button></span>';
        }).join("");

        var truncated = data.truncated ? '<p class="ork-muted ork-claims-trunc">Показаны первые 3000</p>' : "";

        var head = '<div class="ork-cl-toolbar' + (state.fs ? " ork-cl-toolbar--fs" : "") + '">' +
          '<div class="ork-cl-row1">' +
          '<input type="search" class="field__input ork-search-input" placeholder="Поиск" value="' + esc(state.q) + '" data-cl-search>' +
          '<span class="ork-muted ork-cl-stats">Показано ' + rows.length + " из " + all.length + " · на сумму " + fmtRub(sum) + expertNote + "</span>" +
          (condCount || state.q ? '<button type="button" class="workspace-button workspace-button--ghost" data-cl-reset>Сбросить · ' + (condCount + (state.q ? 1 : 0)) + "</button>" : "") +
          '<button type="button" class="workspace-button workspace-button--secondary" data-cl-filters>Фильтры' + (condCount ? " " + condCount : "") + "</button>" +
          '<button type="button" class="workspace-button workspace-button--secondary" data-cl-cols>Колонки</button>' +
          '<div class="ork-segment ork-cl-viewseg"><button type="button" data-cl-view="list"' + (state.view === "list" ? ' class="ork-segment__btn ork-segment__btn--active"' : ' class="ork-segment__btn"') + '>Список</button>' +
          '<button type="button" data-cl-view="summary"' + (state.view === "summary" ? ' class="ork-segment__btn ork-segment__btn--active"' : ' class="ork-segment__btn"') + '>Сводка</button></div>' +
          (state.fs ? '<button type="button" class="workspace-button workspace-button--ghost ork-cl-exit" data-cl-fs>Выйти Esc</button>' : '<button type="button" class="workspace-button workspace-button--ghost ork-cl-fs" data-cl-fs>На весь экран</button>') +
          "</div>" +
          '<div class="ork-cl-row2"><div class="ork-subtabs">' + tabBtns + "</div>" +
          '<div class="ork-cl-quick">' + quickHtml +
          (store.views && store.views.length ? '<label class="ork-cl-views">Виды <select data-cl-viewpick><option value="">—</option>' + viewsOpts + "</select></label>" : "") +
          "</div></div>" +
          (condChips ? '<div class="ork-cl-conds">' + condChips + '<button type="button" class="pc-link" data-cl-reset>Сбросить</button></div>' : "") +
          truncated + "</div>";

        var body = state.view === "summary"
          ? window.OrkClaimsList.renderSummary(ctx, rows, state, fields)
          : window.OrkClaimsList.renderTable(ctx, rows, state, fields);

        if (!rows.length) {
          body = '<div class="ork-empty-block"><p>Нет совпадений</p><button type="button" class="workspace-button workspace-button--secondary" data-cl-reset>Сбросить поиск и условия</button></div>';
        }

        root.innerHTML = head + body;
        syncQuery(state, fields);
        window.OrkClaimsList.bind(ctx, root, state, fields, store, function () { renderMain(); }, all);
      }

      renderMain();
    },
    renderTable: function (ctx, rows, state, fields) {
      var esc = ctx.esc;
      var fmtRub = ctx.fmtRub;
      var cols = state.cols;
      var head = cols.map(function (id, idx) {
        var f = fields[id];
        var active = state.sort === id ? " ork-th--sorted" : "";
        var arrow = state.sort === id ? (state.rev ? " ↓" : " ↑") : "";
        var filt = id !== "claim" ? '<button type="button" class="ork-col-filt" data-col-filt="' + esc(id) + '" title="Условие">▾</button>' : "";
        return "<th class=\"ork-th" + active + (idx === 0 ? " ork-th--pin" : "") + "\" data-sort=\"" + esc(id) + "\">" + esc(f ? f.label : id) + arrow + filt + "</th>";
      }).join("");
      var trs = rows.map(function (row) {
        var href = "/ork/claims/" + encodeURIComponent(row.id) + window.location.search;
        var cells = cols.map(function (id, idx) {
          if (id === "claim") {
            var meta = [row.cat, row.type_label, row.amount > 0 ? fmtRub(row.amount) : ""].filter(Boolean).join(" · ");
            return "<td class=\"ork-td-pin\"><a class=\"pc-link\" href=\"" + esc(href) + "\">№" + esc(row.num) + "</a>" +
              (meta ? '<div class="ork-muted">' + esc(meta) + "</div>" : "") + "</td>";
          }
          if (id === "client") {
            var tags = [];
            if (row.client_is_top) tags.push('<span class="ork-tag ork-tag--top">ТОП</span>');
            if (row.client_is_key) tags.push('<span class="ork-tag ork-tag--key">Ключевой</span>');
            if (row.repeat) tags.push('<span class="ork-tag">Повтор</span>');
            if (row.expert === "Да") tags.push('<span class="ork-tag">Эксперт</span>');
            return "<td><a class=\"pc-link\" href=\"" + esc(href) + "\">" + esc(row.client) + "</a> " + tags.join(" ") + "</td>";
          }
          if (id === "stage") {
            return "<td><strong>" + esc(row.stage_name) + "</strong>" + (row.agent ? '<div class="ork-muted">' + esc(row.agent) + "</div>" : "") + "</td>";
          }
          if (id === "due") {
            return "<td>" + window.OrkClaimsList.slaHtml(row) + "</td>";
          }
          if (id === "status") {
            var cls = row.status === "Ждёт вас" ? "ork-status ork-status--waiting-you" : "ork-muted";
            return "<td><span class=\"" + cls + "\">" + esc(row.status) + "</span></td>";
          }
          var val = fieldVal(row, fields[id] || { id: id });
          return "<td>" + esc(val) + "</td>";
        }).join("");
        return "<tr class=\"ork-claim-row\" data-href=\"" + esc(href) + "\">" + cells + "</tr>";
      }).join("");
      return '<div class="ork-table-wrap ork-cl-table-wrap"><table class="ork-table ork-cl-table"><thead><tr>' + head +
        "</tr></thead><tbody>" + trs + "</tbody></table></div>";
    },
    slaHtml: function (row) {
      if (row.closed) return '<span class="ork-muted">Закрыта</span>';
      if (row.sla === "overdue") return '<span class="ork-overdue">Просрочено</span>';
      if (row.sla === "warn" && row.sla_due_at) {
        var left = Math.max(0, new Date(row.sla_due_at).getTime() - Date.now());
        var h = Math.ceil(left / 3600000);
        return '<span class="ork-due ork-due--soon">Осталось ' + h + " ч</span>";
      }
      if (row.sla_due_at) return '<span class="ork-due">' + new Date(row.sla_due_at).toLocaleDateString("ru-RU") + "</span>";
      return '<span class="ork-muted">—</span>';
    },
    renderSummary: function (ctx, rows, state, fields) {
      var esc = ctx.esc;
      var cut = state.cut || "cat";
      var cut2 = state.cut2 || "";
      var pm = state.pm || "n";
      var listFields = Object.keys(fields).filter(function (k) { return fields[k].type === "list" && !fields[k].hidden; });
      var opts = listFields.map(function (k) {
        return '<option value="' + esc(k) + '"' + (cut === k ? " selected" : "") + ">" + esc(fields[k].label) + "</option>";
      }).join("");
      var opts2 = '<option value="">—</option>' + listFields.map(function (k) {
        return '<option value="' + esc(k) + '"' + (cut2 === k ? " selected" : "") + ">" + esc(fields[k].label) + "</option>";
      }).join("");
      var groups = {};
      rows.forEach(function (row) {
        var k1 = fieldVal(row, fields[cut] || { id: cut });
        var k2 = cut2 ? fieldVal(row, fields[cut2] || { id: cut2 }) : "";
        var key = String(k1) + "§" + String(k2);
        if (!groups[key]) groups[key] = { k1: k1, k2: k2, rows: [] };
        groups[key].rows.push(row);
      });
      function metric(gs) {
        var late = gs.rows.filter(function (r) { return r.sla === "overdue"; }).length;
        var sum = gs.rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0);
        var rep = gs.rows.filter(function (r) { return r.repeat; }).length;
        if (pm === "sum") return fmtRub(sum);
        if (pm === "late") return late;
        if (pm === "rep") return gs.rows.length ? Math.round((rep / gs.rows.length) * 100) + "%" : "—";
        return gs.rows.length;
      }
      var fmtRub = ctx.fmtRub;
      var body = Object.keys(groups).sort().map(function (key) {
        var g = groups[key];
        var lateN = g.rows.filter(function (r) { return r.sla === "overdue"; }).length;
        return "<tr data-cut=\"" + esc(String(g.k1)) + "\" data-cut2=\"" + esc(String(g.k2)) + "\"><td>" + esc(g.k1) + (g.k2 ? " / " + esc(g.k2) : "") +
          "</td><td>" + g.rows.length + "</td><td>" + fmtRub(g.rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0)) +
          '</td><td class="' + (lateN ? "ork-overdue" : "") + '">' + lateN + "</td><td>—</td><td>—</td></tr>";
      }).join("");
      return '<div class="ork-cl-summary"><label>Группировать по <select data-cl-cut>' + opts +
        '</select></label> <label>и по <select data-cl-cut2>' + opts2 +
        '</select></label> <label>Показатель <select data-cl-pm>' +
        '<option value="n"' + (pm === "n" ? " selected" : "") + '>Количество</option>' +
        '<option value="sum"' + (pm === "sum" ? " selected" : "") + '>Сумма</option>' +
        '<option value="late"' + (pm === "late" ? " selected" : "") + '>Просрочено</option>' +
        '<option value="rep"' + (pm === "rep" ? " selected" : "") + '>Доля повторов</option>' +
        "</select></label></div>" +
        '<div class="ork-table-wrap"><table class="ork-table"><thead><tr><th>Группа</th><th>Рекламаций</th><th>Сумма</th><th>Просрочено</th><th>Срок</th><th>Повторы</th></tr></thead><tbody>' +
        body + '<tr class="ork-total"><td>Итого</td><td>' + rows.length + "</td><td>" + fmtRub(rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0) ) +
        "</td><td>" + rows.filter(function (r) { return r.sla === "overdue"; }).length + "</td><td>—</td><td>—</td></tr></tbody></table></div>";
    },
    bind: function (ctx, root, state, fields, store, rerender, all) {
      var esc = ctx.esc;
      root.querySelectorAll("[data-cl-tab]").forEach(function (btn) {
        btn.addEventListener("click", function () { state.tab = btn.getAttribute("data-cl-tab"); rerender(); });
      });
      var search = root.querySelector("[data-cl-search]");
      if (search) {
        var timer;
        search.addEventListener("input", function () {
          state.q = search.value;
          clearTimeout(timer);
          timer = setTimeout(rerender, 250);
        });
      }
      root.querySelectorAll("[data-cl-quick]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-cl-quick");
          var val = btn.getAttribute("data-cl-qval");
          if (state.cond[id] === val) delete state.cond[id];
          else state.cond[id] = val;
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-reset]").forEach(function (btn) {
        btn.addEventListener("click", function () { state.cond = {}; state.q = ""; rerender(); });
      });
      root.querySelectorAll("[data-sort]").forEach(function (th) {
        th.addEventListener("click", function (e) {
          if (e.target && e.target.closest && e.target.closest(".ork-col-filt")) return;
          var id = th.getAttribute("data-sort");
          if (state.sort === id) state.rev = !state.rev;
          else { state.sort = id; state.rev = false; }
          rerender();
        });
      });
      root.querySelectorAll(".ork-claim-row").forEach(function (tr) {
        tr.addEventListener("click", function (e) {
          if (e.target.closest("a")) return;
          var href = tr.getAttribute("data-href");
          if (href) window.location.href = href;
        });
      });
      var fsBtn = root.querySelector("[data-cl-fs]");
      if (fsBtn) fsBtn.addEventListener("click", function () { state.fs = !state.fs; rerender(); });
      var exitFs = root.querySelector(".ork-cl-exit");
      if (exitFs) exitFs.addEventListener("click", function () { state.fs = false; rerender(); });
      root.querySelectorAll("[data-cl-view]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          state.view = btn.getAttribute("data-cl-view");
          rerender();
        });
      });
      document.addEventListener("keydown", function onKey(e) {
        if (e.key === "Escape" && state.fs) { state.fs = false; rerender(); }
      });
    },
  };
})();