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
    participants: null,
    pane: "list",
    pickerOpen: false,
    pickerQ: "",
    waitingYouCount: 0,
    draft: "",
    feedView: "important",
    menu: false,
    modal: null,
    modalPickA: [],
    modalPickU: [],
    modalTitle: "",
    modalErr: "",
    loading: false,
    err: "",
    copyFeedback: null,
    focusBack: null,
    pollBusy: false,
    threadScroll: 0,
    openThreadFromUrl: false,
    sendIdemKey: null,
    lockDraft: false,
    feedLoading: false,
    sending: false,
    scrollToQuestion: false,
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

  function pushUrl(replace) {
    var u = new URL(window.location.href);
    if (st.claimId) u.searchParams.set("claim", st.claimId);
    else u.searchParams.delete("claim");
    if (st.threadId > 0) u.searchParams.set("thread", String(st.threadId));
    else u.searchParams.delete("thread");
    var path = u.pathname + (u.searchParams.toString() ? "?" + u.searchParams.toString() : "");
    if (replace) window.history.replaceState({}, "", path);
    else window.history.pushState({}, "", path);
  }

  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function captureScroll() {
    var el = document.getElementById("oc-thread");
    if (el) st.threadScroll = el.scrollTop;
  }

  function restoreScroll() {
    var el = document.getElementById("oc-thread");
    if (!el) return;
    if (st.scrollToQuestion) {
      st.scrollToQuestion = false;
      scrollThreadToFocus();
      return;
    }
    if (st.threadScroll) el.scrollTop = st.threadScroll;
  }

  function scrollThreadToFocus() {
    var th = document.getElementById("oc-thread");
    if (!th) return;
    var aq = th.querySelector(".oc-aq:not(.oc-aq--done)");
    if (aq) {
      aq.scrollIntoView({ block: "nearest" });
      return;
    }
    th.scrollTop = th.scrollHeight;
  }

  function closeModal() {
    st.modal = null;
    st.modalErr = "";
    st.modalPickA = [];
    st.modalPickU = [];
    st.modalTitle = "";
    var back = st.focusBack;
    st.focusBack = null;
    paint();
    if (back && document.contains(back)) back.focus();
  }

  function loadParticipants() {
    if (!st.claimId) return Promise.resolve();
    return api
      .apiRequest("/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/participants")
      .then(function (r) {
        if (r.response.ok) st.participants = r.data;
      });
  }

  function claimPickLabel() {
    var sc = st.screen;
    if (!sc || !sc.claim) return "Рекламация";
    var stageLbl = sc.claim.stage_title || sc.claim.stage || "";
    var base = "Рекламация · №" + sc.claim.claim_no + " · " + (sc.claim.client_name || "клиент");
    if (stageLbl) base += " · " + stageLbl;
    if (st.waitingYouCount > 0) base += " · ждут вас: " + st.waitingYouCount;
    return base;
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
    var tag =
      row && row.needs_reply
        ? '<span class="oc-tag">нужен ответ</span>'
        : "";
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
      '<span class="oc-rb">' +
      tag +
      '<span class="oc-prev">' +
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
      esc(claimPickLabel()) +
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

  function agentQuestionHtml(q) {
    if (!q) return "";
    if (q.status === "answered") {
      var ans =
        q.answer_text ||
        (q.options || []).find(function (o) {
          return o.key === q.answer_option_key;
        })?.label ||
        q.answer_option_key ||
        "";
      return (
        '<div class="oc-aq oc-aq--done"><p class="oc-aq__q">' +
        esc(q.question) +
        '</p><p class="ork-muted">' +
        esc(q.answered_actor_label || "Ответ") +
        ": " +
        esc(String(ans)) +
        "</p></div>"
      );
    }
    var mine = q.can_answer && !(st.screen && st.screen.manual_mode);
    var opts = (q.options || [])
      .map(function (o) {
        if (q.kind === "client_text" && (o.key === "own_text" || o.key === "o1" || o.key === "o2")) return "";
        if (!mine) return "";
        return (
          '<button type="button" class="clients-btn clients-btn--secondary oc-aq-opt" data-oc-aq-opt="1" data-oc-aq-key="' +
          esc(o.key) +
          '">' +
          esc(o.label || o.key) +
          "</button>"
        );
      })
      .join("");
    var wait =
      !mine && q.status === "open"
        ? '<p class="ork-muted">Ждём ответ: ' + esc(q.addressee && q.addressee.name ? q.addressee.name : "адресат") + "</p>"
        : "";
    var clientPick =
      mine && q.kind === "client_text"
        ? '<button type="button" class="clients-btn clients-btn--primary oc-aq-opt" data-oc-aq-opt="1" data-oc-aq-client="1">Выбрать текст</button>'
        : "";
    return (
      '<div class="oc-aq" data-oc-aq="' +
      esc(String(q.id)) +
      '"><p class="oc-aq__q">' +
      esc(q.question) +
      '</p><p class="ork-muted oc-aq__to">Кому: ' +
      esc(q.addressee && q.addressee.name ? q.addressee.name : "") +
      "</p>" +
      wait +
      clientPick +
      opts +
      "</div>"
    );
  }

  function feedItemHtml(it) {
    if (it.kind === "agent_question" && it.agent_question) {
      return agentQuestionHtml(it.agent_question);
    }
    if (it.kind === "journal" && it.journal) {
      return (
        '<div class="oc-journal"><strong>' +
        esc(it.journal.title) +
        "</strong><span>" +
        esc(it.journal.text) +
        "</span></div>"
      );
    }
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
    var icon = logic.authorIcon(m.author_kind, m.author_role_label);
    var role =
      m.author_kind === "human" && m.author_role_label
        ? '<span class="oc-msg__role">' + esc(m.author_role_label) + "</span>"
        : m.author_kind === "agent"
          ? '<span class="oc-msg__role">агент</span>'
          : "";
    var b24 =
      m.b24_link
        ? '<p><a class="oc-link" href="' +
          esc(m.b24_link) +
          '" target="_blank" rel="noopener">Файлы в задаче Битрикс24</a></p>'
        : "";
    var stLbl = logic.humanStatusLabel(m.status);
    var copyKey = "m" + m.id;
    var copied =
      st.copyFeedback &&
      acLogic &&
      acLogic.messageCopyShowsCopied
        ? acLogic.messageCopyShowsCopied(m.id, st.copyFeedback, Date.now())
        : false;
    return (
      '<div class="oc-msg ' +
      side +
      '"><div class="oc-msg__meta">' +
      (side === "oc-msg--other" ? '<span class="oc-msg__ico">' + ico(icon) + "</span>" : "") +
      "<strong>" +
      esc(m.author_name) +
      "</strong>" +
      role +
      '<span class="oc-msg__time">' +
      esc(formatTime(m.created_at)) +
      '</span></div><div class="oc-msg__text">' +
      esc(m.text) +
      "</div>" +
      b24 +
      '<div class="oc-msg__foot">' +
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
    var kind = logic.threadKind(st.screen, st.threadId);
    var title = row && row.kind === "common" ? "Общая группа" : row && row.title ? row.title : "Переписка";
    var feed = st.feed || { items: [], can_write: false };
    var items = (feed.items || []).map(feedItemHtml).join("");
    var cnt = feed.counts || { all: 0, important: 0 };
    var toggle =
      kind === "common"
        ? '<div class="oc-feed-toggle"><button type="button" class="oc-pill' +
          (st.feedView === "important" ? " on" : "") +
          '" data-oc-view="important">Важное ' +
          esc(String(cnt.important || 0)) +
          '</button><button type="button" class="oc-pill' +
          (st.feedView === "all" ? " on" : "") +
          '" data-oc-view="all">Всё ' +
          esc(String(cnt.all || 0)) +
          "</button></div>"
        : "";
    var waiting =
      kind === "common" && feed.waiting_on && feed.waiting_on.label
        ? '<p class="oc-waiting oc-waiting-slot">Ход: ' + esc(feed.waiting_on.label) + "</p>"
        : "";
    var partN = feed.participants_count;
    var partLine =
      kind === "common" || kind === "group"
        ? '<button type="button" class="oc-link" data-oc-members="1">Участники ' + esc(String(partN || "")) + "</button>"
        : '<button type="button" class="oc-link" data-oc-dm-add="1">Добавить</button>';
    var menu =
      '<div class="oc-menu-wrap">' +
      '<button type="button" class="oc-menu-btn" data-oc-menu="1" aria-expanded="' +
      (st.menu ? "true" : "false") +
      '">' +
      ico("ellipsis") +
      "</button>" +
      (st.menu ? menuDropHtml(kind, feed) : "") +
      "</div>";
    var hint = logic.composeHint(kind, feed.can_write);
    return (
      '<div class="oc-chat"><header class="oc-chat-h">' +
      (wide() ? "" : '<button type="button" class="oc-back" data-oc-back="1">' + ico("arrow-left") + "</button>") +
      '<div class="oc-chat-titles"><h2>' +
      esc(title) +
      "</h2>" +
      partLine +
      "</div>" +
      menu +
      "</header>" +
      waiting +
      toggle +
      '<div class="oc-thread" id="oc-thread">' +
      items +
      "</div>" +
      (feed.can_write
        ? '<div class="oc-compose"><textarea id="oc-draft" rows="3" placeholder="Сообщение…">' +
          esc(st.draft) +
          '</textarea><button type="button" class="clients-btn clients-btn--primary oc-send" data-oc-send="1">Отправить</button><p class="oc-hint">' +
          esc(hint) +
          "</p></div>"
        : '<p class="ork-muted oc-readonly">Только чтение</p>') +
      "</div>"
    );
  }

  function menuDropHtml(kind, feed) {
    var b24 =
      feed.b24_task_id && st.screen && st.screen.b24_task_url
        ? '<button type="button" data-oc-b24="1">Файлы в задаче Битрикс24</button>'
        : "";
    var del = kind === "group" ? '<button type="button" data-oc-del-group="1">Удалить группу</button>' : "";
    return (
      '<div class="oc-menu" role="menu">' +
      (kind === "common" || kind === "group"
        ? '<button type="button" data-oc-members="1">Изменить состав</button><button type="button" data-oc-add-participant="1">Добавить участника</button>'
        : "") +
      '<button type="button" data-oc-open-claim="1">Открыть рекламацию</button>' +
      b24 +
      del +
      "</div>"
    );
  }

  function pickerHtml() {
    if (!st.pickerOpen) return "";
    var p = st.picker || { waiting_you: [], other: [] };
    var q = st.pickerQ;
    function rows(list, title) {
      if (!list.length) return "";
      return (
        '<div class="oc-pick-sec"><h3>' +
        esc(title) +
        "</h3>" +
        list
          .map(function (c) {
            var id = c.claim_id || c.id;
            return (
              '<button type="button" class="oc-pick-row" data-oc-pick-claim="' +
              esc(String(id)) +
              '"><strong>№' +
              esc(String(c.num || c.claim_no || "")) +
              "</strong><span>" +
              esc(String(c.client || c.client_name || "")) +
              "</span></button>"
            );
          })
          .join("") +
        "</div>"
      );
    }
    var body = rows(p.waiting_you || [], "Ждут вас") + rows(p.other || [], "Остальные");
    if (!body) body = '<p class="ork-muted">Ничего не найдено</p>';
    return (
      '<div class="oc-overlay" data-oc-overlay="1"><div class="oc-picker">' +
      '<header class="oc-picker-h"><button type="button" data-oc-picker-back="1">' +
      ico("arrow-left") +
      '</button><input type="search" id="oc-picker-q" placeholder="Номер или клиент" value="' +
      esc(q) +
      '"></header>' +
      body +
      "</div></div>"
    );
  }

  function modalHtml() {
    if (!st.modal) return "";
    var err = st.modalErr ? '<p class="ork-muted oc-err">' + esc(st.modalErr) + "</p>" : "";
    var title = "";
    var body = "";
    var m = st.modal;
    var p = st.participants;
    if (m.t === "common-add" || m.t === "group" || m.t === "create-group") {
      title = m.t === "create-group" ? "Новая группа" : m.t === "group" ? "Состав группы" : "Добавить участников";
      var agents = (p && p.agents) || [];
      var staff = (p && p.staff) || [];
      body =
        (m.t !== "common-add"
          ? '<label class="oc-fg"><span>Название</span><input id="oc-modal-title" type="text" maxlength="40" value="' +
            esc(st.modalTitle) +
            '"></label>'
          : "") +
        "<h4>Агенты</h4>" +
        agents
          .map(function (a) {
            var on = st.modalPickA.indexOf(a.code) >= 0;
            var lock = m.t === "dm-add" && a.code === m.lockAgent;
            return (
              '<label class="oc-ck"><input type="checkbox" data-oc-pick-a="' +
              esc(a.code) +
              '"' +
              (on || lock ? " checked" : "") +
              (lock ? " disabled" : "") +
              "> " +
              esc(a.name) +
              (a.leads_stage ? " · ведёт этап" : a.in_claim ? " · в рекламации" : "") +
              "</label>"
            );
          })
          .join("") +
        "<h4>Сотрудники</h4>" +
        staff
          .map(function (u) {
            var on = st.modalPickU.indexOf(u.user_id) >= 0;
            return (
              '<label class="oc-ck"><input type="checkbox" data-oc-pick-u="' +
              esc(u.user_id) +
              '"' +
              (on ? " checked" : "") +
              "> " +
              esc(u.full_name) +
              " · " +
              esc(u.role_hint || u.ork_role || "") +
              "</label>"
            );
          })
          .join("") +
        err +
        '<div class="oc-modal-acts"><button type="button" data-oc-close="1">Отмена</button><button type="button" class="clients-btn clients-btn--primary" data-oc-modal-save="1">Сохранить</button></div>';
    }
    if (m.t === "dm-add") {
      title = "Добавить в переписку";
      var agents2 = (p && p.agents) || [];
      var staff2 = (p && p.staff) || [];
      body =
        "<h4>Агенты</h4>" +
        agents2
          .map(function (a) {
            var on = a.code === m.lockAgent || st.modalPickA.indexOf(a.code) >= 0;
            return (
              '<label class="oc-ck"><input type="checkbox" data-oc-pick-a="' +
              esc(a.code) +
              '"' +
              (on ? " checked" : "") +
              (a.code === m.lockAgent ? " disabled" : "") +
              "> " +
              esc(a.name) +
              "</label>"
            );
          })
          .join("") +
        "<h4>Сотрудники</h4>" +
        staff2
          .map(function (u) {
            var on = st.modalPickU.indexOf(u.user_id) >= 0;
            return (
              '<label class="oc-ck"><input type="checkbox" data-oc-pick-u="' +
              esc(u.user_id) +
              '"' +
              (on ? " checked" : "") +
              "> " +
              esc(u.full_name) +
              "</label>"
            );
          })
          .join("") +
        err +
        '<div class="oc-modal-acts"><button type="button" data-oc-close="1">Отмена</button><button type="button" class="clients-btn clients-btn--primary" data-oc-modal-save="1">Добавить</button></div>';
    }
    if (m.t === "aq-own-text") {
      title = "Текст для клиента";
      body =
        '<label class="oc-fg"><span>Ответ</span><textarea id="oc-aq-own" rows="5" maxlength="8000">' +
        esc(m.ownText || "") +
        '</textarea></label>' +
        err +
        '<div class="oc-modal-acts"><button type="button" data-oc-close="1">Отмена</button><button type="button" class="clients-btn clients-btn--primary" data-oc-modal-save="1">Отправить</button></div>';
    }
    if (m.t === "confirm-del") {
      title = "Удалить группу?";
      body =
        "<p>Группу нельзя восстановить. История останется в архиве рекламации.</p>" +
        err +
        '<div class="oc-modal-acts"><button type="button" data-oc-close="1">Отмена</button><button type="button" class="clients-btn clients-btn--danger" data-oc-del-ok="1">Удалить</button></div>';
    }
    return (
      '<div class="oc-overlay" data-oc-overlay="1"><dialog open class="oc-modal"><h3>' +
      esc(title) +
      '</h3><button type="button" class="oc-x" data-oc-close="1">' +
      ico("x") +
      "</button>" +
      body +
      "</dialog></div>"
    );
  }

  function errBannerHtml() {
    if (!st.err) return "";
    return (
      '<div class="oc-err" role="alert">' +
      esc(st.err) +
      ' <button type="button" class="clients-btn clients-btn--secondary" data-oc-retry="1">Повторить</button></div>'
    );
  }

  function shellHtml() {
    return (
      errBannerHtml() +
      '<div id="oc-shell" class="oc-shell"><aside class="oc-list">' +
      listHtml() +
      '</aside><section class="oc-main">' +
      (st.feedLoading
        ? '<p class="ork-muted oc-empty">Загрузка…</p>'
        : st.threadId
          ? chatHtml()
          : '<p class="ork-muted oc-empty">Выберите переписку</p>') +
      "</section></div>" +
      pickerHtml() +
      modalHtml()
    );
  }

  function paint() {
    logic.preserveDraftBeforePaint(st);
    captureScroll();
    rootEl.innerHTML = shellHtml();
    syncLayout();
    restoreScroll();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: rootEl });
  }

  function loadScreen() {
    if (!st.claimId) return Promise.resolve();
    return api
      .apiRequest("/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId))
      .then(function (r) {
        if (r.response.status === 503) {
          st.err = (r.data && r.data.message) || UPGRADE_MSG;
          st.feedLoading = false;
          paint();
          return;
        }
        if (r.response.status === 404) {
          st.err = (r.data && r.data.message) || "Рекламация не найдена или недоступна.";
          st.screen = null;
          st.feed = null;
          st.feedLoading = false;
          paint();
          return;
        }
        if (!r.response.ok) {
          st.screen = null;
          throw new Error((r.data && r.data.message) || "Ошибка загрузки рекламации");
        }
        st.screen = r.data;
        if (!st.openThreadFromUrl && !st.threadId) {
          st.threadId = logic.defaultThreadId(st.screen);
        }
        if (st.screen.waiting_you_count !== undefined) st.waitingYouCount = st.screen.waiting_you_count;
      });
  }

  function loadPicker() {
    var q = st.pickerQ;
    return api.apiRequest("/api/ork/claim-chats/claims?q=" + encodeURIComponent(q)).then(function (r) {
      if (r.response.ok) {
        st.picker = r.data;
        st.waitingYouCount = (r.data && r.data.waiting_you_count) || 0;
      }
    });
  }

  function feedItemKey(it) {
    if (it.kind === "message" && it.message) return "m:" + it.message.id;
    if (it.kind === "journal" && it.journal) return "j:" + it.journal.event_id;
    if (it.kind === "agent_question" && it.agent_question) return "q:" + it.agent_question.id;
    if (it.kind === "stage_divider" && it.divider) return "d:" + it.divider.stage + ":" + it.at;
    return "x:" + it.at;
  }

  function mergeFeedItems(prev, next) {
    var map = new Map();
    (prev || []).forEach(function (it) {
      map.set(feedItemKey(it), it);
    });
    (next || []).forEach(function (it) {
      map.set(feedItemKey(it), it);
    });
    return Array.from(map.values()).sort(function (a, b) {
      var ta = Date.parse(a.at || "") || 0;
      var tb = Date.parse(b.at || "") || 0;
      if (ta !== tb) return ta - tb;
      return (a.sort_id || 0) - (b.sort_id || 0);
    });
  }

  function lastFeedMessageId() {
    var items = (st.feed && st.feed.items) || [];
    var max = 0;
    items.forEach(function (it) {
      if (it.kind === "message" && it.message && Number(it.message.id) > max) max = Number(it.message.id);
    });
    return max;
  }

  function refreshFeedDom() {
    var th = document.getElementById("oc-thread");
    if (!th) return paint();
    var atBottom = th.scrollHeight - th.scrollTop - th.clientHeight < 48;
    th.innerHTML = ((st.feed && st.feed.items) || []).map(feedItemHtml).join("");
    var w = document.querySelector(".oc-waiting");
    if (w && st.feed && st.feed.waiting_on && st.feed.waiting_on.label) {
      w.textContent = "Ход: " + st.feed.waiting_on.label;
    }
    if (atBottom) th.scrollTop = th.scrollHeight;
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: th });
  }

  function loadFeed(opts) {
    opts = opts || {};
    if (!st.claimId || !st.threadId) return Promise.resolve();
    var tid = st.threadId;
    var after = opts.incremental ? lastFeedMessageId() : 0;
    var q = "?view=" + encodeURIComponent(st.feedView);
    if (after > 0) q += "&after_id=" + encodeURIComponent(String(after));
    return api
      .apiRequest(
        "/api/ork/claim-chats/claims/" +
          encodeURIComponent(st.claimId) +
          "/threads/" +
          tid +
          "/messages" +
          q,
      )
      .then(function (r) {
        if (r.response.status === 503) {
          throw new Error((r.data && r.data.message) || UPGRADE_MSG);
        }
        if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
        if (tid !== st.threadId) return;
        st.err = "";
        if (after > 0 && st.feed && st.feed.items) {
          st.feed = Object.assign({}, r.data, {
            items: mergeFeedItems(st.feed.items, r.data.items || []),
            counts: r.data.counts || st.feed.counts,
          });
        } else {
          st.feed = r.data;
        }
      });
  }

  var UPGRADE_MSG = "Чат обновляется, попробуйте через несколько минут.";

  function bootstrap() {
    st.loading = true;
    paint();
    return new Promise(function (resolve, reject) {
      shell.ensureAuthenticated(function (user, reason) {
        if (reason === "forbidden" || !user) {
          accessEl.hidden = false;
          accessEl.classList.remove("clients-hidden");
          accessEl.textContent = "Раздел недоступен.";
          rootEl.classList.add("clients-hidden");
          resolve();
          return;
        }
        shell.mountAuthenticatedChrome("ork-chats", {
          showClients: Boolean(shell.canReadClients && shell.canReadClients(user)),
          skipAnalystChat: true,
        });
        api
          .apiRequest("/api/ork/me")
          .then(function (me) {
            return loadPicker().then(function () {
              return me;
            });
          })
          .then(function (me) {
            if (!me.response.ok || !me.data || !me.data.menu || !me.data.menu.chats) {
              accessEl.hidden = false;
              accessEl.classList.remove("clients-hidden");
              accessEl.textContent = "Раздел недоступен.";
              rootEl.classList.add("clients-hidden");
              return;
            }
            rootEl.classList.remove("clients-hidden");
            return runBootstrapAfterAuth();
          })
          .then(resolve, reject);
      });
    });
  }

  function runBootstrapAfterAuth() {
      var fromUrl = parseUrl();
      if (fromUrl.claim) {
        st.claimId = fromUrl.claim;
        st.threadId = fromUrl.thread || 0;
        st.openThreadFromUrl = Boolean(fromUrl.thread);
        if (fromUrl.thread) st.pane = "chat";
        return loadPicker().then(function () {
          return loadScreen().then(function () {
            if (!st.threadId) st.threadId = logic.defaultThreadId(st.screen);
            if (st.threadId) {
              st.pane = "chat";
              st.scrollToQuestion = true;
            }
            return loadFeed().then(function () {
              pushUrl(true);
            });
          }).then(paint);
        });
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
        st.openThreadFromUrl = false;
        return loadScreen().then(function () {
          st.threadId = logic.defaultThreadId(st.screen);
          pushUrl(true);
          return loadFeed().then(paint);
        });
      });
  }

  function openAgentQuestion() {
    var items = (st.feed && st.feed.items) || [];
    for (var i = 0; i < items.length; i++) {
      var aq = items[i].agent_question;
      if (items[i].kind === "agent_question" && aq && aq.status === "open" && aq.can_answer) return aq;
    }
    return null;
  }

  function sendMessage() {
    if (st.sending) return;
    var text = (document.getElementById("oc-draft") && document.getElementById("oc-draft").value) || st.draft;
    text = String(text).trim();
    if (!text || !st.threadId) return;
    var tid = st.threadId;
    st.sending = true;
  if (!st.sendIdemKey) {
      st.sendIdemKey =
        "oc-" +
        st.claimId +
        "-" +
        tid +
        "-" +
        (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
    }
    var key = st.sendIdemKey;
    api
      .apiRequest(
        "/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/threads/" + tid + "/messages",
        { method: "POST", body: { text: text }, headers: { "Idempotency-Key": key } },
      )
      .then(function (r) {
        if (!r.response.ok) throw new Error((r.data && r.data.message) || "Не отправлено");
        st.sendIdemKey = null;
        st.draft = "";
        st.lockDraft = true;
        return loadFeed().then(function () {
          return loadScreen().then(function () {
            paint();
            st.lockDraft = false;
            var inp = document.getElementById("oc-draft");
            if (inp) inp.focus();
            var th = document.getElementById("oc-thread");
            if (th) th.scrollTop = th.scrollHeight;
          });
        });
      })
      .catch(function (e) {
        st.err = e.message || "Ошибка";
        st.sending = false;
        paint();
      })
      .then(function () {
        st.sending = false;
      });
  }

  function openModal(kind, extra) {
    extra = extra || {};
    st.focusBack = document.activeElement;
    st.modal = Object.assign({ t: kind }, extra);
    st.modalErr = "";
    if (!extra.keepTitle) st.modalTitle = extra.title || "";
    if (extra.modalPickA) st.modalPickA = extra.modalPickA.slice();
    else if (!extra.keepPicks) st.modalPickA = [];
    if (extra.modalPickU) st.modalPickU = extra.modalPickU.slice();
    else if (!extra.keepPicks) st.modalPickU = [];
    if (kind === "dm-add" && extra.lockAgent) st.modalPickA = [extra.lockAgent];
    loadParticipants().then(paint);
  }

  function saveModal() {
    var m = st.modal;
    if (!m) return;
    if (m.t === "aq-own-text") {
      var ownEl = document.getElementById("oc-aq-own");
      var own = ownEl ? String(ownEl.value).trim() : "";
      if (!own) {
        st.modalErr = "Напишите текст.";
        paint();
        return;
      }
      api
        .apiRequest("/api/ork/agent-questions/" + encodeURIComponent(String(m.qid)) + "/answer", {
          method: "POST",
          body: { own_text: own },
        })
        .then(function (r) {
          if (!r.response.ok) throw new Error((r.data && r.data.message) || "Не удалось ответить");
          closeModal();
          st.scrollToQuestion = true;
          return loadFeed().then(loadScreen).then(paint);
        })
        .catch(function (e) {
          st.modalErr = e.message || "Ошибка";
          paint();
        });
      return;
    }
    var agents = st.modalPickA.slice();
    var users = st.modalPickU.slice();
    if (m.t === "common-add") {
      api
        .apiRequest("/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/common-members", {
          method: "POST",
          body: { agent_codes: agents, user_ids: users },
        })
        .then(function (r) {
          if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
          closeModal();
          return loadScreen().then(loadFeed).then(paint);
        })
        .catch(function (e) {
          st.modalErr = e.message || "Ошибка";
          paint();
        });
      return;
    }
    if (m.t === "create-group") {
      var titleEl = document.getElementById("oc-modal-title");
      if (!agents.length && !users.length) {
        st.modalErr = "Отметьте хотя бы одного агента или сотрудника.";
        paint();
        return;
      }
      api
        .apiRequest("/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/groups", {
          method: "POST",
          body: { title: titleEl ? titleEl.value : "", agent_codes: agents, user_ids: users },
        })
        .then(function (r) {
          if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
          st.threadId = r.data && r.data.thread_id ? Number(r.data.thread_id) : st.threadId;
          closeModal();
          pushUrl();
          return loadScreen().then(loadFeed).then(paint);
        })
        .catch(function (e) {
          st.modalErr = e.message || "Ошибка";
          paint();
        });
      return;
    }
    if (m.t === "group") {
      if (!agents.length && !users.length) {
        st.modalErr = "Отметьте хотя бы одного агента или сотрудника.";
        paint();
        return;
      }
      api
        .apiRequest(
          "/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/threads/" + st.threadId,
          { method: "PATCH", body: { title: document.getElementById("oc-modal-title")?.value, agent_codes: agents, user_ids: users } },
        )
        .then(function (r) {
          if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
          closeModal();
          return loadScreen().then(loadFeed).then(paint);
        })
        .catch(function (e) {
          st.modalErr = e.message || "Ошибка";
          paint();
        });
      return;
    }
    if (m.t === "dm-add") {
      if (!users.length && agents.filter(function (c) {
        return c !== m.lockAgent;
      }).length === 0) {
        st.modalErr = "Отметьте, кого добавить.";
        paint();
        return;
      }
      api
        .apiRequest(
          "/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/threads/" + st.threadId + "/promote",
          { method: "POST", body: { agent_codes: agents, user_ids: users } },
        )
        .then(function (r) {
          if (!r.response.ok) throw new Error((r.data && r.data.message) || "Ошибка");
          st.threadId = r.data && r.data.thread_id ? Number(r.data.thread_id) : st.threadId;
          closeModal();
          pushUrl();
          return loadScreen().then(loadFeed).then(paint);
        })
        .catch(function (e) {
          st.modalErr = e.message || "Ошибка";
          paint();
        });
    }
  }

  function bind() {
    document.body.addEventListener("click", function (ev) {
      if (ev.target.closest && ev.target.closest("[data-oc-picker]")) {
        st.pickerOpen = true;
        st.focusBack = document.activeElement;
        return loadPicker().then(paint);
      }
      if (ev.target.closest && ev.target.closest("[data-oc-picker-back]")) {
        st.pickerOpen = false;
        paint();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-pick-claim]")) {
        var id = ev.target.closest("[data-oc-pick-claim]").getAttribute("data-oc-pick-claim");
        st.claimId = id;
        st.threadId = 0;
        st.openThreadFromUrl = false;
        st.pickerOpen = false;
        return loadScreen()
          .then(function () {
            st.threadId = logic.defaultThreadId(st.screen);
            pushUrl();
            return loadFeed();
          })
          .then(paint);
      }
      if (ev.target.closest && ev.target.closest("[data-oc-add-common]")) {
        openModal("common-add");
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-create-group]")) {
        openModal("create-group");
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-members]")) {
        st.menu = false;
        var kindM = logic.threadKind(st.screen, st.threadId);
        var rowM = activeThreadRow();
        openModal(kindM === "common" ? "common-add" : "group", {
          id: st.threadId,
          keepPicks: kindM === "group",
          keepTitle: kindM === "group",
          title: rowM && rowM.title ? rowM.title : "",
          modalPickA: kindM === "group" && rowM ? rowM.member_agent_codes : undefined,
          modalPickU: kindM === "group" && rowM ? rowM.member_user_ids : undefined,
        });
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-dm-add]")) {
        var dmAgent = (st.screen.agents || []).find(function (a) {
          return Number(a.thread_id) === Number(st.threadId);
        });
        openModal("dm-add", { threadId: st.threadId, lockAgent: dmAgent && dmAgent.agent_code });
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-menu]")) {
        st.menu = !st.menu;
        paint();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-close]")) {
        closeModal();
        return;
      }
      if (ev.target === ev.target.closest && ev.target.matches && ev.target.matches("[data-oc-overlay]")) {
        if (st.modal) closeModal();
        else if (st.pickerOpen) {
          st.pickerOpen = false;
          paint();
        }
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-modal-save]")) {
        saveModal();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-add-participant]")) {
        st.menu = false;
        openModal("common-add");
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-del-group]")) {
        st.menu = false;
        st.modal = { t: "confirm-del" };
        paint();
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-del-ok]")) {
        api
          .apiRequest(
            "/api/ork/claim-chats/claims/" + encodeURIComponent(st.claimId) + "/threads/" + st.threadId,
            { method: "DELETE" },
          )
          .then(function (r) {
            if (!r.response.ok) throw new Error("Ошибка");
            st.threadId = st.screen.common_thread_id || 0;
            closeModal();
            return loadScreen().then(loadFeed).then(pushUrl).then(paint);
          })
          .catch(function (e) {
            st.modalErr = e.message || "Ошибка";
            paint();
          });
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-b24]")) {
        if (st.screen && st.screen.b24_task_url) window.open(st.screen.b24_task_url, "_blank", "noopener");
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-aq-opt]")) {
        var btn = ev.target.closest("[data-oc-aq-opt]");
        var qid = btn.closest("[data-oc-aq]") && btn.closest("[data-oc-aq]").getAttribute("data-oc-aq");
        var key = btn.getAttribute("data-oc-aq-key");
        if (btn.getAttribute("data-oc-aq-client")) {
          openModal("aq-own-text", { qid: qid, ownText: "" });
          return;
        }
        var body = key ? { option_key: key } : {};
        api
          .apiRequest("/api/ork/agent-questions/" + encodeURIComponent(qid) + "/answer", { method: "POST", body: body })
          .then(function (r) {
            if (!r.response.ok) throw new Error((r.data && r.data.message) || "Не удалось ответить");
            st.scrollToQuestion = true;
            return loadFeed().then(paint);
          })
          .catch(function (e) {
            st.err = e.message || "Ошибка";
            paint();
          });
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-pick-a]")) {
        var inp = ev.target.closest("[data-oc-pick-a]");
        var code = inp.getAttribute("data-oc-pick-a");
        if (inp.checked) {
          if (st.modalPickA.indexOf(code) < 0) st.modalPickA.push(code);
        } else {
          st.modalPickA = st.modalPickA.filter(function (c) {
            return c !== code;
          });
        }
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-pick-u]")) {
        var inpU = ev.target.closest("[data-oc-pick-u]");
        var uid = inpU.getAttribute("data-oc-pick-u");
        if (inpU.checked) {
          if (st.modalPickU.indexOf(uid) < 0) st.modalPickU.push(uid);
        } else {
          st.modalPickU = st.modalPickU.filter(function (u) {
            return u !== uid;
          });
        }
        return;
      }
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
        st.feed = null;
        st.err = "";
        st.feedLoading = true;
        paint();
        pushUrl(false);
        loadFeed()
          .catch(function (e) {
            st.err = (e && e.message) || "Не удалось загрузить переписку";
          })
          .finally(function () {
            st.feedLoading = false;
            paint();
            var th = document.getElementById("oc-thread");
            if (th) th.scrollTop = th.scrollHeight;
          });
        return;
      }
      if (ev.target.closest && ev.target.closest("[data-oc-retry]")) {
        st.err = "";
        st.feedLoading = true;
        paint();
        loadScreen()
          .then(loadFeed)
          .catch(function (e) {
            st.err = (e && e.message) || "Ошибка";
          })
          .finally(function () {
            st.feedLoading = false;
            paint();
          });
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
        var mid = id && String(id).replace(/^m/, "");
        var txt = "";
        ((st.feed && st.feed.items) || []).forEach(function (it) {
          if (it.kind === "message" && it.message && String(it.message.id) === mid) txt = it.message.text || "";
        });
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(function () {
            if (acLogic && acLogic.copyFeedbackAfterClick) {
              st.copyFeedback = acLogic.copyFeedbackAfterClick(mid, Date.now());
              paint();
            }
          });
        }
      }
    });
    window.addEventListener("resize", syncLayout);
    window.addEventListener("popstate", function () {
      var u = parseUrl();
      st.claimId = u.claim;
      st.threadId = u.thread || 0;
      if (!u.thread) {
        st.pane = "list";
        syncLayout();
        paint();
        return;
      }
      st.pane = "chat";
      loadScreen().then(loadFeed).then(paint);
    });
    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") {
        if (st.modal) {
          closeModal();
          ev.preventDefault();
        } else if (st.pickerOpen) {
          st.pickerOpen = false;
          paint();
          ev.preventDefault();
        } else if (st.menu) {
          st.menu = false;
          paint();
        }
      }
    });
    document.body.addEventListener("input", function (ev) {
      if (ev.target && ev.target.id === "oc-picker-q") {
        st.pickerQ = ev.target.value;
        clearTimeout(window._ocPickT);
        window._ocPickT = setTimeout(function () {
          loadPicker().then(paint);
        }, 250);
      }
      if (ev.target && ev.target.id === "oc-draft") st.draft = ev.target.value;
    });
    document.body.addEventListener("keydown", function (ev) {
      if (ev.target && ev.target.id === "oc-draft" && ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        sendMessage();
      }
    });
    function startPoll() {
      if (pollTimer) return;
      pollTimer = window.setInterval(function () {
        if (document.visibilityState !== "visible" || !st.claimId || !st.threadId || st.pollBusy) return;
        if (st.feed) {
          st.pollBusy = true;
          loadFeed({ incremental: !st.feed.items || !st.feed.items.length ? false : true })
            .then(function () {
              refreshFeedDom();
            })
            .finally(function () {
              st.pollBusy = false;
            });
        }
      }, 12000);
    }
    startPoll();
  }

  bootstrap().finally(function () {
    st.loading = false;
    bind();
    var tan = document.getElementById("tan-fab");
    if (tan) tan.hidden = true;
  });
})();