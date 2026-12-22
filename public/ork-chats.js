(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var logic = window.OrkChatsLogic;
  var acLogic = window.AgentChatLogic;
  var rootEl = document.getElementById("oc-root");
  var accessEl = document.getElementById("oc-access");
  if (!api || !shell || !rootEl || !logic) return;

  var esc = shell.escapeHtml;
  var ORIGIN = window.location.origin;
  var pollTimer = null;

  var st = {
    claimId: "",
    threadId: 0,
    screen: null,
    picker: null,
    feed: null,
    pane: "list",
    pickerOpen: false,
    pickerQ: "",
    draft: "",
    feedView: "important",
    menu: false,
    modal: null,
    loading: false,
    err: "",
    copyFeedback: null,
  };

  function jsonHeaders() {
    return { Origin: ORIGIN, "Content-Type": "application/json" };
  }

  function ico(n) {
    return '<i data-lucide="' + n + '" aria-hidden="true"></i>';
  }

  function wide() {
    return window.matchMedia && window.matchMedia("(min-width: 761px)").matches;
  }

  function syncLayout() {
    var layout = logic.mobileShellLayout(st.pane, wide());
    var el = document.getElementById("oc-shell");
    if (el) el.className = layout.shellClass;
    document.body.classList.toggle("oc-chat-mobile-full", layout.mobileFull);
    var hdr = document.querySelector(".ork-chats-page .clients-page-header");
    if (hdr) hdr.classList.toggle("clients-hidden", layout.mobileFull && st.pane === "chat");
  }

  function parseUrl() {
    var u = new URL(window.location.href);
    var claim = u.searchParams.get("claim") || "";
    var thread = Number(u.searchParams.get("thread") || 0);
    return { claim: claim, thread: thread > 0 ? thread : 0 };
  }

  function pushUrl() {
    var u = new URL(window.location.href);
    if (st.claimId) u.searchParams.set("claim", st.claimId);
    else u.searchParams.delete("claim");
    if (st.threadId > 0) u.searchParams.set("thread", String(st.threadId));
    else u.searchParams.delete("thread");
    window.history.replaceState({}, "", u.pathname + "?" + u.searchParams.toString());
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function activeThreadRow() {
    if (!st.screen || !st.screen.groups) return null;
    if (st.threadId) {
      return st.screen.groups.find(function (g) {
        return g.id === st.threadId;
      });
    }
    return st.screen.groups[0] || null;
  }

  function rowBtn(key, title, icon, row, dot) {
    var active = String(st.threadId) === String(key) || (key.indexOf("dm:") === 0 && st.threadId === row.thread_id);
    var un = (row && row.unread) || 0;
    var prev = row && row.last_message_text ? row.last_message_text.slice(0, 77) : "Сообщений пока нет";
    return (
      '<button type="button" class="oc-row' +
      (active ? " is-sel" : "") +
      '" data-oc-thread="' +
      esc(String(key)) +
      '">' +
      '<span class="oc-ava">' +
      ico(icon) +
      (dot === undefined ? "" : '<i class="oc-dot' + (dot ? " on" : "") + '"></i>') +
      "</span>" +
      '<span class="oc-rt"><strong>' +
      esc(title) +
      '</strong><span class="oc-time">' +
      esc(formatTime(row && row.last_message_at)) +
      "</span></span>" +
      '<span class="oc-rb"><span class="oc-prev">' +
      esc(prev) +
      "</span>" +
      (un ? '<b class="oc-un">' + un + "</b>" : "") +
      "</span></button>"
    );
  }

  function listHtml() {
    var sc = st.screen;
    if (!sc) return '<p class="ork-muted">Загрузка…</p>';
    var agents = (sc.agents || [])
      .map(function (a) {
        return rowBtn("dm:" + a.agent_code, a.name, "bot", a, a.leads_stage);
      })
      .join("");
    var groups = (sc.groups || [])
      .map(function (g, i) {
        var title = g.kind === "common" ? "Общая группа" : g.title || "Группа";
        return rowBtn(String(g.id), title, i === 0 ? "users" : "messages-square", g, false);
      })
      .join("");
    var adminDms = (sc.admin_direct_messages || [])
      .map(function (d) {
        return rowBtn(String(d.thread_id), d.agent_name + " · " + d.human_name, "eye", { last_message_at: null, unread: 0 }, false);
      })
      .join("");
    return (
      '<div class="oc-nav">' +
      '<button type="button" class="oc-claim-pick" data-oc-picker="1">' +
      esc("Рекламация · №" + sc.claim.claim_no + " · " + (sc.claim.client_name || "клиент")) +
      "</button>" +
      '<div class="oc-sec"><div class="oc-sec-h"><span>Агенты ' +
      (sc.agents ? sc.agents.length : 0) +
      '</span><button type="button" class="oc-link" data-oc-add-common="1">Добавить</button></div>' +
      agents +
      "</div>" +
      '<div class="oc-sec"><div class="oc-sec-h"><span>Группы ' +
      (sc.groups ? sc.groups.length : 0) +
      '</span><button type="button" class="oc-link" data-oc-create-group="1">Создать</button></div>' +
      groups +
      "</div>" +
      (adminDms ? '<div class="oc-sec"><div class="oc-sec-h"><span>Личные (админ)</span></div>' + adminDms + "</div>" : "") +
      "</div>"
    );
  }

  function feedItemHtml(it) {
    if (it.kind === "stage_divider" && it.divider) {
      return (
        '<div class="oc-stage-div">' +
        esc(it.divider.stage_title + " · ведёт " + (it.divider.agent_title || "агент")) +
        "</div>"
      );
    }
    if (it.kind !== "message" || !it.message) return "";
    var m = it.message;
    var mine = m.author_user_id && st.screen && st.screen.self_id === m.author_user_id;
    var side = m.author_kind === "human" && mine ? "oc-msg--mine" : "oc-msg--other";
    var stLbl = logic.humanStatusLabel(m.status);
    var copyKey = "m" + m.id;
    var copied = logic.messageCopyShowsCopied(st.copyFeedback === copyKey ? Date.now() : 0);
    return (
      '<div class="oc-msg ' +
      side +
      '"><div class="oc-msg__meta"><strong>' +
      esc(m.author_name) +
      '</strong><span class="oc-msg__time">' +
      esc(formatTime(m.created_at)) +
      '</span></div><div class="oc-msg__text">' +
      esc(m.text) +
      '</div><div class="oc-msg__foot">' +
      (stLbl ? '<span class="oc-msg__status">' + esc(stLbl) + "</span>" : "") +
      '<button type="button" class="oc-link" data-oc-copy="' +
      esc(String(m.id)) +
      '">' +
      (copied ? "Скопировано" : "Копировать") +
      "</button></div></div>"
    );
  }

  function chatHtml() {
    var row = activeThreadRow();
    var title = row && row.kind === "common" ? "Общая группа" : row && row.title ? row.title : "Переписка";
    var feed = st.feed || { items: [], can_write: false };
    var items = (feed.items || []).map(feedItemHtml).join("");
    var toggle =
      row && row.kind === "common"
        ? '<div class="oc-feed-toggle"><button type="button" class="oc-pill' +
          (st.feedView === "important" ? " on" : "") +
          '" data-oc-view="important">Важное</button><button type="button" class="oc-pill' +
          (st.feedView === "all" ? " on" : "") +
          '" data-oc-view="all">Всё</button></div>'
        : "";
    return (
      '<div class="oc-chat"><header class="oc-chat-h">' +
      (wide() ? "" : '<button type="button" class="oc-back" data-oc-back="1">' + ico("arrow-left") + "</button>") +
      "<h2>" +
      esc(title) +
      "</h2>" +
      '<button type="button" class="oc-link" data-oc-open-claim="1">Открыть рекламацию</button></header>" +
      toggle +
      '<div class="oc-thread" id="oc-thread">' +
      items +
      "</div>" +
      (feed.can_write
        ? '<div class="oc-compose"><textarea id="oc-draft" rows="2" placeholder="Сообщение…">' +
          esc(st.draft) +
          '</textarea><button type="button" class="clients-btn clients-btn--primary" data-oc-send="1">Отправить</button></div>'
        : '<p class="ork-muted oc-readonly">Только чтение</p>') +
      "</div>"
    );
  }

  function shellHtml() {
    return (
      '<div id="oc-shell" class="oc-shell"><aside class="oc-list">' +
      listHtml() +
      '</aside><section class="oc-main">' +
      (st.threadId ? chatHtml() : '<p class="ork-muted oc-empty">Выберите переписку</p>') +
      "</section></div>"
    );
  }

  function paint() {
    rootEl.innerHTML = shellHtml();
    syncLayout();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: rootEl });
  }

  function loadScreen() {
    if (!st.claimId) return Promise.resolve();
    return api
      .apiRequest("/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId))
      .then(function (r) {
        if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
        st.screen = r.data;
        if (!st.threadId && st.screen.common_thread_id) st.threadId = st.screen.common_thread_id;
      });
  }

  function loadFeed() {
    if (!st.claimId || !st.threadId) return Promise.resolve();
    var q = "?view=" + encodeURIComponent(st.feedView);
    return api
      .apiRequest(
        "/api/ork/claim-chats/claims/" +
          encodeURIComponent(st.claimId) +
          "/threads/" +
          st.threadId +
          "/messages" +
          q,
      )
      .then(function (r) {
        if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
        st.feed = r.data;
      });
  }

  function bootstrap() {
    st.loading = true;
    paint();
    return api.apiRequest("/api/ork/me").then(function (me) {
      if (!me.response.ok || !me.data || !me.data.menu || !me.data.menu.chats) {
        accessEl.hidden = false;
        accessEl.textContent = "Раздел недоступен.";
        rootEl.classList.add("clients-hidden");
        return;
      }
      rootEl.classList.remove("clients-hidden");
      var fromUrl = parseUrl();
      if (fromUrl.claim) {
        st.claimId = fromUrl.claim;
        st.threadId = fromUrl.thread || 0;
        return loadScreen().then(loadFeed).then(paint);
      }
      return api.apiRequest("/api/ork/claim-chats/claims").then(function (p) {
        if (!p.response.ok) throw new Error("Ошибка списка");
        var first = (p.data.waiting_you && p.data.waiting_you[0]) || (p.data.other && p.data.other[0]);
        if (!first || !first.claim_id) {
          st.err = "Нет рекламаций с чатом.";
          paint();
          return;
        }
        st.claimId = String(first.claim_id || first.id);
        return loadScreen().then(function () {
          st.threadId = st.screen.common_thread_id || st.threadId;
          pushUrl();
          return loadFeed().then(paint);
        });
      });
    });
  }

  function sendMessage() {
    var text = (document.getElementById("oc-draft") && document.getElementById("oc-draft").value) || st.draft;
    text = String(text).trim();
    if (!text) return;
    var key = "oc-send-" + Date.now();
    api
      .apiRequest(
        "/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/threads/" + st.threadId + "/messages",
        { method: "POST", body: { text: text }, headers: { "Idempotency-Key": key } },
      )
      .then(function (r) {
        if (!r.response.ok) throw new Error((r.data && r.data.message) || "Не отправлено");
        st.draft = "";
        return loadFeed().then(function () {
          loadScreen().then(paint);
        });
      })
      .catch(function (e) {
        st.err = e.message || "Ошибка";
        paint();
      });
  }

  function bind() {
    document.body.addEventListener("click", function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest("[data-oc-thread]") : null;
      if (t) {
        var key = t.getAttribute("data-oc-thread") || "";
        if (key.indexOf("dm:") === 0) {
          var code = key.slice(3);
          var agent = (st.screen.agents || []).find(function (a) {
            return a.agent_code === code;
          });
          if (agent && agent.thread_id) st.threadId = Number(agent.thread_id);
        } else {
          st.threadId = Number(key);
        }
        st.pane = "chat";
        pushUrl();
        loadFeed().then(paint);
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-back]")) {
        st.pane = "list";
        syncLayout();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-send]")) {
        sendMessage();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-open-claim]")) {
        window.location.href = "/ork/claims/" + encodeURIComponent(st.claimId);
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-view]")) {
        st.feedView = ev.target.closest("[data-oc-view]").getAttribute("data-oc-view") || "important";
        loadFeed().then(paint);
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-copy]")) {
        var id = ev.target.closest("[data-oc-copy]").getAttribute("data-oc-copy");
        var node = rootEl.querySelector('.oc-msg [data-oc-copy="' + id + '"]');
        var textEl = node && node.closest(".oc-msg") && node.closest(".oc-msg").querySelector(".oc-msg__text");
        var txt = textEl ? textEl.textContent : "";
        if (acLogic && acLogic.copyFeedbackAfterClick) {
          acLogic.copyFeedbackAfterClick(txt, function () {
            st.copyFeedback = "m" + id;
            paint();
          });
        } else if (navigator.clipboard) {
          navigator.clipboard.writeText(txt);
        }
      }
    });
    window.addEventListener("resize", syncLayout);
    window.addEventListener("popstate", function () {
      var u = parseUrl();
      st.claimId = u.claim;
      st.threadId = u.thread;
      loadScreen().then(loadFeed).then(paint);
    });
    pollTimer = window.setInterval(function () {
      if (document.visibilityState !== "visible" || !st.claimId || !st.threadId) return;
      var draft = document.getElementById("oc-draft");
      if (draft) st.draft = draft.value;
      loadFeed().then(function () {
        if (!st.feed || !st.feed.items || !st.feed.items.length) return;
        paint();
        var th = document.getElementById("oc-draft");
        if (th) th.value = st.draft;
      });
    }, 12000);
  }

  bootstrap().finally(function () {
    st.loading = false;
    bind();
    var tan = document.getElementById("tan-fab");
    if (tan) tan.hidden = true;
  });
})();