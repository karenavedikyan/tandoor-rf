(function () {
  "use strict";
  var api = window.TandoorRf;
  if (!api) return;

  var ICONS = {
    ork: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2v20M5 7h14M7 17h10"/></svg>',
    tan_tracker: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 8v13H3V8"/><path d="M1 8h22v3H1zM10 12h4"/></svg>',
    assignment: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 12a9 9 0 1 0 9-9"/><path d="M3 12h9V3"/></svg>',
    review: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 15 9 22 9 17 14 19 21 12 17 5 21 7 14 2 9 9 9"/></svg>',
    admin_task: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M8 10h8M8 14h5"/></svg>',
    system: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/></svg>',
    done: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6 9 17l-5-5"/></svg>',
  };

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function mskParts(ms) {
    var d = new Date(ms);
    var fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Moscow",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return Object.fromEntries(fmt.formatToParts(d).map(function (p) { return [p.type, p.value]; }));
  }

  function formatTime(at, done) {
    if (done) return "Сделано";
    var ms = Date.parse(at);
    if (!Number.isFinite(ms)) return "";
    var p = mskParts(ms);
    var now = mskParts(Date.now());
    var day = p.year + "-" + p.month + "-" + p.day;
    var today = now.year + "-" + now.month + "-" + now.day;
    if (day === today) return p.hour + ":" + p.minute;
    var y = new Date(ms);
    y.setDate(y.getDate() + 1);
    var yp = mskParts(y.getTime());
    if (day === yp.year + "-" + yp.month + "-" + yp.day) return "вчера";
    return p.day + "." + p.month;
  }

  function iconFor(item) {
    if (item.done) return ICONS.done;
    if (item.kind === "review") return ICONS.review;
    if (item.source === "ork") return ICONS.ork;
    if (item.source === "tan_tracker") return ICONS.tan_tracker;
    if (item.source === "admin_task") return ICONS.admin_task;
    if (item.source === "assignment") return ICONS.assignment;
    return ICONS.system;
  }

  function mountLkBell(host) {
    if (!host || host.dataset.lkBellMounted) return;
    host.dataset.lkBellMounted = "1";
    host.classList.add("lk-bell-host");

    var link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/lk-bell.css?v=1";
    document.head.appendChild(link);

    host.innerHTML =
      '<button type="button" class="lk-bell-btn" id="lk-bell-btn" aria-label="Уведомления" aria-expanded="false" aria-haspopup="dialog">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>' +
      '<span class="lk-bell-count" id="lk-bell-count" hidden></span></button>';

    var bell = host.querySelector("#lk-bell-btn");
    var countEl = host.querySelector("#lk-bell-count");
    var shell = window.ClientsShell;
    var preview = Boolean(shell && shell.getPreviewState && shell.getPreviewState().active);
    var data = null;
    var open = false;
    var backdrop = null;
    var panel = null;
    var expanded = { fresh: 5, earlier: 5 };
    var pollTimer = null;

    function totalCount() {
      if (!data || !data.counts) return 0;
      return (data.counts.act || 0) + (data.counts.fresh || 0);
    }

    function updateBadge() {
      var n = totalCount();
      countEl.hidden = !n;
      countEl.textContent = n > 99 ? "99+" : String(n);
      bell.setAttribute("aria-label", "Уведомления: " + n + " новых");
    }

    function rowHtml(item) {
      return (
        '<button type="button" class="lk-bell-row' +
        (item.done ? " lk-bell-row--done" : "") +
        '" data-lk-bell-href="' +
        esc(item.href) +
        '" data-lk-bell-id="' +
        esc(item.id) +
        '" data-lk-bell-state="' +
        esc(item.state) +
        '">' +
        '<span class="lk-bell-row__icon" aria-hidden="true">' +
        iconFor(item) +
        "</span>" +
        '<span class="lk-bell-row__body"><span class="lk-bell-row__title">' +
        esc(item.title) +
        '</span><span class="lk-bell-row__sub">' +
        esc(item.subtitle) +
        '</span></span><span class="lk-bell-row__time">' +
        esc(formatTime(item.at, item.done)) +
        "</span></button>"
      );
    }

    function groupHtml(id, title, items, total, extraClass, readAll, showCount) {
      if (!items.length) return "";
      var limit = expanded[id] || 5;
      var shown = expanded[id] === "all" ? items : items.slice(0, limit);
      var rest = items.length - shown.length;
      var titleHtml =
        '<span>' +
        esc(title) +
        (showCount && total
          ? '<span class="lk-bell-group__count" aria-label="Количество">' + esc(String(total)) + "</span>"
          : "") +
        "</span>";
      return (
        '<section class="lk-bell-group" data-group="' +
        esc(id) +
        '"><div class="lk-bell-group__title ' +
        (extraClass || "") +
        '">' +
        titleHtml +
        (readAll ? '<button type="button" class="lk-bell-read-all" data-lk-bell-read-all>Прочитано</button>' : "") +
        "</div>" +
        shown.map(rowHtml).join("") +
        (rest > 0
          ? '<button type="button" class="lk-bell-more" data-lk-bell-more="' +
            esc(id) +
            '" data-lk-bell-more-count="' +
            rest +
            '">Показать ещё ' +
            rest +
            "</button>"
          : "") +
        "</section>"
      );
    }

    function renderPanel() {
      if (!panel || !data) return;
      var act = data.act || [];
      var fresh = data.fresh || [];
      var earlier = data.earlier || [];
      var emptyTop = !act.length && !fresh.length;
      var body = "";
      if (data._loading) {
        body += '<div class="lk-bell-loading"><p>Загрузка…</p></div>';
      } else if (emptyTop) {
        body +=
          '<div class="lk-bell-empty"><div aria-hidden="true">' +
          ICONS.done +
          '</div><h3>Всё сделано</h3><p>Новых уведомлений нет.</p></div>';
      }
      body += groupHtml("act", "Ход за вами", act, act.length, "lk-bell-group__title--act", false, true);
      body += groupHtml(
        "fresh",
        "Новое",
        fresh,
        data.freshTotal != null ? data.freshTotal : fresh.length,
        "",
        !preview && fresh.length > 0,
        true,
      );
      body += groupHtml(
        "earlier",
        "Раньше",
        earlier,
        data.earlierTotal != null ? data.earlierTotal : earlier.length,
        "lk-bell-group__title--old",
        false,
        false,
      );
      panel.querySelector(".lk-bell-scroll").innerHTML = body;
    }

    function positionPanel() {
      if (!panel || window.innerWidth <= 700) return;
      var r = bell.getBoundingClientRect();
      panel.style.top = r.bottom + 8 + "px";
      panel.style.right = Math.max(8, window.innerWidth - r.right) + "px";
      panel.style.left = "auto";
    }

    function close() {
      open = false;
      bell.setAttribute("aria-expanded", "false");
      document.body.style.overflow = "";
      if (backdrop) backdrop.remove();
      if (panel) panel.remove();
      backdrop = null;
      panel = null;
      bell.focus();
    }

    function openPanel() {
      if (open) return;
      open = true;
      bell.setAttribute("aria-expanded", "true");
      backdrop = document.createElement("div");
      backdrop.className = "lk-bell-backdrop";
      panel = document.createElement("aside");
      panel.className = "lk-bell-panel";
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
      panel.setAttribute("aria-label", "Уведомления");
      panel.innerHTML =
        '<header class="lk-bell-panel__head"><h2>Уведомления</h2><div class="lk-bell-panel__icons">' +
        '<a class="lk-bell-icon-btn" href="/profile" aria-label="Настройки каналов">' +
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51H21a2 2 0 1 1 0 4h-.09c-.69.25-1.16.85-1 1.51Z"/></svg></a>' +
        '<button type="button" class="lk-bell-icon-btn" data-lk-bell-close aria-label="Закрыть">' +
        '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18M6 6l12 12"/></svg></button>' +
        '</div></header><div class="lk-bell-scroll"></div>';
      document.body.appendChild(backdrop);
      document.body.appendChild(panel);
      document.body.style.overflow = "hidden";
      positionPanel();
      data = { _loading: true, act: [], fresh: [], earlier: [], counts: data && data.counts };
      renderPanel();
      void loadFull();
    }

    function loadSummary() {
      return api.apiRequest("/api/notifications?summary=1").then(function (r) {
        if (r.response.status === 401 || r.response.status === 403) return;
        if (!r.response.ok || !r.data) return;
        if (!data) data = { act: [], fresh: [], earlier: [], counts: r.data.counts };
        else data.counts = r.data.counts;
        updateBadge();
      });
    }

    function loadFull() {
      return api.apiRequest("/api/notifications").then(function (r) {
        if (!panel) return;
        if (!r.response.ok) {
          panel.querySelector(".lk-bell-scroll").innerHTML =
            '<div class="lk-bell-error"><p>Не удалось загрузить уведомления</p><button type="button" class="lk-bell-more" data-lk-bell-retry>Повторить</button></div>';
          return;
        }
        data = r.data;
        updateBadge();
        renderPanel();
      });
    }

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape" && open) close();
    });

    bell.addEventListener("click", function () {
      if (open) close();
      else openPanel();
    });

    document.addEventListener("click", function (ev) {
      if (!open) return;
      if (ev.target === backdrop) {
        close();
        return;
      }
      if (ev.target.closest("[data-lk-bell-close]")) {
        close();
        return;
      }
      if (ev.target.closest("[data-lk-bell-retry]")) {
        void loadFull();
        return;
      }
      if (ev.target.closest("[data-lk-bell-more]")) {
        var moreBtn = ev.target.closest("[data-lk-bell-more]");
        var g = moreBtn.getAttribute("data-lk-bell-more");
        expanded[g] = "all";
        renderPanel();
        return;
      }
      if (ev.target.closest("[data-lk-bell-read-all]")) {
        if (preview) return;
        void api
          .apiRequest("/api/notifications/read", { method: "POST", body: { all: true } })
          .then(function () { return loadFull(); });
        return;
      }
      var row = ev.target.closest("[data-lk-bell-href]");
      if (!row || !panel.contains(row)) return;
      var href = row.getAttribute("data-lk-bell-href");
      var id = row.getAttribute("data-lk-bell-id");
      var state = row.getAttribute("data-lk-bell-state");
      var go = function () {
        close();
        window.location.assign(href);
      };
      if (state === "new" && !preview && id) {
        void api
          .apiRequest("/api/notifications/read", { method: "POST", body: { ids: [id] } })
          .catch(function () {})
          .finally(go);
      } else go();
    });

    function refresh() {
      if (open) return loadFull();
      return loadSummary();
    }
    window.refreshLkBell = refresh;

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) void refresh();
    });
    window.addEventListener("focus", function () { void refresh(); });
    pollTimer = setInterval(function () {
      if (!document.hidden) void loadSummary();
    }, 60000);
    window.addEventListener("pagehide", function () { clearInterval(pollTimer); });
    window.addEventListener("tandoor:lk-bell-refresh", function () { void refresh(); });
    window.addEventListener("tandoor:notifications-refresh", function () { void refresh(); });

    void loadSummary();
  }

  window.mountLkBell = function (host) {
    if (!host) host = document.getElementById("assignment-notifications-mount");
    mountLkBell(host);
  };
})();