/* global window, document */
(function () {
  "use strict";

  var STORAGE_KEY = "orkClaimsListV1";
  var DEFAULT_COLS = ["claim", "client", "stage", "due", "status"];
  var GROUP_ORDER = ["Работа", "Товар", "Продажи", "Клиент", "Сроки и суммы", "Согласования"];
  var QUICK = [
    { id: "sla", value: "overdue", label: "Просрочено" },
    { id: "repeat", value: "1", label: "Повторные" },
    { id: "ctype", value: "ТОП|Ключевой", label: "Ключевые и ТОП" },
    { id: "amount", value: "20000..", label: "Свыше 20 000 ₽" },
    { id: "biz", value: "retail", label: "Розница" },
  ];
  var SORT_OPTS = [
    { id: "due", label: "Срок" },
    { id: "num", label: "Номер" },
    { id: "amount", label: "Сумма" },
    { id: "upd", label: "Обновлено" },
    { id: "client", label: "Клиент" },
    { id: "stage", label: "Этап" },
    { id: "status", label: "Чей ход" },
  ];
  var PM_OPTS = [
    { id: "n", label: "Количество" },
    { id: "sum", label: "Сумма" },
    { id: "late", label: "Просрочено" },
    { id: "avg", label: "Средний срок решения" },
    { id: "rep", label: "Доля повторов" },
  ];

  function renderAgentQuestionBanner(esc, items) {
    if (!items || !items.length) return "";
    var rows = items
      .map(function (it) {
        var action = it.kind === "client_text" ? "выбрать текст клиенту" : "ответить на вопрос";
        return (
          '<a class="ork-cl-aq-banner__item" href="/ork/claims/' +
          esc(it.claim_id) +
          '"><span class="ork-cl-aq-banner__line1">№' +
          esc(it.claim_no) +
          " · " +
          esc(action) +
          '</span><span class="ork-cl-aq-banner__line2">' +
          esc(it.question_preview || "") +
          "</span></a>"
        );
      })
      .join("");
    return (
      '<section class="ork-cl-aq-banner" aria-label="Вопросы агента">' +
      '<p class="ork-cl-aq-banner__title">Агент ждёт ответа · ' +
      items.length +
      "</p>" +
      rows +
      "</section>"
    );
  }

  var ui = {
    panel: null, colPop: null, colPopAnchor: null, colsDraft: null, escBound: false,
    fpGroupsOpen: false, fpFieldPick: null, fpSearch: "", docClickBound: false, colPopLayoutBound: false,
    saveViewOpen: null, selectedViewIdx: "",
    newClaimOpen: false, newClaimClientQ: "", newClaimClientPick: null, newClaimStatus: "",
    viewMenuOpen: false,
    refreshListener: false,
    autoRefreshBound: false,
    refreshInFlight: false,
  };
  var allRowsCache = [];
  var listCapabilities = { archive_actions: false, manage_deleted: false };
  var rowSelection = { ids: {}, tab: "" };
  var lifecycleModal = null;
  var LIST_EMPTY_TOKEN = "__empty__";

  function rowIsArchiveTab(row) {
    return row.list_bucket === "archive";
  }

  function rowIsDeleted(row) {
    return Boolean(row.deleted_at);
  }

  function formatMskDateShort(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
  }

  function daysUntil(iso) {
    if (!iso) return null;
    var t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    return Math.max(0, Math.ceil((t - Date.now()) / 86400000));
  }

  function shortPersonList(name) {
    if (!name) return "";
    var p = String(name).trim().split(/\s+/);
    if (p.length < 2) return p[0] || "";
    return p[0] + " " + (p[1] ? p[1].charAt(0) + "." : "") + (p[2] ? " " + p[2].charAt(0) + "." : "");
  }

  function selectedIds() {
    return Object.keys(rowSelection.ids).filter(function (k) { return rowSelection.ids[k]; });
  }

  function resetSelectionForTab(tab) {
    rowSelection.ids = {};
    rowSelection.tab = tab;
  }

  function pruneSelection(visibleRows) {
    var vis = {};
    visibleRows.forEach(function (r) { vis[r.id] = true; });
    Object.keys(rowSelection.ids).forEach(function (id) {
      if (!vis[id]) delete rowSelection.ids[id];
    });
  }

  function buildFieldsContext(me) {
    var isExpert = me && me.user && (me.user.orkRoles || []).indexOf("project_expert") >= 0;
    var fields = {
      claim: { id: "claim", label: "Рекламация · сумма", group: "Работа", type: "text", pinned: true, noFilter: true },
      num: { id: "num", label: "Номер", group: "Работа", type: "text" },
      type: { id: "type", label: "Вид обращения", group: "Работа", type: "list", key: "type_label" },
      stage: { id: "stage", label: "Этап", group: "Работа", type: "list", key: "stage_name" },
      status: { id: "status", label: "Чей ход", group: "Работа", type: "list",
        extraList: ["Ждёт решения (вас или других)"] },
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
      sla: { id: "sla", label: "Срок SLA", group: "Сроки и суммы", type: "list",
        slaLabels: { overdue: "Просрочено", warn: "На грани", ok: "В норме", "": "Закрыта" } },
      amount: { id: "amount", label: "Сумма", group: "Сроки и суммы", type: "number" },
      created: { id: "created", label: "Принята", group: "Сроки и суммы", type: "date" },
      due: { id: "due", label: "Срок", group: "Сроки и суммы", type: "date" },
      closed: { id: "closed", label: "Закрыта", group: "Сроки и суммы", type: "date" },
      month: { id: "month", label: "Месяц приёма", group: "Сроки и суммы", type: "list" },
      waits: { id: "waits", label: "Ждёт согласования у", group: "Согласования", type: "list", empty: "Никого" },
      second: { id: "second", label: "Второй согласующий", group: "Согласования", type: "bool" },
      channel: { id: "channel", label: "Канал решения", group: "Согласования", type: "list", empty: "Решения нет" },
    };
    return {
      fields: fields,
      isExpert: isExpert,
      expertCats: isExpert && me && me.user && me.user.expertCategoryLabels ? me.user.expertCategoryLabels : null,
    };
  }

  function fieldKeys(fields, opts) {
    opts = opts || {};
    return Object.keys(fields).filter(function (k) {
      var f = fields[k];
      if (!f || typeof f !== "object" || !f.id) return false;
      if (f.hidden) return false;
      if (opts.noFilter && f.noFilter) return false;
      if (opts.type && f.type !== opts.type) return false;
      return true;
    });
  }

  function colsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function readStore() {
    try {
      var raw = window.name && window.name.indexOf(STORAGE_KEY) === 0 ? window.name.slice(STORAGE_KEY.length + 1) : "";
      if (!raw) return { views: [], scrollY: 0, listQuery: "" };
      var p = JSON.parse(decodeURIComponent(raw));
      if (!p.views) p.views = [];
      return p;
    } catch (e) {
      return { views: [], scrollY: 0, listQuery: "" };
    }
  }

  function writeStore(data) {
    try {
      window.name = STORAGE_KEY + ":" + encodeURIComponent(JSON.stringify(data));
    } catch (e) { /* ignore */ }
  }

  function fieldIds() {
    return fieldKeys(buildFieldsContext(null).fields, {});
  }

  function parseQuery(me) {
    var fields = buildFieldsContext(me).fields;
    var q = new URLSearchParams(window.location.search);
    var out = {
      cond: {}, cols: null, sort: "due", rev: false, view: "list", tab: "open", q: "", fs: false,
      cut: "cat", cut2: "", pm: "n", archdel: false,
    };
    q.forEach(function (v, k) {
      if (k === "sort") out.sort = v;
      else if (k === "rev" && v === "1") out.rev = true;
      else if (k === "view") out.view = v;
      else if (k === "tab") out.tab = v;
      else if (k === "q") out.q = v;
      else if (k === "fs" && v === "1") out.fs = true;
      else if (k === "cols") out.cols = v.split("|").filter(Boolean);
      else if (k === "cut" && v) out.cut = v;
      else if (k === "cut2") out.cut2 = v;
      else if (k === "pm") out.pm = v;
      else if (k === "archdel" && v === "1") out.archdel = true;
      else if (fields[k] && !fields[k].hidden) out.cond[k] = v;
    });
    return out;
  }

  function syncQuery(state, fields) {
    var p = new URLSearchParams();
    if (state.tab && state.tab !== "open") p.set("tab", state.tab);
    if (state.archdel) p.set("archdel", "1");
    if (state.q) p.set("q", state.q);
    if (state.sort && state.sort !== "due") p.set("sort", state.sort);
    if (state.rev) p.set("rev", "1");
    if (state.view === "summary") {
      p.set("view", "summary");
      if (state.cut && state.cut !== "cat") p.set("cut", state.cut);
      if (state.cut2) p.set("cut2", state.cut2);
      if (state.pm && state.pm !== "n") p.set("pm", state.pm);
    }
    if (state.fs) p.set("fs", "1");
    if (state.cols && !colsEqual(state.cols, DEFAULT_COLS)) p.set("cols", state.cols.join("|"));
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
    if (!f) return "";
    if (f.id === "claim") return (row.num || "") + " " + (row.amount || "");
    if (f.key) return row[f.key];
    if (f.id === "waits" && Array.isArray(row.waits)) return row.waits.join(", ");
    var v = row[f.id];
    if (f.type === "bool") return v ? "1" : "0";
    if (f.id === "sla" && f.slaLabels) return f.slaLabels[v] || f.slaLabels[""];
    if (v === null || v === undefined || v === "") return f.empty || "";
    return v;
  }

  function fieldDisplayVal(row, f) {
    if (!f) return "—";
    if (f.type === "bool") return row[f.id] ? "Да" : "Нет";
    if (f.key) {
      var kv = row[f.key];
      if (kv === null || kv === undefined || kv === "") return "—";
      return String(kv);
    }
    if (f.id === "waits" && Array.isArray(row.waits)) {
      return row.waits.length ? row.waits.join(", ") : "—";
    }
    var v = row[f.id];
    if (f.id === "sla" && f.slaLabels) {
      var sla = f.slaLabels[v] || f.slaLabels[""];
      return sla ? String(sla) : "—";
    }
    if (v === null || v === undefined || v === "") return "—";
    return String(v);
  }

  function condFieldLabel(f) {
    if (!f) return "";
    if (f.id === "sla") return "Срок";
    return f.label;
  }

  function condExprDisplay(f, expr) {
    if (!f || !expr) return expr || "";
    if (expr === LIST_EMPTY_TOKEN) return f.empty || "—";
    if (f.type === "bool") return expr === "1" ? "Да" : "Нет";
    if (f.id === "sla" && f.slaLabels) {
      return expr.split("|").map(function (part) {
        return f.slaLabels[part] || part;
      }).join(", ");
    }
    return expr.split("|").map(function (part) {
      if (part === LIST_EMPTY_TOKEN) return f.empty || "—";
      return part;
    }).join(", ");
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
    return opts.some(function (o) {
      if (o === LIST_EMPTY_TOKEN) {
        var emptyRaw = fieldVal(row, f);
        return emptyRaw === "" || emptyRaw === null || emptyRaw === undefined;
      }
      return s === o || (o === "" && !s);
    });
  }

  function isClosed(row) { return Boolean(row.closed); }

  function applyTab(row, tab) {
    if (tab === "arch") return rowIsArchiveTab(row);
    if (rowIsArchiveTab(row)) return false;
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
      } else if (sort === "sla" || sort === "due") {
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

  function claimMetaLineHtml(esc, fmtRub, row) {
    var parts = [row.cat, row.type_label].filter(Boolean);
    var prefix = parts.map(function (p) { return esc(p); }).join(" · ");
    var amt = row.amount > 0 ? fmtRub(row.amount).replace(/\s/g, "\u00a0") : "";
    if (!prefix && !amt) return "";
    if (prefix && amt) {
      return '<div class="ork-cl-meta ork-cl-meta--claim"><span class="ork-cl-meta__prefix">' + prefix +
        '</span><span class="ork-cl-meta__tail"><span class="ork-cl-meta__sep">\u00a0·\u00a0</span><span class="ork-cl-meta__amt">' + esc(amt) + "</span></span></div>";
    }
    if (prefix) return '<div class="ork-cl-meta ork-cl-meta--claim"><span class="ork-cl-meta__prefix">' + prefix + "</span></div>";
    return '<div class="ork-cl-meta ork-cl-meta--claim"><span class="ork-cl-meta__tail"><span class="ork-cl-meta__amt">' + esc(amt) + "</span></span></div>";
  }

  function fmtDuration(ms) {
    if (!(ms > 0)) return "0 мин";
    var m = Math.floor(ms / 60000);
    var h = Math.floor(m / 60);
    var d = Math.floor(h / 24);
    m %= 60;
    h %= 24;
    var parts = [];
    if (d) parts.push(d + " дн");
    if (h) parts.push(h + " ч");
    if (m || !parts.length) parts.push(m + " мин");
    return parts.join(" ");
  }

  var SUMMARY_EMPTY_LABEL = "не указано";
  var STAGE_CODES_ORDER = ["P1", "P2", "P3", "M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5", "P4", "P5", "P6", "P7"];
  var SLA_SORT_ORDER = { overdue: 0, warn: 1, ok: 2, "": 3 };
  var STATUS_SORT_ORDER = { "Ждёт вас": 0, "Ждёт согласования": 1, "В работе": 2, Закрыта: 3 };
  var CTYPE_SORT_ORDER = { ТОП: 0, Ключевой: 1, Обычный: 2 };

  function stageSortKey(code) {
    if (!code) return 99999;
    var idx = STAGE_CODES_ORDER.indexOf(code);
    return idx >= 0 ? idx : 500;
  }

  function summaryFieldSortKey(fieldId, row) {
    if (fieldId === "stage") return stageSortKey(row.stage);
    if (fieldId === "sla") return SLA_SORT_ORDER[row.sla] != null ? SLA_SORT_ORDER[row.sla] : 50;
    if (fieldId === "status") return STATUS_SORT_ORDER[row.status] != null ? STATUS_SORT_ORDER[row.status] : 50;
    if (fieldId === "ctype") return CTYPE_SORT_ORDER[row.ctype] != null ? CTYPE_SORT_ORDER[row.ctype] : 50;
    return null;
  }

  function fieldUsesOrderedGroups(fieldId) {
    return fieldId === "stage" || fieldId === "sla" || fieldId === "status" || fieldId === "ctype";
  }

  function summaryBucket(row, fieldId, fields) {
    var f = fields[fieldId];
    var sortKey = summaryFieldSortKey(fieldId, row);
    if (!f) return { label: SUMMARY_EMPTY_LABEL, filter: "", empty: true, sortKey: sortKey != null ? 99998 : null };
    var raw = f.key ? row[f.key] : row[f.id];
    if (f.id === "waits" && Array.isArray(row.waits)) raw = row.waits.length ? row.waits.join(", ") : "";
    if (raw === null || raw === undefined || raw === "") {
      return {
        label: SUMMARY_EMPTY_LABEL,
        filter: LIST_EMPTY_TOKEN,
        empty: true,
        sortKey: sortKey != null ? 99998 : null,
      };
    }
    var label = String(raw);
    return {
      label: label,
      filter: label,
      empty: false,
      sortKey: sortKey,
    };
  }

  function p4ResolveMs(row) {
    if (!row.p4_at || !row.created) return NaN;
    var end = new Date(row.p4_at).getTime();
    var start = new Date(row.created).getTime();
    if (!Number.isFinite(end) || !Number.isFinite(start) || end <= start) return NaN;
    return end - start;
  }

  function avgP4Duration(rows) {
    var acc = 0;
    var n = 0;
    rows.forEach(function (row) {
      var ms = p4ResolveMs(row);
      if (Number.isFinite(ms)) { acc += ms; n += 1; }
    });
    return n ? acc / n : NaN;
  }

  function fmtSummaryNum(n) {
    return n > 0 ? String(n) : "—";
  }

  function fmtMoneyShort(n, fmtRub) {
    if (!(n > 0)) return "—";
    if (n >= 1000000) return (Math.round(n / 100000) / 10).toString().replace(".", ",") + " млн ₽";
    if (n >= 1000) return Math.round(n / 1000) + " тыс ₽";
    return fmtRub(n);
  }

  function metricRaw(rows, pm) {
    if (pm === "sum") return rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0);
    if (pm === "late") return rows.filter(function (r) { return r.sla === "overdue"; }).length;
    if (pm === "avg") return avgP4Duration(rows);
    if (pm === "rep") {
      if (!rows.length) return 0;
      return Math.round((rows.filter(function (r) { return r.repeat; }).length / rows.length) * 100);
    }
    return rows.length;
  }

  function metricCellText(val, pm, fmtRub) {
    if (pm === "sum") return fmtMoneyShort(val, fmtRub);
    if (pm === "late") return val > 0 ? String(val) : "—";
    if (pm === "avg") return Number.isFinite(val) ? fmtDuration(val) : "—";
    if (pm === "rep") return val > 0 ? val + "%" : "—";
    return val > 0 ? String(val) : "—";
  }

  function sortSummaryKeys(keys, groups, cut) {
    var ordered = fieldUsesOrderedGroups(cut);
    keys.sort(function (a, b) {
      var ga = groups[a];
      var gb = groups[b];
      if (ga.empty !== gb.empty) return ga.empty ? 1 : -1;
      if (ordered && ga.sortKey != null && gb.sortKey != null) {
        var sk = ga.sortKey - gb.sortKey;
        if (sk) return sk;
        return ga.label.localeCompare(gb.label, "ru");
      }
      var ca = ga.rows.length;
      var cb = gb.rows.length;
      if (ca !== cb) return cb - ca;
      return ga.label.localeCompare(gb.label, "ru");
    });
  }

  function summaryFootnote(isExpert, twoAxis, pmLabel) {
    var base = twoAxis
      ? "Показатель: " + pmLabel + ". Считается по текущим условиям. Красным отмечены ячейки с просрочкой."
      : "Считается по текущим условиям. Срок решения: от приёма до P4. Повторы: доля повторных обращений.";
    if (isExpert) base += " Только ваши категории.";
    return base;
  }

  function listValues(rows, fieldId, fields, expertCats) {
    var f = fields[fieldId];
    if (!f) return [];
    var set = {};
    rows.forEach(function (row) {
      var v = fieldVal(row, f);
      if (v) set[String(v)] = true;
    });
    var arr = Object.keys(set).sort(function (a, b) { return a.localeCompare(b, "ru"); });
    if (f.extraList) arr = f.extraList.concat(arr.filter(function (x) { return f.extraList.indexOf(x) < 0; }));
    if (fieldId === "cat" && expertCats) {
      arr = arr.filter(function (v) { return expertCats.indexOf(v) >= 0; });
    }
    return arr;
  }

  function tabRowsForState(state) {
    return allRowsCache.filter(function (row) { return applyTab(row, state.tab); });
  }

  function listValueEntries(rows, fieldId, fields, expertCats) {
    var f = fields[fieldId];
    if (!f) return [];
    var counts = {};
    rows.forEach(function (row) {
      var raw = fieldVal(row, f);
      var empty = raw === "" || raw === null || raw === undefined;
      var key = empty ? LIST_EMPTY_TOKEN : String(raw);
      counts[key] = (counts[key] || 0) + 1;
    });
    var keys = Object.keys(counts);
    keys.sort(function (a, b) {
      if (a === LIST_EMPTY_TOKEN) return 1;
      if (b === LIST_EMPTY_TOKEN) return -1;
      return a.localeCompare(b, "ru");
    });
    return keys.map(function (key) {
      return {
        store: key,
        label: key === LIST_EMPTY_TOKEN ? (f.empty || "—") : key,
        count: counts[key],
      };
    });
  }

  function removeColPopoverPortal() {
    var el = document.getElementById("ork-colpop-portal");
    if (el) el.remove();
  }

  function bindCondWidgets(root) {
    root.querySelectorAll("[data-cond-bool-set]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var id = btn.getAttribute("data-cond-bool-set");
        var val = btn.getAttribute("data-val");
        var wrap = btn.closest("[data-cond-bool-wrap]");
        if (!wrap) return;
        var hid = wrap.querySelector('[data-cond-bool-val="' + id + '"]');
        if (hid) hid.value = val;
        wrap.querySelectorAll("[data-cond-bool-set]").forEach(function (b) {
          b.classList.toggle("ork-bool3__btn--on", b === btn);
        });
      });
    });
    root.querySelectorAll("[data-cond-preset]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var pid = btn.getAttribute("data-cond-pid");
        var pr = datePresetRange(btn.getAttribute("data-cond-preset"));
        var lo = root.querySelector('[data-cond-lo="' + pid + '"]');
        var hi = root.querySelector('[data-cond-hi="' + pid + '"]');
        if (lo) lo.value = pr.lo;
        if (hi) hi.value = pr.hi;
      });
    });
    root.querySelectorAll("[data-cond-val-search]").forEach(function (inp) {
      inp.addEventListener("input", function () {
        var fid = inp.getAttribute("data-cond-val-search");
        var q = inp.value.toLowerCase().trim();
        var list = root.querySelector('[data-cond-list="' + fid + '"]');
        if (!list) return;
        list.querySelectorAll(".ork-cond-opt").forEach(function (lab) {
          var t = lab.getAttribute("data-cond-opt-q") || "";
          lab.style.display = !q || t.indexOf(q) >= 0 ? "" : "none";
        });
        list.querySelectorAll(".ork-cond-stage-hd").forEach(function (hd) {
          var sib = hd.nextElementSibling;
          var any = false;
          while (sib && !sib.classList.contains("ork-cond-stage-hd")) {
            if (sib.classList.contains("ork-cond-opt") && sib.style.display !== "none") any = true;
            sib = sib.nextElementSibling;
          }
          hd.style.display = any ? "" : "none";
        });
      });
    });
  }

  function datePresetRange(kind) {
    var now = new Date();
    var y = now.getFullYear();
    var m = now.getMonth();
    var d = now.getDate();
    function iso(dt) { return dt.toISOString().slice(0, 10); }
    if (kind === "today") return { lo: iso(now), hi: iso(now) };
    if (kind === "week") {
      var day = now.getDay();
      var diff = day === 0 ? 6 : day - 1;
      var mon = new Date(y, m, d - diff);
      var sun = new Date(y, m, d - diff + 6);
      return { lo: iso(mon), hi: iso(sun) };
    }
    if (kind === "month") return { lo: iso(new Date(y, m, 1)), hi: iso(new Date(y, m + 1, 0)) };
    if (kind === "quarter") {
      var q = Math.floor(m / 3);
      return { lo: iso(new Date(y, q * 3, 1)), hi: iso(new Date(y, q * 3 + 3, 0)) };
    }
    return { lo: "", hi: "" };
  }

  function listScrollTop() {
    var sc = document.querySelector(".ork-cl-fs-scroll");
    return sc ? sc.scrollTop : window.scrollY;
  }

  function setListScrollTop(y) {
    var sc = document.querySelector(".ork-cl-fs-scroll");
    if (sc) sc.scrollTop = y;
    else window.scrollTo(0, y);
  }

  function persistNav(store) {
    store.scrollY = listScrollTop();
    store.listQuery = window.location.search;
    writeStore(store);
  }

  function claimsListRefreshPaused() {
    if (ui.lifecycleModal) return true;
    if (selectedIds().length > 0) return true;
    if (ui.viewMenuOpen) return true;
    if (ui.panel) return true;
    if (ui.colPop) return true;
    if (ui.newClaimOpen) return true;
    return false;
  }

  function fetchClaimsListPayload(ctx) {
    return Promise.all([
      ctx.request("/api/ork/claims"),
      ctx.request("/api/ork/agent-questions/open").catch(function () {
        return { items: [] };
      }),
    ]).then(function (parts) {
      var data = parts[0];
      data.open_agent_questions = (parts[1] && parts[1].items) || [];
      return data;
    });
  }

  function bindClaimsListAutoRefresh(ctx) {
    if (ui.autoRefreshBound) return;
    ui.autoRefreshBound = true;
    document.addEventListener("visibilitychange", function () {
      if (document.hidden || !window.__orkClaimsListCtx || !window.OrkClaimsList) return;
      window.OrkClaimsList.refresh(window.__orkClaimsListCtx);
    });
    setInterval(function () {
      if (document.hidden || !window.__orkClaimsListCtx || !window.OrkClaimsList) return;
      window.OrkClaimsList.refresh(window.__orkClaimsListCtx);
    }, 60000);
  }

  function condCountOf(state) {
    return Object.keys(state.cond || {}).length;
  }

  function hasFilterActivity(state) {
    return Boolean((state.q || "").trim()) || condCountOf(state) > 0;
  }

  function saveViewSnapshot(state) {
    return {
      tab: state.tab,
      q: state.q,
      sort: state.sort,
      rev: state.rev,
      cond: Object.assign({}, state.cond),
      cols: state.cols.slice(),
      view: state.view,
      cut: state.cut,
      cut2: state.cut2,
      pm: state.pm,
    };
  }

  function saveViewFormHtml(esc, place, condCount) {
    if (!condCount) return "";
    if (ui.saveViewOpen !== place) {
      return '<button type="button" class="pc-link ork-cl-save-view-link" data-cl-save-open="' + esc(place) + '">Сохранить вид</button>';
    }
    return '<span class="ork-cl-save-view-form">' +
      '<input type="text" class="field__input ork-cl-save-view-inp" placeholder="Название" data-cl-save-inp maxlength="80" autocomplete="off">' +
      '<button type="button" class="workspace-button workspace-button--secondary ork-cl-save-view-btn" data-cl-save-ok data-cl-save-place="' + esc(place) + '">Сохранить</button></span>';
  }

  function applyViewSnapshot(state, snap) {
    if (!snap) return;
    state.tab = snap.tab || "open";
    state.q = snap.q || "";
    state.sort = snap.sort || "due";
    state.rev = Boolean(snap.rev);
    state.cond = Object.assign({}, snap.cond || {});
    state.cols = (snap.cols || DEFAULT_COLS).slice();
    state.view = snap.view || "list";
    state.cut = snap.cut || "cat";
    state.cut2 = snap.cut2 || "";
    state.pm = snap.pm || "n";
  }

  function normalizeCols(draft, fields) {
    var cols = draft.filter(function (id) { return id === "claim" || fields[id]; });
    if (cols.indexOf("claim") !== 0) {
      cols = ["claim"].concat(cols.filter(function (c) { return c !== "claim"; }));
    }
    return cols;
  }

  function applyColsDraft(state, fields, draft) {
    state.cols = normalizeCols(draft, fields);
    ui.colsDraft = state.cols.slice();
  }

  function lifecycleListPreview(esc, rows, max) {
    var show = rows.slice(0, max || 4);
    var lines = show.map(function (r) { return "№" + r.num + " · " + (r.client || ""); });
    if (rows.length > show.length) lines.push("и ещё " + (rows.length - show.length));
    return lines.map(function (l) { return "<li>" + esc(l) + "</li>"; }).join("");
  }

  function renderLifecycleModalHtml(esc, me) {
    if (!lifecycleModal || !window.OrkClaimLifecycleUi) return "";
    return window.OrkClaimLifecycleUi.renderModalHtml(esc, lifecycleModal, me);
  }

  function bindEsc(state, rerender) {
    if (ui.escBound) return;
    ui.escBound = true;
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (lifecycleModal) { lifecycleModal = null; rerender(); return; }
      if (ui.colPop) { ui.colPop = null; ui.colPopAnchor = null; rerender(); return; }
      if (ui.panel === "cols") { ui.panel = null; ui.colsDraft = null; rerender(); return; }
      if (ui.panel === "filters") { ui.panel = null; ui.fpFieldPick = null; rerender(); return; }
      if (state.fs) { state.fs = false; rerender(); }
    });
  }

  window.OrkClaimsList = {
    load: function (ctx, opts) {
      opts = opts || {};
      var root = document.getElementById("ork-claims");
      if (!root) return Promise.resolve();
      try {
        var savedFlash = sessionStorage.getItem("orkListFlash");
        if (savedFlash) {
          ui.listFlash = savedFlash;
          sessionStorage.removeItem("orkListFlash");
        }
      } catch (e) { /* ignore */ }
      var preserveViewMenu = ui.viewMenuOpen;
      var hadShell = Boolean(root.querySelector(".ork-cl-shell, .ork-cl-shell--fs"));
      if (!hadShell && !opts.soft) root.innerHTML = '<p class="ork-muted">Загрузка списка…</p>';
      return fetchClaimsListPayload(ctx).then(function (data) {
        ui.viewMenuOpen = preserveViewMenu;
        window.OrkClaimsList.render(ctx, data);
        bindClaimsListAutoRefresh(ctx);
      });
    },
    refresh: function (ctx) {
      var root = document.getElementById("ork-claims");
      if (!root) return Promise.resolve();
      if (claimsListRefreshPaused() || ui.refreshInFlight) return Promise.resolve();
      if (!root.querySelector(".ork-cl-shell, .ork-cl-shell--fs")) {
        return window.OrkClaimsList.load(ctx, { soft: true });
      }
      var scrollY = listScrollTop();
      var preserveViewMenu = ui.viewMenuOpen;
      ui.refreshInFlight = true;
      return fetchClaimsListPayload(ctx)
        .then(function (data) {
          ui.viewMenuOpen = preserveViewMenu;
          window.OrkClaimsList.render(ctx, data);
          setTimeout(function () { setListScrollTop(scrollY); }, 0);
        })
        .finally(function () {
          ui.refreshInFlight = false;
        });
    },
    render: function (ctx, data) {
      var root = document.getElementById("ork-claims");
      if (!root) return;
      var esc = ctx.esc;
      var fmtRub = ctx.fmtRub;
      var me = ctx.meCache;
      var fieldsCtx = buildFieldsContext(me);
      var fields = fieldsCtx.fields;
      var state = parseQuery(me);
      var cols = state.cols ? state.cols.filter(function (id) { return fields[id] && !fields[id].hidden; }) : DEFAULT_COLS.slice();
      if (!cols.length) cols = DEFAULT_COLS.slice();
      state.cols = cols;
      var store = readStore();
      allRowsCache = data.items || [];
      listCapabilities = data.capabilities || listCapabilities;
      if (window.orkRenderManualLeadLinkBanner) window.orkRenderManualLeadLinkBanner(data.agent_link);
      var tabs = data.tabs || { open: 0, waiting_me: 0, overdue: 0, closed: 0, arch: 0 };
      var canCreate = me && me.user && me.user.canCreateClaim;
      if (rowSelection.tab !== state.tab) resetSelectionForTab(state.tab);

      function listPoolRows(tab, archdel) {
        return allRowsCache.filter(function (row) {
          if (tab === "arch") {
            if (!rowIsArchiveTab(row)) return false;
            if (archdel) return rowIsDeleted(row);
            return true;
          }
          if (rowIsArchiveTab(row)) return false;
          return true;
        });
      }

      function filtered() {
        var needle = (state.q || "").trim().toLowerCase();
        return listPoolRows(state.tab, state.archdel).filter(function (row) {
          if (!applyTab(row, state.tab)) return false;
          if (state.tab === "arch" && state.archdel && !rowIsDeleted(row)) return false;
          if (needle && !(String(row.num).toLowerCase().indexOf(needle) >= 0 || String(row.client).toLowerCase().indexOf(needle) >= 0)) return false;
          return Object.keys(state.cond).every(function (k) { return matchCond(row, k, state.cond[k], fields); });
        });
      }

      window.__orkClaimsListCtx = ctx;
      if (!ui.refreshListener) {
        ui.refreshListener = true;
        window.addEventListener("ork-claims-soft-refresh", function () {
          if (window.__orkClaimsListCtx && window.OrkClaimsList) {
            window.OrkClaimsList.refresh(window.__orkClaimsListCtx);
          }
        });
      }

      function renderMain() {
        var rows = filtered();
        sortRows(rows, state.sort, state.rev, fields);
        var sum = rows.reduce(function (acc, r) { return acc + (Number(r.amount) || 0); }, 0);
        var condCount = condCountOf(state);
        var resetN = condCount + ((state.q || "").trim() ? 1 : 0);
        var isExpert = fieldsCtx.isExpert;
        var expertNote = isExpert && fieldsCtx.expertCats ? " · только ваши категории" : "";
        document.body.classList.toggle("ork-claims-fs", Boolean(state.fs));

        var tabIds = ["open", "waiting_me", "overdue", "closed"];
        if (!isExpert && listCapabilities.archive_actions) tabIds.push("arch");
        var tabSeg = tabIds.map(function (id) {
          var labels = { open: "Открытые", waiting_me: "Ждут меня", overdue: "Просрочены", closed: "Закрытые", arch: "Архив" };
          var n = tabs[id] || 0;
          var act = state.tab === id ? " ork-cl-seg__btn--active" : "";
          var badge = id === "arch" && n <= 0 ? "" : '<span class="ork-cl-seg__badge">' + n + "</span>";
          return '<button type="button" class="ork-cl-seg__btn' + act + '" data-cl-tab="' + id + '">' + esc(labels[id]) + badge + "</button>";
        }).join("");

        var quickHtml = QUICK.map(function (q) {
          var on = state.cond[q.id] === q.value ? " ork-chip--on" : "";
          return '<button type="button" class="ork-chip' + on + '" data-cl-quick="' + esc(q.id) + '" data-cl-qval="' + esc(q.value) + '">' + esc(q.label) + "</button>";
        }).join("");

        var viewsBlock = "";
        var selView = ui.selectedViewIdx;
        if (store.views && store.views.length) {
          var selName = selView !== "" && store.views[Number(selView)] ? store.views[Number(selView)].name : "";
          viewsBlock = '<div class="ork-cl-views"><select class="field__input ork-cl-views__sel" data-cl-viewpick aria-label="Виды">' +
            '<option value=""' + (selView === "" ? " selected" : "") + '>Виды</option>' +
            store.views.map(function (v, i) {
              return '<option value="' + i + '"' + (String(i) === String(selView) ? " selected" : "") + ">" + esc(v.name) + "</option>";
            }).join("") +
            "</select>" +
            (selView !== "" && selName
              ? '<button type="button" class="ork-cl-views-del" data-cl-viewdel aria-label="Удалить вид «' + esc(selName) + '»" title="Удалить"><span class="ork-ico-trash ork-cl-views-del__ico" aria-hidden="true"></span></button>'
              : "") +
            "</div>";
        }

        var condChips = Object.keys(state.cond).map(function (k) {
          var f = fields[k];
          if (!f) return "";
          return '<span class="ork-chip ork-chip--cond">' + esc(condFieldLabel(f)) + ": " + esc(condExprDisplay(f, state.cond[k])) +
            '<button type="button" class="ork-chip__x" data-cl-rm="' + esc(k) + '" aria-label="Убрать">×</button></span>';
        }).join("");

        if (state.cut2 && state.cut2 === state.cut) state.cut2 = "";
        if (!state.cut2 && state.pm !== "n") state.pm = "n";

        var summaryCtrls = "";
        if (state.view === "summary") {
          var listF = fieldKeys(fields, { type: "list" });
          if (!state.cut || listF.indexOf(state.cut) < 0) state.cut = listF[0] || "cat";
          var o1 = listF.map(function (k) {
            return '<option value="' + esc(k) + '"' + (state.cut === k ? " selected" : "") + ">" + esc(fields[k].label) + "</option>";
          }).join("");
          var o2 = '<option value="">не нужно</option>' + listF.filter(function (k) { return k !== state.cut; }).map(function (k) {
            return '<option value="' + esc(k) + '"' + (state.cut2 === k ? " selected" : "") + ">" + esc(fields[k].label) + "</option>";
          }).join("");
          var pmBlock = "";
          if (state.cut2) {
            var oPm = PM_OPTS.map(function (p) {
              return '<option value="' + p.id + '"' + (state.pm === p.id ? " selected" : "") + ">" + esc(p.label) + "</option>";
            }).join("");
            pmBlock = '<label class="ork-cl-pick"><span>Показатель</span><select class="field__input ork-cl-pick__sel" data-cl-pm>' + oPm + "</select></label>";
          }
          summaryCtrls = '<div class="ork-cl-summary-ctrl">' +
            '<label class="ork-cl-pick"><span>Группировать по</span><select class="field__input ork-cl-pick__sel" data-cl-cut>' + o1 + "</select></label>" +
            '<label class="ork-cl-pick"><span>и по</span><select class="field__input ork-cl-pick__sel" data-cl-cut2>' + o2 + "</select></label>" + pmBlock + "</div>";
        }

        var colsBtn = state.view === "list"
          ? '<button type="button" class="ork-cl-iconbtn ork-cl-toolbtn ork-cl-toolbtn--sq" data-cl-cols title="Колонки" aria-label="Колонки"><span class="ork-cl-iconbtn__ico ork-ico-cols" aria-hidden="true"></span><span class="ork-cl-iconbtn__txt">Колонки</span></button>'
          : "";
        var colsBtnFs = state.view === "list"
          ? '<button type="button" class="ork-cl-iconbtn ork-cl-toolbtn ork-cl-toolbtn--sq" data-cl-cols title="Колонки" aria-label="Колонки"><span class="ork-cl-iconbtn__ico ork-ico-cols" aria-hidden="true"></span></button>'
          : "";
        pruneSelection(rows);
        var pool = listPoolRows(state.tab, state.archdel);
        var poolN = pool.length;
        var selN = selectedIds().length;
        var deletedInArch = state.tab === "arch" && listCapabilities.manage_deleted
          ? pool.filter(function (r) { return rowIsDeleted(r); }).length
          : 0;
        var archFilterLink = "";
        if (state.tab === "arch" && deletedInArch > 0) {
          archFilterLink = state.archdel
            ? ' · <button type="button" class="pc-link" data-cl-arch-all>Показать весь архив</button>'
            : ' · <button type="button" class="pc-link" data-cl-arch-del>Только удалённые: ' + deletedInArch + "</button>";
        }
        var visibleM = resetN > 0 ? rows.length : poolN;
        var iconArch = '<span class="ork-cl-iconbtn__ico ork-ico-archive" aria-hidden="true"></span>';
        var iconDel = '<span class="ork-cl-iconbtn__ico ork-ico-trash" aria-hidden="true"></span>';
        var statsContent = "";
        if (selN > 0 && listCapabilities.archive_actions && state.view === "list" && !isExpert) {
          var bulkRestore = state.tab === "arch";
          var selRows = rows.filter(function (r) { return rowSelection.ids[r.id]; });
          var onlyDeleted = selRows.length > 0 && selRows.every(function (r) { return rowIsDeleted(r); });
          var hasArchived = selRows.some(function (r) { return !rowIsDeleted(r); });
          var delBtnLabel = onlyDeleted && listCapabilities.manage_deleted ? "Удалить навсегда" : "Удалить";
          if (!onlyDeleted && hasArchived && selRows.some(function (r) { return rowIsDeleted(r); })) {
            delBtnLabel = "Удалить";
          }
          var selAllLink = selN < visibleM
            ? ' <button type="button" class="pc-link" data-cl-sel-all>Выбрать все ' + visibleM + "</button>"
            : "";
          var selLabel = "";
          if (selN === 1 && selRows.length === 1) {
            selLabel = "Выбрана №" + String(selRows[0].num || selRows[0].claim_no || "");
          } else {
            selLabel = "Выбрано " + selN;
          }
          var archBtnLabel = bulkRestore ? "Вернуть" : "В архив";
          statsContent =
            '<span class="ork-cl-bulk-bar">' +
            '<span class="ork-cl-bulk-bar__label">' + esc(selLabel) + "</span>" +
            '<button type="button" class="ork-cl-iconbtn ork-cl-toolbtn ork-cl-bulk-bar__btn" data-cl-bulk-archive title="' + esc(archBtnLabel) + '" aria-label="' + esc(archBtnLabel) + '">' +
            iconArch + '<span class="ork-cl-iconbtn__txt">' + esc(archBtnLabel) + "</span></button>" +
            '<button type="button" class="ork-cl-iconbtn ork-cl-toolbtn ork-cl-bulk-bar__btn ork-cl-bulk-bar__btn--danger" data-cl-bulk-delete title="' + esc(delBtnLabel) + '" aria-label="' + esc(delBtnLabel) + '">' +
            iconDel + '<span class="ork-cl-iconbtn__txt">' + esc(delBtnLabel) + "</span></button>" +
            selAllLink +
            ' <button type="button" class="pc-link ork-cl-bulk-bar__link" data-cl-sel-none>Снять выбор</button></span>';
        } else {
          var sumPart = " · на сумму " + fmtRub(sum);
          var shownOf = resetN > 0 ? rows.length + " из " + rows.length : rows.length + " из " + poolN;
          statsContent = '<span class="ork-cl-stats-arch-line">Показано ' + shownOf + sumPart + expertNote + archFilterLink + "</span>";
        }
        var statsLine = '<span class="ork-muted ork-cl-stats">' + statsContent + "</span>";
        var newBtn = canCreate
          ? '<button type="button" class="workspace-button workspace-button--primary ork-cl-new" data-cl-new>+ Новая</button>'
          : "";
        var searchBlock = '<label class="ork-cl-search"><span class="ork-cl-search__ico" aria-hidden="true"></span>' +
          '<input type="search" class="field__input" placeholder="Номер, клиент" value="' + esc(state.q) + '" data-cl-search autocomplete="off"></label>';
        var newForm = "";
        if (ui.newClaimOpen && canCreate) {
          var pick = ui.newClaimClientPick;
          newForm =
            '<section class="ork-new-claim-card" id="ork-new-claim-card">' +
            '<h2 class="ork-h2">Новая рекламация</h2>' +
            '<div class="ork-new-claim-grid">' +
            '<label class="ork-new-claim-field">Клиент<input type="search" class="field__input" id="ork-new-client-q" placeholder="Поиск в ЛК" value="' +
            esc(ui.newClaimClientQ) + '"><span class="ork-new-claim-hint" id="ork-new-client-pick">' +
            (pick ? esc(pick.label) : "Выберите клиента из подсказок") + "</span></label>" +
            '<label class="ork-new-claim-field">Менеджер<input class="field__input" readonly value="' + esc(pick && pick.manager ? pick.manager : "") + '"></label>' +
            '<label class="ork-new-claim-field">Категория<select class="field__input" id="ork-new-cat"><option value="VH">ВХ</option><option value="MK">МК</option><option value="HW">Фурнитура</option><option value="NP">НП</option></select></label>' +
            '<label class="ork-new-claim-field">Тип<select class="field__input" id="ork-new-type"><option value="defect">брак</option><option value="mechanical">механика</option><option value="shortage">недопоставка</option></select></label>' +
            '<label class="ork-new-claim-field">Сумма ₽<input type="number" class="field__input" id="ork-new-amount" min="0" step="0.01"></label>' +
            '<label class="ork-new-claim-field">Срок<input type="date" class="field__input" id="ork-new-due"></label>' +
            '<fieldset class="ork-new-claim-lead ork-new-claim-field"><legend>Кто ведёт</legend>' +
            '<label><input type="radio" name="ork-new-lead" value="agents" checked> Агенты</label>' +
            '<label><input type="radio" name="ork-new-lead" value="manual"> Я, вручную</label></fieldset>' +
            '<label class="ork-new-claim-desc">Что случилось<textarea class="ork-textarea" id="ork-new-desc" rows="3" placeholder="Коротко: товар, дефект, чего хочет клиент"></textarea></label>' +
            "</div>" +
            '<div class="ork-new-claim-actions">' +
            '<button type="button" class="workspace-button workspace-button--primary" id="ork-new-submit">Создать</button>' +
            '<button type="button" class="workspace-button workspace-button--secondary" id="ork-new-cancel">Отмена</button>' +
            '<span class="ork-status" id="ork-new-status">' + esc(ui.newClaimStatus) + "</span></div>" +
            '<ul class="ork-new-client-suggest" id="ork-new-client-suggest"></ul></section>';
        }
        var filtBtn = '<button type="button" class="ork-cl-filtbtn" data-cl-filters><span class="ork-cl-filtbtn__ico" aria-hidden="true"></span>Фильтры' +
          (condCount ? '<span class="ork-cl-filtbtn__n">' + condCount + "</span>" : "") + "</button>";
        var viewToggle = '<div class="ork-cl-toggle"><button type="button" data-cl-view="list"' + (state.view === "list" ? ' class="ork-cl-toggle__on"' : "") +
          '>Список</button><button type="button" data-cl-view="summary"' + (state.view === "summary" ? ' class="ork-cl-toggle__on"' : "") + ">Сводка</button></div>";
        var viewMenuInner = viewToggle + colsBtn + fsBtn;
        var viewMenu = '<div class="ork-cl-view-menu-wrap"><button type="button" class="workspace-button workspace-button--secondary ork-cl-view-menu-btn" data-cl-view-menu aria-expanded="' +
          (ui.viewMenuOpen ? "true" : "false") +
          '" aria-haspopup="true">Вид ▾</button>' +
          '<div class="ork-cl-view-menu' +
          (ui.viewMenuOpen ? "" : " clients-hidden") +
          '" data-cl-view-menu-panel role="menu">' +
          viewMenuInner +
          "</div></div>";
        var fsExitBtn = '<button type="button" class="ork-cl-exit" data-cl-fs-exit>Выйти <span class="ork-cl-exit__esc">Esc</span></button>';
        var fsBtn = '<button type="button" class="ork-cl-iconbtn ork-cl-toolbtn" data-cl-fs title="На весь экран" aria-label="На весь экран"><span class="ork-cl-iconbtn__ico ork-ico-fs" aria-hidden="true"></span><span class="ork-cl-iconbtn__txt">На весь экран</span></button>';
        var resetDotBtn = hasFilterActivity(state)
          ? ' · <button type="button" class="pc-link ork-cl-reset-n" data-cl-reset>Сбросить · ' + resetN + "</button>"
          : "";
        var condsRow = "";
        if (!state.fs && (condChips || condCount)) {
          condsRow = '<div class="ork-cl-conds">' + condChips +
            '<button type="button" class="pc-link" data-cl-reset>Сбросить</button>' +
            saveViewFormHtml(esc, "chips", condCount) + "</div>";
        }

        var toolbar = "";
        if (state.fs) {
          toolbar =
            '<div class="ork-cl-shell ork-cl-shell--fs">' +
            '<div class="ork-cl-fs-chrome">' +
            '<div class="ork-cl-fs-row1">' +
            '<div class="ork-cl-fs-row1__search">' + searchBlock + "</div>" +
            '<div class="ork-cl-fs-row1__stats">' + statsLine + resetDotBtn + "</div>" +
            '<div class="ork-cl-fs-row1__tools">' + filtBtn + viewMenu + fsExitBtn + "</div></div>" +
            '<div class="ork-cl-fs-row2">' +
            '<div class="ork-cl-fs-row2__tabs"><div class="ork-cl-seg ork-cl-seg--tabs">' + tabSeg + "</div></div>" +
            '<div class="ork-cl-fs-row2__chips">' + viewsBlock + "</div></div>" +
            (state.view === "summary" && summaryCtrls ? '<div class="ork-cl-fs-row3">' + summaryCtrls + "</div>" : "") +
            "</div>" +
            (data.truncated ? '<p class="ork-muted ork-cl-trunc">Показаны первые 3000</p>' : "") + "</div>";
        } else {
          var bar3Left = state.view === "summary" ? summaryCtrls : statsLine;
          var bar3Cls = "ork-cl-bar3" + (state.view === "summary" ? " ork-cl-bar3--summary" : "") + (state.tab === "arch" ? " ork-cl-bar3--arch" : "");
          toolbar =
            '<div class="ork-cl-shell">' +
            '<div class="ork-cl-bar1">' +
            '<div class="ork-cl-seg ork-cl-seg--tabs">' + tabSeg + "</div>" +
            '<div class="ork-cl-bar1__right">' + newBtn + searchBlock + filtBtn + "</div></div>" +
            '<div class="' + bar3Cls + '">' +
            '<div class="ork-cl-bar3__left">' + bar3Left + viewsBlock + "</div>" +
            '<div class="ork-cl-bar3__right">' + viewMenu + "</div></div>" +
            condsRow +
            (data.truncated ? '<p class="ork-muted ork-cl-trunc">Показаны первые 3000</p>' : "") + "</div>";
        }

        var body = "";
        if (!rows.length) {
          if (state.view === "summary") {
            body = '<div class="ork-cl-card ork-empty-block"><p>Нет рекламаций для свода. Измените условия или нажмите «Сбросить».</p>' +
              '<button type="button" class="workspace-button workspace-button--secondary" data-cl-reset>Сбросить</button></div>';
          } else if (state.tab === "arch" && !state.q && !condCount) {
            body = '<div class="ork-cl-card ork-empty-block"><p>Архив пуст. Сюда попадают рекламации, которые больше не актуальны. Их можно вернуть.</p></div>';
          } else {
            body = '<div class="ork-cl-card ork-empty-block"><p>Нет совпадений</p><button type="button" class="workspace-button workspace-button--secondary" data-cl-reset>Сбросить поиск и условия</button></div>';
          }
        } else if (state.view === "summary") {
          body = window.OrkClaimsList.renderSummary(ctx, rows, state, fields, fieldsCtx);
        } else {
          body = window.OrkClaimsList.renderTable(ctx, rows, state, fields, fieldsCtx, store);
        }

        if (state.fs && body) body = '<div class="ork-cl-fs-scroll">' + body + "</div>";

        var overlays = window.OrkClaimsList.renderOverlays(ctx, state, fields, fieldsCtx, rows, store, rerender);

        var flash = ui.listFlash ? '<p class="ork-claim-flash" role="status">' + esc(ui.listFlash) + "</p>" : "";
        if (ui.listFlash) ui.listFlash = "";
        var aqBanner = renderAgentQuestionBanner(esc, data.open_agent_questions);
        root.innerHTML = newForm + flash + aqBanner + toolbar + body + overlays;
        removeColPopoverPortal();
        if (ui.colPop && ui.colPopAnchor === "header" && state.view === "list") {
          window.OrkClaimsList.mountColPopoverPortal(ctx, state, fields, fieldsCtx, root);
        }
        syncQuery(state, fields);
        bindEsc(state, renderMain);
        window.OrkClaimsList.bind(ctx, root, state, fields, fieldsCtx, store, renderMain, allRowsCache);
        if (store.scrollY && store.listQuery === window.location.search) {
          setTimeout(function () { setListScrollTop(store.scrollY); }, 0);
        }
      }

      function rerender() { renderMain(); }
      renderMain();
    },

    renderTable: function (ctx, rows, state, fields, fieldsCtx, store) {
      var esc = ctx.esc;
      var fmtRub = ctx.fmtRub;
      var cols = state.cols.slice();
      if (state.tab === "arch") cols = cols.filter(function (id) { return id !== "due"; });
      var q = window.location.search;
      var mobileList = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 768px)").matches;
      var showChecks = listCapabilities.archive_actions && !fieldsCtx.isExpert && !mobileList;
      var allShownSelected = showChecks && rows.length > 0 && rows.every(function (r) { return rowSelection.ids[r.id]; });
      var head = cols.map(function (id, idx) {
        var f = fields[id];
        var hasCond = Boolean(state.cond[id]);
        var sorted = state.sort === id;
        var cls = "ork-th ork-th-wrap" + (idx === 0 ? " ork-th--pin" : "") + (hasCond ? " ork-th--filt" : "") + (sorted ? " ork-th--sorted" : "");
        var arrow = sorted ? (state.rev ? " ↓" : " ↑") : "";
        var filt = '<button type="button" class="ork-col-filt" data-col-filt="' + esc(id) + '" title="Условие" aria-label="Условие"><span class="ork-cl-filtbtn__ico" aria-hidden="true"></span></button>';
        var labelInner = '<span class="ork-th__label">' + esc(f ? f.label : id) + arrow + "</span>";
        var label = id === "claim" && showChecks
          ? '<label class="ork-cl-rowchk ork-cl-rowchk--head"><input type="checkbox" data-cl-check-all' + (allShownSelected ? " checked" : "") + "></label>" +
            filt + labelInner
          : labelInner;
        var filtTail = id === "claim" && showChecks ? "" : filt;
        return '<th class="' + cls + '" data-sort="' + esc(id) + '">' + label + filtTail + "</th>";
      }).join("");

      var stdLayout = !state.fs && cols.length === 5 && cols[0] === "claim" && cols[1] === "client" && cols[2] === "stage" && cols[3] === "due" && cols[4] === "status";
      var colgroup = stdLayout
        ? '<colgroup><col class="ork-cl-w-claim"><col class="ork-cl-w-client"><col class="ork-cl-w-stage"><col class="ork-cl-w-due"><col class="ork-cl-w-status"></colgroup>'
        : "";
      var tableCls = "ork-table ork-cl-table" + (stdLayout ? " ork-cl-table--std" : " ork-cl-table--wide");

      var trs = rows.map(function (row) {
        var href = "/ork/claims/" + encodeURIComponent(row.id) + q;
        var sel = Boolean(rowSelection.ids[row.id]);
        var trCls = "ork-claim-row" + (sel ? " ork-claim-row--selected" : "");
        var cells = cols.map(function (id, idx) {
          if (id === "claim") {
            var chk = showChecks
              ? '<label class="ork-cl-rowchk"><input type="checkbox" data-cl-row-id="' + esc(row.id) + '"' + (sel ? " checked" : "") + "></label>"
              : "";
            return "<td class=\"ork-td-pin\"><div class=\"ork-cl-claim-pin\">" + chk +
              '<div class="ork-cl-claim-pin__main">' + window.OrkClaimsList.claimCell(esc, fmtRub, row) + "</div></div></td>";
          }
          if (id === "client") return "<td>" + window.OrkClaimsList.clientCell(esc, row) + "</td>";
          if (id === "stage") return "<td>" + window.OrkClaimsList.stageCell(esc, row) + "</td>";
          if (id === "due") return "<td class=\"ork-td-nowrap\">" + window.OrkClaimsList.slaHtml(row, fmtRub) + "</td>";
          if (id === "status") return "<td class=\"ork-td-status\">" + window.OrkClaimsList.statusCell(esc, row, state.tab) + "</td>";
          var val = fieldDisplayVal(row, fields[id] || { id: id });
          return "<td>" + esc(val) + "</td>";
        }).join("");
        return '<tr class="' + trCls + '" tabindex="0" data-href="' + esc(href) + '">' + cells + "</tr>";
      }).join("");

      var mobile = rows.map(function (row) {
        return window.OrkClaimsList.mobileCard(esc, fmtRub, row, cols, fields, q, showChecks, Boolean(rowSelection.ids[row.id]));
      }).join("");

      return '<div class="ork-cl-card ork-cl-desktop"><div class="ork-cl-table-wrap"><table class="' + tableCls + '">' + colgroup + "<thead><tr>" +
        head + "</tr></thead><tbody>" + trs + "</tbody></table></div></div>" +
        '<div class="ork-cl-mobile">' + mobile + "</div>";
    },

    claimCell: function (esc, fmtRub, row) {
      return '<div class="ork-cl-num">№' + esc(row.num) + "</div>" + claimMetaLineHtml(esc, fmtRub, row);
    },
    clientCell: function (esc, row) {
      var tagParts = [];
      if (row.client_is_top) tagParts.push('<span class="ork-cl-lbl">ТОП</span>');
      if (row.client_is_key) tagParts.push('<span class="ork-cl-lbl">КЛЮЧЕВОЙ</span>');
      if (row.repeat) tagParts.push('<span class="ork-cl-lbl ork-cl-lbl--repeat">ПОВТОР</span>');
      if (row.expert === "Да") tagParts.push('<span class="ork-cl-lbl">ЭКСПЕРТ</span>');
      var tags = tagParts.join("");
      var sub = row.b24_task_title ? '<div class="ork-cl-meta">Задача Битрикс24: ' + esc(row.b24_task_title) + "</div>" : "";
      return (
        '<div class="ork-cl-client"><span class="ork-cl-client__line"><strong class="ork-cl-client__name">' +
        esc(row.client) +
        "</strong>" +
        (tags ? '<span class="ork-cl-tags">' + tags + "</span>" : "") +
        "</span>" +
        sub +
        "</div>"
      );
    },
    stageCell: function (esc, row) {
      var code = row.stage || "";
      var line = row.stage_name || row.stage_title || code;
      var html = line ? '<span title="' + esc(code) + '">' + esc(line) + "</span>" : "—";
      if (row.agent) {
        var agentHtml = row.manual_lead
          ? '<span class="ork-manual-exec"><span class="ork-manual-exec__icon" aria-hidden="true"></span>' + esc(row.agent) + "</span>"
          : esc(row.agent);
        if (row.agent_link_down) {
          agentHtml += ' <span class="ork-cl-agent-down">не отвечает</span>';
        }
        html += '<div class="ork-cl-meta">' + agentHtml + "</div>";
      }
      return html;
    },
    statusCell: function (esc, row, tab) {
      if (tab === "arch" || row.list_bucket === "archive") {
        if (rowIsDeleted(row)) {
          var dleft = daysUntil(row.purge_due_at);
          var who = shortPersonList(row.deleted_by_name || "");
          var hint = row.delete_reason ? ' title="' + esc(row.delete_reason) + '"' : "";
          var sub = who + (dleft != null ? " · ещё " + dleft + " дн" : "");
          return '<span class="ork-chip ork-chip--danger"' + hint + '><span class="ork-chip-ico ork-chip-ico--del" aria-hidden="true"></span>Удалена</span><div class="ork-cl-meta">' + esc(sub) + "</div>";
        }
        var archSub = "с " + formatMskDateShort(row.archived_at);
        return '<span class="ork-chip ork-chip--muted">Архив</span><div class="ork-cl-meta">' + esc(archSub) + "</div>";
      }
      if (row.status === "Ждёт вас") {
        return '<span class="ork-cl-wait-you"><span class="ork-ico-bell" aria-hidden="true"></span>' + esc(row.status) + "</span>";
      }
      var waitSub = "";
      if (row.waits && row.waits.length) {
        waitSub = '<div class="ork-cl-meta ork-cl-meta--wait">ждём: ' + esc(row.waits.join(", ")) + "</div>";
      }
      if (row.intake_missing_label) {
        waitSub +=
          '<div class="ork-cl-meta ork-cl-meta--intake-missing">' + esc(row.intake_missing_label) + "</div>";
      }
      return '<span class="ork-cl-status-txt">' + esc(row.status) + "</span>" + waitSub;
    },
    slaHtml: function (row) {
      if (row.closed) {
        var d = new Date(row.closed);
        var ds = isNaN(d.getTime()) ? "—" : d.toLocaleDateString("ru-RU");
        return '<span class="ork-sla ork-sla--ok"><span class="ork-sla__dot"></span>' + ds + "</span>";
      }
      var due = row.sla_due_at ? new Date(row.sla_due_at).getTime() : NaN;
      if (row.sla === "overdue" && Number.isFinite(due)) {
        var over = fmtDuration(Date.now() - due);
        return '<span class="ork-sla ork-sla--late"><span class="ork-sla__dot"></span>Просрочено ' + over + "</span>";
      }
      if (row.sla === "warn" && Number.isFinite(due)) {
        var left = fmtDuration(due - Date.now());
        return '<span class="ork-sla ork-sla--warn"><span class="ork-sla__dot"></span>Осталось ' + left + "</span>";
      }
      if (Number.isFinite(due)) {
        return '<span class="ork-sla ork-sla--ok"><span class="ork-sla__dot"></span>' + new Date(due).toLocaleDateString("ru-RU") + "</span>";
      }
      return '<span class="ork-muted">—</span>';
    },
    mobileCard: function (esc, fmtRub, row, cols, fields, q, showChecks, selected) {
      var href = "/ork/claims/" + encodeURIComponent(row.id) + q;
      var showClient = cols.indexOf("client") >= 0;
      var showStage = cols.indexOf("stage") >= 0;
      var showDue = cols.indexOf("due") >= 0;
      var showStatus = cols.indexOf("status") >= 0;
      var stageLine = showStage ? (row.stage_name || row.stage_title || row.stage || "—") : "";
      var statusMain = showStatus ? row.status || "—" : "";
      var waitLine = row.waits && row.waits.length ? "ждём: " + row.waits.join(", ") : "";
      var turnParts = [];
      if (stageLine) turnParts.push(stageLine);
      if (statusMain) turnParts.push(statusMain);
      var turnHtml = turnParts.length ? esc(turnParts.join(" · ")) : "";
      if (waitLine) {
        turnHtml += (turnHtml ? "<br>" : "") + '<span class="ork-cl-meta ork-cl-meta--wait">' + esc(waitLine) + "</span>";
      }
      if (row.intake_missing_label) {
        turnHtml +=
          (turnHtml ? "<br>" : "") +
          '<span class="ork-cl-meta ork-cl-meta--intake-missing">' +
          esc(row.intake_missing_label) +
          "</span>";
      }
      var meta = cols.indexOf("claim") >= 0 ? claimMetaLineHtml(esc, fmtRub, row) : "";
      return (
        '<article class="ork-mcard ork-mcard--compact" data-href="' + esc(href) + '">' +
        '<div class="ork-mcard__line1"><span class="ork-cl-num">№' + esc(row.num) + "</span>" +
        (showDue ? '<span class="ork-mcard__sla">' + window.OrkClaimsList.slaHtml(row, fmtRub) + "</span>" : "") +
        "</div>" +
        (showClient
          ? '<div class="ork-mcard__line2">' + window.OrkClaimsList.clientCell(esc, row) + "</div>"
          : "") +
        (meta ? '<div class="ork-mcard__line3">' + meta + "</div>" : "") +
        (turnHtml ? '<div class="ork-mcard__line4 ork-mcard__line4--status">' + turnHtml + "</div>" : "") +
        "</article>"
      );
    },

    renderSummary: function (ctx, rows, state, fields, fieldsCtx) {
      var esc = ctx.esc;
      var fmtRub = ctx.fmtRub;
      var cut = state.cut || "cat";
      var cut2 = state.cut2 || "";
      var isExpert = fieldsCtx && fieldsCtx.isExpert;
      var f1 = fields[cut];
      var f2 = cut2 ? fields[cut2] : null;
      var pm = state.pm || "n";
      var pmLabel = (PM_OPTS.filter(function (p) { return p.id === pm; })[0] || PM_OPTS[0]).label.toLowerCase();

      if (cut2) {
        var rowMap = {};
        var colMap = {};
        var matrix = {};
        rows.forEach(function (row) {
          var b1 = summaryBucket(row, cut, fields);
          var b2 = summaryBucket(row, cut2, fields);
          var rk = b1.label;
          var ck = b2.label;
          if (!rowMap[rk]) rowMap[rk] = { label: b1.label, filter: b1.filter, empty: b1.empty, sortKey: b1.sortKey, rows: [] };
          if (!colMap[ck]) colMap[ck] = { label: b2.label, filter: b2.filter, empty: b2.empty, sortKey: b2.sortKey };
          else if (b2.sortKey != null && (colMap[ck].sortKey == null || b2.sortKey < colMap[ck].sortKey)) {
            colMap[ck].sortKey = b2.sortKey;
          }
          rowMap[rk].rows.push(row);
          if (b1.sortKey != null && (rowMap[rk].sortKey == null || b1.sortKey < rowMap[rk].sortKey)) {
            rowMap[rk].sortKey = b1.sortKey;
          }
          var mkey = rk + "§" + ck;
          if (!matrix[mkey]) matrix[mkey] = [];
          matrix[mkey].push(row);
        });
        var rowKeys = Object.keys(rowMap);
        var colKeys = Object.keys(colMap);
        sortSummaryKeys(rowKeys, rowMap, cut);
        sortSummaryKeys(colKeys, colMap, cut2);
        var colTitle = (f1 ? f1.label : cut) + " / " + (f2 ? f2.label : cut2);
        var head = colKeys.map(function (ck) {
          var c = colMap[ck];
          return '<th class="ork-num"><button type="button" class="ork-sum-link" data-sum-drill data-sum-cut="' + esc(cut2) + '" data-sum-val="' + esc(c.filter) + '">' + esc(c.label) + "</button></th>";
        }).join("") + '<th class="ork-num">Всего</th>';
        var body = rowKeys.map(function (rk) {
          var rg = rowMap[rk];
          var cells = colKeys.map(function (ck) {
            var cellRows = matrix[rk + "§" + ck] || [];
            var late = cellRows.some(function (r) { return r.sla === "overdue"; });
            var val = metricRaw(cellRows, pm);
            var txt = cellRows.length ? esc(metricCellText(val, pm, fmtRub)) : '<span class="ork-sum-dot">·</span>';
            return '<td class="ork-num ork-sum-pivot-cell' + (late ? " ork-sum-pivot-cell--late" : "") + (cellRows.length ? "" : " ork-sum-pivot-cell--empty") + '">' +
              (cellRows.length
                ? '<button type="button" class="ork-sum-pivot-btn" data-sum-drill data-sum-cut="' + esc(cut) + '" data-sum-val="' + esc(rg.filter) + '" data-sum-cut2="' + esc(cut2) + '" data-sum-val2="' + esc(colMap[ck].filter) + '">' + txt + "</button>"
                : txt) + "</td>";
          }).join("");
          var rowTotal = metricRaw(rg.rows, pm);
          var rowLate = rg.rows.some(function (r) { return r.sla === "overdue"; });
          return '<tr class="ork-sum-row" data-cut-val="' + esc(rg.filter) + '" data-cut2-val="">' +
            '<td class="ork-sum-row-hd"><button type="button" class="ork-sum-link" data-sum-drill data-sum-cut="' + esc(cut) + '" data-sum-val="' + esc(rg.filter) + '">' + esc(rg.label) + "</button></td>" +
            cells +
            '<td class="ork-num ork-sum-pivot-cell' + (rowLate ? " ork-sum-pivot-cell--late" : "") + '"><button type="button" class="ork-sum-pivot-btn" data-sum-drill data-sum-cut="' + esc(cut) + '" data-sum-val="' + esc(rg.filter) + '">' +
            esc(metricCellText(rowTotal, pm, fmtRub)) + "</button></td></tr>";
        }).join("");
        var footCells = colKeys.map(function (ck) {
          var colRows = [];
          rows.forEach(function (row) {
            var b2 = summaryBucket(row, cut2, fields);
            if (b2.label === ck) colRows.push(row);
          });
          var late = colRows.some(function (r) { return r.sla === "overdue"; });
          return '<td class="ork-num ork-sum-pivot-cell' + (late ? " ork-sum-pivot-cell--late" : "") + '"><button type="button" class="ork-sum-pivot-btn" data-sum-drill data-sum-cut="' + esc(cut2) + '" data-sum-val="' + esc(colMap[ck].filter) + '">' +
            esc(metricCellText(metricRaw(colRows, pm), pm, fmtRub)) + "</button></td>";
        }).join("");
        var grandLate = rows.some(function (r) { return r.sla === "overdue"; });
        return '<div class="ork-cl-card ork-cl-summary-card"><div class="ork-cl-table-wrap ork-sum-wrap"><table class="ork-table ork-sum-table ork-sum-table--pivot"><thead><tr>' +
          "<th>" + esc(colTitle) + "</th>" + head + "</tr></thead><tbody>" + body +
          '<tr class="ork-sum-total"><td>Итого</td>' + footCells +
          '<td class="ork-num ork-sum-pivot-cell' + (grandLate ? " ork-sum-pivot-cell--late" : "") + '">' + esc(metricCellText(metricRaw(rows, pm), pm, fmtRub)) + "</td>" +
          "</tr></tbody></table></div><p class=\"ork-cl-footnote\">" + esc(summaryFootnote(isExpert, true, pmLabel)) + "</p></div>";
      }

      var groups = {};
      rows.forEach(function (row) {
        var b = summaryBucket(row, cut, fields);
        var key = b.label;
        if (!groups[key]) groups[key] = { label: b.label, filter: b.filter, empty: b.empty, sortKey: b.sortKey, rows: [] };
        groups[key].rows.push(row);
        if (b.sortKey != null && (groups[key].sortKey == null || b.sortKey < groups[key].sortKey)) {
          groups[key].sortKey = b.sortKey;
        }
      });
      var keys = Object.keys(groups);
      sortSummaryKeys(keys, groups, cut);
      var maxN = 0;
      keys.forEach(function (k) { maxN = Math.max(maxN, groups[k].rows.length); });

      var colTitle = (f1 && f1.label) || "Группа";
      var body = keys.map(function (key) {
        var g = groups[key];
        var lateN = g.rows.filter(function (r) { return r.sla === "overdue"; }).length;
        var sum = g.rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0);
        var rep = g.rows.length ? Math.round((g.rows.filter(function (r) { return r.repeat; }).length / g.rows.length) * 100) : 0;
        var barW = maxN ? Math.round((g.rows.length / maxN) * 100) : 0;
        var sub = cut === "mgr" && g.rows[0] && g.rows[0].rop
          ? '<div class="ork-sum-mgr-sub">РОП ' + esc(g.rows[0].rop) + "</div>" : "";
        return '<tr class="ork-sum-row ork-sum-row--drill" data-sum-cut="' + esc(cut) + '" data-cut-val="' + esc(g.filter) + '" tabindex="0" role="button">' +
          '<td class="ork-sum-row-hd"><button type="button" class="ork-sum-link" data-sum-drill data-sum-cut="' + esc(cut) + '" data-sum-val="' + esc(g.filter) + '">' + esc(g.label) + "</button>" + sub + "</td>" +
          '<td class="ork-num"><div class="ork-sum-bar-wrap"><div class="ork-sum-bar-track"><div class="ork-sum-bar" style="width:' + barW + '%"></div></div><strong class="ork-sum-bar-n">' + fmtSummaryNum(g.rows.length) + "</strong></div></td>" +
          '<td class="ork-num">' + (sum > 0 ? esc(fmtRub(sum)) : "—") + "</td>" +
          '<td class="ork-num' + (lateN ? " ork-overdue" : "") + '">' + fmtSummaryNum(lateN) + "</td>" +
          '<td class="ork-num">' + esc(metricCellText(avgP4Duration(g.rows), "avg", fmtRub)) + "</td>" +
          '<td class="ork-num">' + (rep ? rep + "%" : "—") + "</td></tr>";
      }).join("");

      var tLate = rows.filter(function (r) { return r.sla === "overdue"; }).length;
      var tSum = rows.reduce(function (a, r) { return a + (Number(r.amount) || 0); }, 0);
      var tRep = rows.length ? Math.round((rows.filter(function (r) { return r.repeat; }).length / rows.length) * 100) : 0;
      var tAvg = avgP4Duration(rows);
      return '<div class="ork-cl-card ork-cl-summary-card"><div class="ork-cl-table-wrap ork-sum-wrap"><table class="ork-table ork-sum-table"><thead><tr>' +
        "<th>" + esc(colTitle) + '</th><th class="ork-num">Рекламаций</th><th class="ork-num">Сумма</th><th class="ork-num">Просрочено</th><th class="ork-num">Срок решения</th><th class="ork-num">Повторы</th></tr></thead><tbody>' +
        body + '<tr class="ork-sum-total"><td>Итого</td><td class="ork-num">' + fmtSummaryNum(rows.length) + '</td><td class="ork-num">' + (tSum > 0 ? esc(fmtRub(tSum)) : "—") +
        '</td><td class="ork-num' + (tLate ? " ork-overdue" : "") + '">' + fmtSummaryNum(tLate) + '</td><td class="ork-num">' + esc(metricCellText(tAvg, "avg", fmtRub)) +
        '</td><td class="ork-num">' + (tRep ? tRep + "%" : "—") + '</td></tr></tbody></table></div>' +
        '<p class="ork-cl-footnote">' + esc(summaryFootnote(isExpert, false, pmLabel)) + "</p></div>";
    },

    colPopoverAnchoredHtml: function (ctx, state, fields, fieldsCtx, fieldId, tabRows) {
      var esc = ctx.esc;
      var f = fields[fieldId];
      if (!f) return "";
      var cur = state.cond[fieldId] || "";
      var inner = window.OrkClaimsList.condEditorHtml(esc, f, fieldId, cur, tabRows, fields, fieldsCtx.expertCats);
      return '<div class="ork-colpop ork-colpop--portal" role="dialog" data-colpop-inner data-colpop-for="' + esc(fieldId) + '">' +
        '<div class="ork-colpop__title">' + esc(f.label) + "</div>" +
        '<div class="ork-colpop__body">' + inner + "</div>" +
        '<div class="ork-colpop__actions"><button type="button" class="workspace-button workspace-button--ghost" data-colpop-clear>Сбросить</button>' +
        '<button type="button" class="workspace-button workspace-button--primary" data-colpop-apply>Применить</button></div></div>';
    },

    mountColPopoverPortal: function (ctx, state, fields, fieldsCtx, root) {
      var tabRows = tabRowsForState(state);
      var portal = document.createElement("div");
      portal.id = "ork-colpop-portal";
      portal.innerHTML = window.OrkClaimsList.colPopoverAnchoredHtml(ctx, state, fields, fieldsCtx, ui.colPop, tabRows);
      document.body.appendChild(portal);
      window.OrkClaimsList.positionColPopoverPortal(root, ui.colPop);
    },

    positionColPopoverPortal: function (root, fieldId) {
      var portal = document.getElementById("ork-colpop-portal");
      if (!portal || !fieldId) return;
      var btn = root.querySelector('[data-col-filt="' + fieldId + '"]');
      if (!btn) return;
      var rect = btn.getBoundingClientRect();
      var w = 280;
      var left = Math.min(Math.max(8, rect.right - w), window.innerWidth - w - 8);
      var top = rect.bottom + 4;
      var maxH = Math.max(140, window.innerHeight - top - 8);
      portal.style.position = "fixed";
      portal.style.left = left + "px";
      portal.style.top = top + "px";
      portal.style.width = w + "px";
      portal.style.maxHeight = maxH + "px";
      portal.style.zIndex = "210";
    },

    listCondOptionsHtml: function (esc, fieldId, cur, rows, fields, expertCats) {
      var selected = cur ? cur.split("|") : [];
      var entries = listValueEntries(rows, fieldId, fields, expertCats);
      function optRow(e) {
        var chk = selected.indexOf(e.store) >= 0 ? " checked" : "";
        var q = (e.label || "").toLowerCase();
        return '<label class="ork-cond-opt" data-cond-opt-q="' + esc(q) + '"><input type="checkbox" value="' + esc(e.store) + '"' + chk +
          '><span class="ork-cond-opt__lbl">' + esc(e.label) + '</span><span class="ork-cond-opt__n">' + e.count + "</span></label>";
      }
      if (fieldId !== "stage") {
        return '<input class="field__input ork-cond-val-search" data-cond-val-search="' + esc(fieldId) + '" placeholder="Найти значение">' +
          '<div class="ork-cond-list" data-cond-list="' + esc(fieldId) + '">' + entries.map(optRow).join("") + "</div>";
      }
      var nameToGroup = {};
      rows.forEach(function (row) {
        var n = fieldVal(row, fields.stage);
        if (n) nameToGroup[n] = row.stage_group || String(row.stage || "P").charAt(0) || "P";
      });
      var buckets = { P: [], M: [], F: [] };
      entries.forEach(function (e) {
        var g = nameToGroup[e.label] || "P";
        if (!buckets[g]) buckets[g] = [];
        buckets[g].push(e);
      });
      var titles = { P: "P", M: "M", F: "F" };
      var body = ["P", "M", "F"].map(function (g) {
        if (!buckets[g].length) return "";
        return '<div class="ork-cond-stage-hd">' + titles[g] + "</div>" + buckets[g].map(optRow).join("");
      }).join("");
      return '<input class="field__input ork-cond-val-search" data-cond-val-search="' + esc(fieldId) + '" placeholder="Найти значение">' +
        '<div class="ork-cond-list" data-cond-list="' + esc(fieldId) + '">' + body + "</div>";
    },

    condEditorHtml: function (esc, f, fieldId, cur, rows, fields, expertCats) {
      if (!f) return "";
      if (f.type === "text") {
        return '<input class="field__input" data-cond-inp="' + esc(fieldId) + '" value="' + esc(cur) + '" placeholder="содержит">';
      }
      if (f.type === "number") {
        var parts = (cur || "..").split("..");
        return '<div class="ork-cond-range"><label>от <input class="field__input" data-cond-lo="' + esc(fieldId) + '" value="' + esc(parts[0] || "") + '"></label>' +
          '<label>до <input class="field__input" data-cond-hi="' + esc(fieldId) + '" value="' + esc(parts[1] || "") + '"></label></div>';
      }
      if (f.type === "date") {
        var dr = (cur || "..").split("..");
        var block = '<div class="ork-cond-range"><label>от <input type="date" class="field__input" data-cond-lo="' + esc(fieldId) + '" value="' + esc((dr[0] || "").slice(0, 10)) + '"></label>' +
          '<label>до <input type="date" class="field__input" data-cond-hi="' + esc(fieldId) + '" value="' + esc((dr[1] || "").slice(0, 10)) + '"></label></div>';
        return block + '<div class="ork-cond-presets">' +
          '<button type="button" data-cond-preset="today" data-cond-pid="' + esc(fieldId) + '">Сегодня</button>' +
          '<button type="button" data-cond-preset="week" data-cond-pid="' + esc(fieldId) + '">Неделя</button>' +
          '<button type="button" data-cond-preset="month" data-cond-pid="' + esc(fieldId) + '">Месяц</button>' +
          '<button type="button" data-cond-preset="quarter" data-cond-pid="' + esc(fieldId) + '">Квартал</button></div>';
      }
      if (f.type === "bool") {
        var boolVal = cur === "1" ? "1" : cur === "0" ? "0" : "";
        return '<div class="ork-bool3" data-cond-bool-wrap="' + esc(fieldId) + '">' +
          '<button type="button" class="ork-bool3__btn' + (boolVal === "" ? " ork-bool3__btn--on" : "") + '" data-cond-bool-set="' + esc(fieldId) + '" data-val="">Все</button>' +
          '<button type="button" class="ork-bool3__btn' + (boolVal === "1" ? " ork-bool3__btn--on" : "") + '" data-cond-bool-set="' + esc(fieldId) + '" data-val="1">Да</button>' +
          '<button type="button" class="ork-bool3__btn' + (boolVal === "0" ? " ork-bool3__btn--on" : "") + '" data-cond-bool-set="' + esc(fieldId) + '" data-val="0">Нет</button>' +
          '<input type="hidden" data-cond-bool-val="' + esc(fieldId) + '" value="' + esc(boolVal) + '"></div>';
      }
      if (f.type === "list") {
        return window.OrkClaimsList.listCondOptionsHtml(esc, fieldId, cur, rows, fields, expertCats);
      }
      return window.OrkClaimsList.listCondOptionsHtml(esc, fieldId, cur, rows, fields, expertCats);
    },

    renderOverlays: function (ctx, state, fields, fieldsCtx, rows, store, rerender) {
      var html = "";
      if (ui.panel === "filters") {
        html += window.OrkClaimsList.filterPanelHtml(ctx, state, fields, fieldsCtx, rows, store);
      }
      if (ui.panel === "cols") {
        html += window.OrkClaimsList.colsPanelHtml(ctx, state, fields);
      }
      html += renderLifecycleModalHtml(ctx.esc, ctx.meCache);
      return html;
    },

    filterPanelHtml: function (ctx, state, fields, fieldsCtx, rows, store) {
      var esc = ctx.esc;
      var tabRows = tabRowsForState(state);
      var needle = (ui.fpSearch || "").toLowerCase().trim();
      var groupsOpen = ui.fpGroupsOpen || Boolean(needle);
      var condLines = Object.keys(state.cond).map(function (k) {
        var f = fields[k];
        if (!f) return "";
        return '<div class="ork-fp-cond"><span>' + esc(f.label) + ": " + esc(state.cond[k]) + '</span><button type="button" data-fp-rm="' + esc(k) + '">×</button></div>';
      }).join("");
      var groups = GROUP_ORDER.map(function (g) {
        var items = fieldKeys(fields, { noFilter: true }).filter(function (k) { return fields[k].group === g; });
        if (needle) items = items.filter(function (id) { return (fields[id].label || "").toLowerCase().indexOf(needle) >= 0; });
        if (!items.length) return "";
        return '<div class="ork-fp-group"><div class="ork-fp-group__title">' + esc(g) + "</div>" + items.map(function (id) {
          var open = ui.fpFieldPick === id;
          var pickCls = "ork-fp-pick" + (open ? " ork-fp-pick--open" : "");
          var editor = open
            ? '<div class="ork-fp-field-edit" data-fp-editor="' + esc(id) + '">' +
              window.OrkClaimsList.condEditorHtml(esc, fields[id], id, state.cond[id] || "", tabRows, fields, fieldsCtx.expertCats) +
              '<div class="ork-fp-field-edit__actions"><button type="button" class="workspace-button workspace-button--ghost" data-fp-cond-clear="' + esc(id) + '">Сбросить</button>' +
              '<button type="button" class="workspace-button workspace-button--primary" data-fp-cond-apply="' + esc(id) + '">Применить</button></div></div>'
            : "";
          return '<button type="button" class="' + pickCls + '" data-fp-pick-field="' + esc(id) + '">' + esc(fields[id].label) + "</button>" + editor;
        }).join("") + "</div>";
      }).join("");
      var sortOpts = SORT_OPTS.map(function (s) {
        return '<option value="' + s.id + '"' + (state.sort === s.id ? " selected" : "") + ">" + esc(s.label) + "</option>";
      }).join("");
      return '<div class="ork-overlay" data-overlay="filters"><div class="ork-fp">' +
        '<div class="ork-fp__head"><h2>Фильтры</h2><button type="button" class="ork-fp__close" data-fp-close aria-label="Закрыть">×</button></div>' +
        '<div class="ork-fp__scroll">' +
        '<div class="ork-fp-quick"><p class="ork-muted ork-fp-quick__title">Быстрые наборы</p><div class="ork-fp-quick__chips">' +
        QUICK.map(function (q) {
          var on = state.cond[q.id] === q.value ? " ork-chip--on" : "";
          return '<button type="button" class="ork-chip' + on + '" data-cl-quick="' + esc(q.id) + '" data-cl-qval="' + esc(q.value) + '">' + esc(q.label) + "</button>";
        }).join("") +
        "</div></div>" +
        '<input class="field__input ork-fp-search" placeholder="Найти поле: клиент, фабрика, сумма" data-fp-search value="' + esc(ui.fpSearch || "") + '">' +
        (condLines ? '<div class="ork-fp-conds">' + condLines + "</div>" : '<p class="ork-muted ork-fp-empty">Условий пока нет. Добавьте поле, по которому нужно отобрать рекламации.</p>') +
        '<button type="button" class="ork-fp-addmain" data-fp-toggle>+ Добавить условие</button>' +
        '<div class="ork-fp-groups' + (groupsOpen ? " ork-fp-groups--open" : "") + '">' + groups + "</div></div>" +
        '<div class="ork-fp__foot"><div class="ork-fp-sort">Порядок <select class="field__input" data-fp-sort>' + sortOpts +
        '</select> <label class="ork-fp-rev"><input type="checkbox" data-fp-rev' + (state.rev ? " checked" : "") + "> по убыванию</label></div>" +
        '<div class="ork-fp__foot-actions"><button type="button" class="workspace-button workspace-button--ghost" data-cl-reset>Сбросить</button>' +
        saveViewFormHtml(esc, "filters", Object.keys(state.cond || {}).length) +
        '<button type="button" class="workspace-button workspace-button--primary" data-fp-apply>Показать ' + rows.length + "</button></div></div></div></div>";
    },

    colsPanelHtml: function (ctx, state, fields) {
      var esc = ctx.esc;
      var draft = ui.colsDraft || state.cols.slice();
      var lastIx = draft.length - 1;
      var inTable = draft.map(function (id, i) {
        var f = fields[id];
        var label = esc(f ? f.label : id);
        if (id === "claim") {
          return '<li class="ork-cp-item ork-cp-item--lock" data-cp-idx="' + i + '" data-cp-id="claim">' +
            '<label class="ork-cp-rowcheck"><input type="checkbox" checked disabled></label>' +
            '<span class="ork-cp-item__label">Рекламация · закреплена</span></li>';
        }
        var upOff = i <= 1;
        var downOff = i >= lastIx;
        return '<li class="ork-cp-item" draggable="true" data-cp-idx="' + i + '" data-cp-id="' + esc(id) + '">' +
          '<label class="ork-cp-rowcheck"><input type="checkbox" class="ork-cp-chk-on" data-cp-in="' + esc(id) + '" checked></label>' +
          '<span class="ork-cp-item__label">' + label + "</span>" +
          '<span class="ork-cp-item__actions">' +
          '<button type="button" class="ork-cp-arrow' + (upOff ? " ork-cp-arrow--off" : "") + '" data-cp-up="' + i + '" aria-label="Выше"' + (upOff ? " disabled" : "") + ">↑</button>" +
          '<button type="button" class="ork-cp-arrow' + (downOff ? " ork-cp-arrow--off" : "") + '" data-cp-down="' + i + '" aria-label="Ниже"' + (downOff ? " disabled" : "") + ">↓</button>" +
          "</span></li>";
      }).join("");
      var avail = fieldKeys(fields, {}).filter(function (k) { return draft.indexOf(k) < 0; });
      var byGroup = GROUP_ORDER.map(function (g) {
        var items = avail.filter(function (id) { return fields[id].group === g; });
        if (!items.length) return "";
        return '<div class="ork-cp-group"><div class="ork-cp-group__title">' + esc(g) + "</div>" + items.map(function (id) {
          return '<label class="ork-cp-check"><input type="checkbox" data-cp-add="' + esc(id) + '"><span>' + esc(fields[id].label) + "</span></label>";
        }).join("") + "</div>";
      }).join("");
      return '<div class="ork-overlay" data-overlay="cols"><div class="ork-cp" role="dialog" aria-labelledby="ork-cp-title">' +
        '<div class="ork-cp__head"><h2 id="ork-cp-title">Колонки</h2>' +
        '<button type="button" class="workspace-button workspace-button--primary" data-cp-ok>Готово</button></div>' +
        '<div class="ork-cp__top">' +
        '<p class="ork-cp-hint">Перетаскивайте выбранные строки или используйте стрелки: порядок сразу меняется в таблице. Номер рекламации закреплён первым.</p>' +
        '<div class="ork-cp-toolbar">' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-cp-all>Выбрать все</button>' +
        '<button type="button" class="workspace-button workspace-button--secondary" data-cp-def>По умолчанию</button>' +
        "</div><div class=\"ork-cp-divider\" role=\"presentation\"></div></div>" +
        '<div class="ork-cp__scroll">' +
        '<h3 class="ork-cp-section">В таблице</h3><ul class="ork-cp-list">' + inTable + "</ul>" +
        '<h3 class="ork-cp-section">Добавить</h3><div class="ork-cp-add">' + byGroup + "</div></div></div></div>";
    },

    bind: function (ctx, root, state, fields, fieldsCtx, store, rerender, all) {
      function clearSelectedView() {
        if (ui.selectedViewIdx !== "") ui.selectedViewIdx = "";
      }
      function poolRowsLocal() {
        return all.filter(function (row) {
          if (state.tab === "arch") {
            if (!rowIsArchiveTab(row)) return false;
            if (state.archdel) return rowIsDeleted(row);
            return true;
          }
          return !rowIsArchiveTab(row);
        });
      }
      function filteredLocal() {
        var needle = (state.q || "").trim().toLowerCase();
        return poolRowsLocal().filter(function (row) {
          if (!applyTab(row, state.tab)) return false;
          if (state.tab === "arch" && state.archdel && !rowIsDeleted(row)) return false;
          if (needle && !(String(row.num).toLowerCase().indexOf(needle) >= 0 || String(row.client).toLowerCase().indexOf(needle) >= 0)) return false;
          return Object.keys(state.cond).every(function (k) { return matchCond(row, k, state.cond[k], fields); });
        });
      }
      ui._rerender = rerender;
      if (!ui.docClickBound) {
        ui.docClickBound = true;
        document.addEventListener("mousedown", function (e) {
          if (!ui.colPop || ui.colPopAnchor !== "header") return;
          if (e.target.closest("#ork-colpop-portal") || e.target.closest(".ork-col-filt")) return;
          ui.colPop = null;
          ui.colPopAnchor = null;
          if (typeof ui._rerender === "function") ui._rerender();
        });
      }
      bindCondWidgets(root);
      var colPortal = document.getElementById("ork-colpop-portal");
      if (colPortal) bindCondWidgets(colPortal);
      if (!ui.colPopLayoutBound) {
        ui.colPopLayoutBound = true;
        var relayout = function () {
          if (!ui.colPop || ui.colPopAnchor !== "header") return;
          var listRoot = document.getElementById("ork-claims");
          if (listRoot) window.OrkClaimsList.positionColPopoverPortal(listRoot, ui.colPop);
        };
        window.addEventListener("resize", relayout);
        window.addEventListener("scroll", relayout, true);
      }
      function bindColPopHandlers(host) {
        if (!host) return;
        host.querySelectorAll("[data-colpop-inner]").forEach(function (el) {
          el.addEventListener("click", function (e) { e.stopPropagation(); });
        });
        host.querySelectorAll("[data-colpop-apply]").forEach(function (btn) {
          btn.addEventListener("click", function (e) {
            e.stopPropagation();
            var id = ui.colPop;
            if (!id) return;
            var f = fields[id];
            var scope = document.querySelector('[data-colpop-for="' + id + '"]');
            var v = window.OrkClaimsList.readCondInput(root, id, f, scope);
            if (v) state.cond[id] = v; else delete state.cond[id];
            ui.colPop = null;
            ui.colPopAnchor = null;
            rerender();
          });
        });
        host.querySelectorAll("[data-colpop-clear]").forEach(function (btn) {
          btn.addEventListener("click", function (e) {
            e.stopPropagation();
            if (ui.colPop) delete state.cond[ui.colPop];
            ui.colPop = null;
            ui.colPopAnchor = null;
            rerender();
          });
        });
      }
      bindColPopHandlers(colPortal);
      root.querySelectorAll("[data-cl-tab]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          clearSelectedView();
          state.tab = btn.getAttribute("data-cl-tab");
          state.archdel = false;
          resetSelectionForTab(state.tab);
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-arch-del]").forEach(function (btn) {
        btn.addEventListener("click", function () { state.archdel = true; rerender(); });
      });
      root.querySelectorAll("[data-cl-arch-all]").forEach(function (btn) {
        btn.addEventListener("click", function () { state.archdel = false; rerender(); });
      });
      function rowsByIds(ids) {
        var map = {};
        all.forEach(function (r) { map[r.id] = r; });
        return ids.map(function (id) { return map[id]; }).filter(Boolean);
      }
      function openLcModal(kind, ids) {
        lifecycleModal = { kind: kind, ids: ids, rows: rowsByIds(ids), reason: "", confirm: "" };
        rerender();
      }
      function runLcRequest(path, body) {
        return ctx.request("/api/ork/claims/" + path, { method: "POST", body: body }).then(function (res) {
          lifecycleModal = null;
          resetSelectionForTab(state.tab);
          ui.listFlash = res.message || "Готово";
          return window.OrkClaimsList.load(ctx);
        });
      }
      root.querySelectorAll("[data-cl-row-id]").forEach(function (inp) {
        inp.addEventListener("click", function (e) { e.stopPropagation(); });
        inp.addEventListener("change", function (e) {
          e.stopPropagation();
          var id = inp.getAttribute("data-cl-row-id");
          if (inp.checked) rowSelection.ids[id] = true;
          else delete rowSelection.ids[id];
          rerender();
        });
      });
      var checkAll = root.querySelector("[data-cl-check-all]");
      if (checkAll) {
        checkAll.addEventListener("click", function (e) { e.stopPropagation(); });
        checkAll.addEventListener("change", function () {
          var vis = filteredLocal();
          vis.forEach(function (r) {
            if (checkAll.checked) rowSelection.ids[r.id] = true;
            else delete rowSelection.ids[r.id];
          });
          rerender();
        });
      }
      root.querySelectorAll("[data-cl-sel-all]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          filteredLocal().forEach(function (r) { rowSelection.ids[r.id] = true; });
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-sel-none]").forEach(function (btn) {
        btn.addEventListener("click", function () { resetSelectionForTab(state.tab); rerender(); });
      });
      root.querySelectorAll("[data-cl-bulk-archive]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var ids = selectedIds();
          if (!ids.length) return;
          if (state.tab === "arch") {
            runLcRequest("unarchive", { ids: ids }).catch(function (err) {
              if (window.orkShowToast) window.orkShowToast((err && err.message) || "Ошибка");
            });
            return;
          }
          openLcModal("archive", ids);
        });
      });
      root.querySelectorAll("[data-cl-bulk-delete]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var ids = selectedIds();
          if (!ids.length) return;
          var sel = rowsByIds(ids);
          var onlyDeleted = sel.every(function (r) { return rowIsDeleted(r); });
          if (onlyDeleted && listCapabilities.manage_deleted) openLcModal("purge", ids);
          else openLcModal("delete", sel.filter(function (r) { return !rowIsDeleted(r); }).map(function (r) { return r.id; }));
        });
      });
      root.querySelectorAll("[data-lc-overlay]").forEach(function (ov) {
        ov.addEventListener("click", function (e) { if (e.target === ov) { lifecycleModal = null; rerender(); } });
      });
      root.querySelectorAll("[data-lc-cancel]").forEach(function (btn) {
        btn.addEventListener("click", function () { lifecycleModal = null; rerender(); });
      });
      var lcReason = root.querySelector("[data-lc-reason]");
      if (lcReason) {
        lcReason.addEventListener("input", function () { lifecycleModal.reason = lcReason.value; });
        lcReason.focus();
      }
      var lcConfirm = root.querySelector("[data-lc-confirm]");
      if (lcConfirm) {
        lcConfirm.focus();
        lcConfirm.addEventListener("input", function () {
          lifecycleModal.confirm = lcConfirm.value;
          var okBtn = root.querySelector("[data-lc-ok]");
          if (okBtn && window.OrkClaimLifecycleUi) {
            var bad = String(lcConfirm.value).trim() !== window.OrkClaimLifecycleUi.purgeExpect(lifecycleModal);
            okBtn.disabled = bad;
            okBtn.classList.toggle("ork-lc-ok--disabled", bad);
          }
        });
        lcConfirm.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { var ok = root.querySelector("[data-lc-ok]"); if (ok) ok.click(); }
        });
      }
      if (lcReason) {
        lcReason.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { var ok2 = root.querySelector("[data-lc-ok]"); if (ok2) ok2.click(); }
        });
      }
      root.querySelectorAll("[data-lc-ok]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          if (!lifecycleModal || btn.disabled) return;
          var m = lifecycleModal;
          var body = { ids: m.ids };
          if (m.kind === "purge") body.confirm = String(m.confirm || "").trim();
          else body.reason = String(m.reason || "").trim();
          var path = m.kind === "archive" ? "archive" : m.kind === "purge" ? "purge" : "delete";
          runLcRequest(path, body).catch(function (err) {
            var st = root.querySelector("[data-lc-status]");
            if (st) st.textContent = (err && err.message) || "Ошибка";
          });
        });
      });
      var search = root.querySelector("[data-cl-search]");
      if (search) {
        var timer;
        search.addEventListener("input", function () {
          clearSelectedView();
          state.q = search.value;
          clearTimeout(timer);
          timer = setTimeout(rerender, 200);
        });
      }
      root.querySelectorAll("[data-cl-new]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.newClaimOpen = !ui.newClaimOpen;
          rerender();
        });
      });
      var newCancel = root.querySelector("#ork-new-cancel");
      if (newCancel) {
        newCancel.addEventListener("click", function () {
          ui.newClaimOpen = false;
          ui.newClaimStatus = "";
          rerender();
        });
      }
      var clientQ = root.querySelector("#ork-new-client-q");
      var suggestEl = root.querySelector("#ork-new-client-suggest");
      if (clientQ && suggestEl) {
        var cTimer;
        clientQ.addEventListener("input", function () {
          ui.newClaimClientQ = clientQ.value;
          clearTimeout(cTimer);
          cTimer = setTimeout(function () {
            var q = clientQ.value.trim();
            if (q.length < 2) { suggestEl.innerHTML = ""; return; }
            ctx.request("/api/clients/v3/list?q=" + encodeURIComponent(q) + "&limit=8").then(function (res) {
              var items = res.items || res.rows || [];
              suggestEl.innerHTML = items.map(function (it) {
                var guid = it.guid_client || it.guid || it.id;
                var label = it.name_client || it.name || it.label || "";
                var mgr = it.manager_name || "";
                return '<li><button type="button" class="pc-link" data-new-client-pick="' + esc(guid) + '" data-new-client-label="' +
                  esc(label) + '" data-new-client-mgr="' + esc(mgr) + '">' + esc(label) + (mgr ? " · " + esc(mgr) : "") + "</button></li>";
              }).join("");
              suggestEl.querySelectorAll("[data-new-client-pick]").forEach(function (b) {
                b.addEventListener("click", function () {
                  ui.newClaimClientPick = {
                    guid: b.getAttribute("data-new-client-pick"),
                    label: b.getAttribute("data-new-client-label"),
                    manager: b.getAttribute("data-new-client-mgr"),
                  };
                  suggestEl.innerHTML = "";
                  rerender();
                });
              });
            }).catch(function () { suggestEl.innerHTML = ""; });
          }, 250);
        });
      }
      var newSubmit = root.querySelector("#ork-new-submit");
      if (newSubmit) {
        newSubmit.addEventListener("click", function () {
          var pick = ui.newClaimClientPick;
          if (!pick || !pick.guid) {
            ui.newClaimStatus = "Выберите клиента.";
            rerender();
            return;
          }
          var leadEl = root.querySelector('input[name="ork-new-lead"]:checked');
          var body = {
            lk_client_guid: pick.guid,
            category: (root.querySelector("#ork-new-cat") || {}).value,
            claim_type: (root.querySelector("#ork-new-type") || {}).value,
            amount_estimate: (root.querySelector("#ork-new-amount") || {}).value,
            due_at: (root.querySelector("#ork-new-due") || {}).value,
            lead_mode: leadEl ? leadEl.value : "agents",
            description: (root.querySelector("#ork-new-desc") || {}).value,
          };
          ui.newClaimStatus = "Создаём…";
          rerender();
          ctx.request("/api/ork/claims", { method: "POST", body: body }).then(function (res) {
            window.location.href = "/ork/claims/" + encodeURIComponent(res.claim_id);
          }).catch(function (err) {
            ui.newClaimStatus = (err && err.message) || "Ошибка";
            rerender();
          });
        });
      }
      root.querySelectorAll("[data-cl-quick]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          clearSelectedView();
          var id = btn.getAttribute("data-cl-quick");
          var val = btn.getAttribute("data-cl-qval");
          if (state.cond[id] === val) delete state.cond[id];
          else state.cond[id] = val;
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-reset]").forEach(function (btn) {
        btn.addEventListener("click", function () { clearSelectedView(); ui.saveViewOpen = null; state.cond = {}; state.q = ""; rerender(); });
      });
      root.querySelectorAll("[data-cl-rm]").forEach(function (btn) {
        btn.addEventListener("click", function () { clearSelectedView(); delete state.cond[btn.getAttribute("data-cl-rm")]; rerender(); });
      });
      root.querySelectorAll("[data-sort]").forEach(function (th) {
        th.addEventListener("click", function (e) {
          if (e.target.closest(".ork-col-filt")) return;
          clearSelectedView();
          var id = th.getAttribute("data-sort");
          if (state.sort === id) state.rev = !state.rev;
          else { state.sort = id; state.rev = false; }
          rerender();
        });
      });
      root.querySelectorAll("[data-col-filt]").forEach(function (btn) {
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          var id = btn.getAttribute("data-col-filt");
          if (ui.colPop === id && ui.colPopAnchor === "header") {
            ui.colPop = null;
            ui.colPopAnchor = null;
          } else {
            ui.colPop = id;
            ui.colPopAnchor = "header";
          }
          rerender();
        });
      });
      root.querySelectorAll("[data-fp-rm]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          delete state.cond[btn.getAttribute("data-fp-rm")];
          rerender();
        });
      });
      function go(href) {
        persistNav(store);
        window.location.href = href;
      }
      root.querySelectorAll(".ork-claim-row, .ork-mcard").forEach(function (el) {
        el.addEventListener("click", function (e) {
          if (e.target.closest(".ork-cl-rowchk, [data-cl-row-id], [data-cl-check-all]")) return;
          go(el.getAttribute("data-href"));
        });
        el.addEventListener("keydown", function (e) { if (e.key === "Enter") go(el.getAttribute("data-href")); });
      });
      root.querySelectorAll("[data-cl-filters]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.panel = "filters";
          ui.fpGroupsOpen = false;
          ui.fpFieldPick = null;
          rerender();
        });
      });
      root.querySelectorAll(".ork-fp, .ork-cp").forEach(function (el) {
        el.addEventListener("click", function (e) { e.stopPropagation(); });
      });
      root.querySelectorAll('[data-overlay="cols"]').forEach(function (el) {
        el.addEventListener("click", function (e) {
          if (e.target === el) {
            ui.panel = null;
            ui.colsDraft = null;
            rerender();
          }
        });
      });
      var fpSearch = root.querySelector("[data-fp-search]");
      if (fpSearch) {
        fpSearch.addEventListener("input", function () {
          ui.fpSearch = fpSearch.value;
          if (ui.fpSearch.trim() && !ui.fpGroupsOpen) {
            ui.fpGroupsOpen = true;
            rerender();
            return;
          }
          rerender();
        });
      }
      root.querySelectorAll('[data-overlay="filters"]').forEach(function (el) {
        el.addEventListener("click", function (e) {
          if (e.target === el) {
            ui.panel = null;
            ui.fpFieldPick = null;
            rerender();
          }
        });
      });
      root.querySelectorAll("[data-fp-close]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.panel = null;
          ui.fpFieldPick = null;
          rerender();
        });
      });
      root.querySelectorAll("[data-fp-toggle]").forEach(function (btn) {
        btn.addEventListener("click", function () { ui.fpGroupsOpen = !ui.fpGroupsOpen; rerender(); });
      });
      root.querySelectorAll("[data-fp-pick-field]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-fp-pick-field");
          ui.fpFieldPick = ui.fpFieldPick === id ? null : id;
          rerender();
        });
      });
      root.querySelectorAll("[data-fp-cond-apply]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-fp-cond-apply");
          var f = fields[id];
          var scope = root.querySelector('[data-fp-editor="' + id + '"]');
          var v = window.OrkClaimsList.readCondInput(root, id, f, scope);
          if (v) state.cond[id] = v; else delete state.cond[id];
          ui.fpFieldPick = null;
          rerender();
        });
      });
      root.querySelectorAll("[data-fp-cond-clear]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var id = btn.getAttribute("data-fp-cond-clear");
          delete state.cond[id];
          ui.fpFieldPick = null;
          rerender();
        });
      });
      root.querySelectorAll("[data-fp-apply]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var sortSel = root.querySelector("[data-fp-sort]");
          if (sortSel) state.sort = sortSel.value;
          var rev = root.querySelector("[data-fp-rev]");
          state.rev = rev && rev.checked;
          ui.panel = null;
          ui.fpFieldPick = null;
          rerender();
        });
      });
      function commitSaveView(place) {
        var inp = root.querySelector("[data-cl-save-inp]");
        var name = inp && inp.value ? inp.value.trim() : "";
        if (!name) return;
        store.views = store.views || [];
        store.views.push({ name: name, snapshot: saveViewSnapshot(state) });
        ui.saveViewOpen = null;
        ui.selectedViewIdx = String(store.views.length - 1);
        writeStore(store);
        rerender();
      }
      root.querySelectorAll("[data-cl-save-open]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.saveViewOpen = btn.getAttribute("data-cl-save-open");
          rerender();
          var inp = root.querySelector("[data-cl-save-inp]");
          if (inp) inp.focus();
        });
      });
      root.querySelectorAll("[data-cl-save-ok]").forEach(function (btn) {
        btn.addEventListener("click", function () { commitSaveView(btn.getAttribute("data-cl-save-place")); });
      });
      root.querySelectorAll("[data-cl-save-inp]").forEach(function (inp) {
        inp.addEventListener("keydown", function (e) {
          if (e.key === "Enter") { e.preventDefault(); commitSaveView(ui.saveViewOpen); }
        });
      });
      root.querySelectorAll("[data-cl-cols]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.panel = "cols";
          ui.colsDraft = state.cols.slice();
          rerender();
        });
      });
      function cpDraftMutate(mut) {
        var draft = (ui.colsDraft || state.cols).slice();
        var before = draft.join("\0");
        mut(draft);
        if (draft.join("\0") === before) return;
        applyColsDraft(state, fields, draft);
        rerender();
      }
      root.querySelectorAll("[data-cp-up]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var i = Number(btn.getAttribute("data-cp-up"));
          cpDraftMutate(function (draft) {
            if (i <= 1 || draft[i] === "claim") return;
            var t = draft[i - 1]; draft[i - 1] = draft[i]; draft[i] = t;
          });
        });
      });
      root.querySelectorAll("[data-cp-down]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var i = Number(btn.getAttribute("data-cp-down"));
          cpDraftMutate(function (draft) {
            if (i >= draft.length - 1 || draft[i] === "claim") return;
            var t = draft[i + 1]; draft[i + 1] = draft[i]; draft[i] = t;
          });
        });
      });
      var dragFrom = null;
      root.querySelectorAll(".ork-cp-item[draggable]").forEach(function (li) {
        li.addEventListener("dragstart", function (e) {
          if (e.target && e.target.closest && e.target.closest("button, input, label")) {
            e.preventDefault();
            return;
          }
          dragFrom = Number(li.getAttribute("data-cp-idx"));
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        });
        li.addEventListener("dragover", function (e) { e.preventDefault(); });
        li.addEventListener("drop", function (e) {
          e.preventDefault();
          var to = Number(li.getAttribute("data-cp-idx"));
          if (dragFrom === null || dragFrom === to || dragFrom === 0 || to === 0) return;
          cpDraftMutate(function (draft) {
            var id = draft[dragFrom];
            draft.splice(dragFrom, 1);
            draft.splice(to, 0, id);
          });
          dragFrom = null;
        });
      });
      root.querySelectorAll("input[data-cp-in]").forEach(function (inp) {
        inp.addEventListener("change", function () {
          if (inp.checked) return;
          var id = inp.getAttribute("data-cp-in");
          if (!id || id === "claim") return;
          cpDraftMutate(function (draft) {
            var ix = draft.indexOf(id);
            if (ix >= 0) draft.splice(ix, 1);
          });
        });
      });
      root.querySelectorAll("[data-cp-add]").forEach(function (inp) {
        inp.addEventListener("change", function () {
          if (!inp.checked) return;
          var id = inp.getAttribute("data-cp-add");
          cpDraftMutate(function (draft) {
            if (draft.indexOf(id) < 0) draft.push(id);
          });
        });
      });
      root.querySelectorAll("[data-cp-def]").forEach(function (btn) {
        btn.addEventListener("click", function () { applyColsDraft(state, fields, DEFAULT_COLS.slice()); rerender(); });
      });
      root.querySelectorAll("[data-cp-all]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var all = fieldKeys(fields, {});
          if (all.indexOf("claim") < 0) all.unshift("claim");
          applyColsDraft(state, fields, all);
          rerender();
        });
      });
      root.querySelectorAll("[data-cp-ok]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          ui.panel = null;
          ui.colsDraft = null;
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-view]").forEach(function (btn) {
        btn.addEventListener("click", function () { clearSelectedView(); state.view = btn.getAttribute("data-cl-view"); rerender(); });
      });
      var viewMenuBtn = root.querySelector("[data-cl-view-menu]");
      if (viewMenuBtn) {
        viewMenuBtn.addEventListener("click", function (e) {
          e.stopPropagation();
          ui.viewMenuOpen = !ui.viewMenuOpen;
          rerender();
        });
      }
      root.querySelectorAll("[data-cl-fs], [data-cl-fs-exit]").forEach(function (btn) {
        btn.addEventListener("click", function () { state.fs = btn.hasAttribute("data-cl-fs-exit") ? false : !state.fs; rerender(); });
      });
      root.querySelectorAll("[data-cl-cut]").forEach(function (sel) {
        sel.addEventListener("change", function () {
          state.cut = sel.value;
          if (state.cut2 === state.cut) state.cut2 = "";
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-cut2]").forEach(function (sel) {
        sel.addEventListener("change", function () {
          state.cut2 = sel.value;
          if (!state.cut2) state.pm = "n";
          rerender();
        });
      });
      root.querySelectorAll("[data-cl-pm]").forEach(function (sel) {
        sel.addEventListener("change", function () { state.pm = sel.value; rerender(); });
      });
      function applySummaryDrill(cutId, val, cut2Id, val2) {
        state.view = "list";
        if (cutId) {
          if (val) state.cond[cutId] = val;
          else delete state.cond[cutId];
        }
        if (cut2Id) {
          if (val2) state.cond[cut2Id] = val2;
          else delete state.cond[cut2Id];
        }
        rerender();
      }
      root.querySelectorAll("[data-sum-drill]").forEach(function (btn) {
        btn.addEventListener("click", function (e) {
          e.stopPropagation();
          applySummaryDrill(
            btn.getAttribute("data-sum-cut"),
            btn.getAttribute("data-sum-val"),
            btn.getAttribute("data-sum-cut2"),
            btn.getAttribute("data-sum-val2"),
          );
        });
      });
      root.querySelectorAll(".ork-sum-row--drill").forEach(function (tr) {
        tr.addEventListener("click", function () {
          applySummaryDrill(tr.getAttribute("data-sum-cut"), tr.getAttribute("data-cut-val"), null, null);
        });
        tr.addEventListener("keydown", function (e) { if (e.key === "Enter") tr.click(); });
      });
      var vpick = root.querySelector("[data-cl-viewpick]");
      if (vpick) {
        vpick.addEventListener("change", function () {
          var idx = vpick.value;
          ui.selectedViewIdx = idx;
          if (idx === "") { rerender(); return; }
          var v = store.views[Number(idx)];
          if (!v || !v.snapshot) return;
          applyViewSnapshot(state, v.snapshot);
          rerender();
        });
      }
      var vdel = root.querySelector("[data-cl-viewdel]");
      if (vdel) {
        vdel.addEventListener("click", function () {
          if (ui.selectedViewIdx === "") return;
          store.views.splice(Number(ui.selectedViewIdx), 1);
          ui.selectedViewIdx = "";
          writeStore(store);
          rerender();
        });
      }
    },

    buildFieldsContext: buildFieldsContext,
    fieldKeys: fieldKeys,
    testUi: function (patch) { Object.assign(ui, patch); },

    readCondInput: function (root, id, f, scope) {
      if (!f) return "";
      var base = scope || root;
      if (f.type === "text") {
        var inp = base.querySelector('[data-cond-inp="' + id + '"]');
        return inp && inp.value.trim() ? inp.value.trim() : "";
      }
      if (f.type === "number" || f.type === "date") {
        var lo = base.querySelector('[data-cond-lo="' + id + '"]');
        var hi = base.querySelector('[data-cond-hi="' + id + '"]');
        var a = lo && lo.value ? lo.value : "";
        var b = hi && hi.value ? hi.value : "";
        return a || b ? a + ".." + b : "";
      }
      if (f.type === "bool") {
        var hid = base.querySelector('[data-cond-bool-val="' + id + '"]');
        return hid && hid.value ? hid.value : "";
      }
      var list = base.querySelector('[data-cond-list="' + id + '"]');
      if (!list) return "";
      var vals = [];
      list.querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) { vals.push(cb.value); });
      return vals.join("|");
    },
  };
})();