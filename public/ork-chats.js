(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var logic = window.OrkChatsLogic;
  var rootEl = document.getElementById("oc-root");
  var accessEl = document.getElementById("oc-access");
  if (!api || !shell || !rootEl || !logic) return;

  var esc = shell.escapeHtml;
  var ORIGIN = window.location.origin;
  var pollTimer = null;
  var copyFeedbackClearTimer = null;

  var st = {
    claimId: "",
    claim: null,
    chat: null,
    threads: null,
    route: { kind: "common" },
    drafts: {},
    pickerItems: [],
    pane: "list",
    pickerOpen: false,
    pickerQ: "",
    draft: "",
    menu: false,
    sendErr: "",
    loadErr: "",
    loading: false,
    sending: false,
    qUi: {},
    renderedFeedFp: "",
    renderedQUiFp: "",
    renderedThreadsFp: "",
    copyFeedback: null,
    scrollPinned: true,
    logScrollTop: 0,
    chatLoadSeq: 0,
    threadsLoadSeq: 0,
    renderedMsgFp: "",
    footMode: "",
    renderedFootClaimId: "",
    renderedChatMetaFp: "",
    renderedSendErr: "",
    renderedLoadErr: "",
    feedMode: "important",
    threadNotFoundToast: false,
    renderedRouteKey: "",
    routeErr: "",
    renderedNavFp: "",
    renderedRouteErr: "",
    claimSwitching: false,
  };

  function navFingerprint() {
    return logic.threadsFingerprint(st.threads) + "|" + logic.chatRouteKey(st.route);
  }

  function clearRouteErr() {
    st.routeErr = "";
  }

  function isDmView() {
    return Boolean(st.route && st.route.kind !== "common");
  }

  function saveDraftFromUi() {
    if (!st.claimId) return;
    var ta = document.getElementById("oc-in");
    var val = ta instanceof HTMLTextAreaElement ? ta.value : st.draft;
    st.drafts[logic.draftStoreKey(st.claimId, st.route)] = val;
  }

  function restoreDraftForRoute() {
    if (!st.claimId) {
      st.draft = "";
      return;
    }
    var key = logic.draftStoreKey(st.claimId, st.route);
    st.draft = Object.prototype.hasOwnProperty.call(st.drafts, key) ? st.drafts[key] : "";
  }

  function chatMetaFp() {
    return isDmView() ? logic.dmChatMetaFingerprint(st.chat) : logic.chatMetaFingerprint(st.chat);
  }

  function chatWorkFeed() {
    return (st.chat && st.chat.feed) || [];
  }

  function chatWorkStages() {
    return (st.chat && st.chat.stages) || [];
  }

  function feedFpFromChat() {
    if (isDmView()) {
      return (
        "dm|" +
        logic.chatRouteKey(st.route) +
        "|" +
        logic.messagesFingerprint((st.chat && st.chat.messages) || [])
      );
    }
    return (
      String(st.feedMode) +
      "|" +
      logic.feedFingerprint(
        (st.chat && st.chat.messages) || [],
        chatQuestions(),
        chatWorkFeed(),
        chatWorkStages(),
      )
    );
  }

  function chatQuestions() {
    return (st.chat && st.chat.questions) || [];
  }

  function qUiFor(id) {
    if (!st.qUi[id]) {
      st.qUi[id] = { choice: "", ownText: "", remember: true, err: "", busy: false };
    }
    return st.qUi[id];
  }

  function questionSubtitle(q) {
    if (q.status === "answered") return "";
    if (q.can_answer) return "вопрос вам";
    return "вопрос";
  }

  function questionCardHtml(q) {
    var ui = qUiFor(q.id);
    var sub = questionSubtitle(q);
    var head =
      '<div class="oc-q-head"><span class="oc-ava oc-ava-s">' +
      ico("bot") +
      "</span><div class=\"oc-q-titles\"><strong>" +
      esc(q.agent_title || "Агент") +
      "</strong>" +
      (sub ? '<span class="oc-q-sub">' + esc(sub) + "</span>" : "") +
      "</div></div>";
    var body = '<p class="oc-q-text">' + esc(q.question) + "</p>";
    body += '<p class="oc-q-to">Кому: ' + esc(q.addressee_name || "—") + "</p>";
    if (q.status === "answered") {
      if (ui.err) {
        body += '<p class="ork-aq__error oc-q-err" role="alert">' + esc(ui.err) + "</p>";
      }
      body +=
        '<p class="oc-q-ans-label">Ответ: ' +
        esc(q.answer_text || "—") +
        "</p>" +
        (q.answered_by
          ? '<p class="oc-q-ans-meta">' +
            esc(q.answered_by) +
            (q.answered_at ? " · " + esc(formatTime(q.answered_at)) : "") +
            "</p>"
          : q.answered_at
            ? '<p class="oc-q-ans-meta">' + esc(formatTime(q.answered_at)) + "</p>"
            : "");
    } else if (q.kind === "client_text") {
      if (q.can_answer && st.claim) {
        body +=
          '<div class="oc-q-actions"><a class="workspace-button workspace-button--primary oc-q-pick" href="/ork/claims/' +
          esc(st.claim.id) +
          '" data-oc-q-pick="1">Выбрать текст</a></div>';
      } else {
        body += '<p class="oc-q-wait">Ждём ответ: ' + esc(q.addressee_name || "—") + "</p>";
      }
    } else if (q.can_answer) {
      var choice = ui.choice;
      var ownOpen = choice === "own";
      var opts = (q.options || [])
        .map(function (o) {
          var on = choice === o.key ? " ork-aq__opt--on" : "";
          return (
            '<label class="ork-aq__opt' +
            on +
            '"><input type="radio" name="oc-q-' +
            esc(q.id) +
            '" class="ork-aq__radio" data-oc-q-choice="' +
            esc(o.key) +
            '"' +
            (choice === o.key ? " checked" : "") +
            ' /><span class="ork-aq__opt-body"><span class="ork-aq__opt-label">' +
            esc(o.label || o.key) +
            "</span></span></label>"
          );
        })
        .join("");
      opts +=
        '<label class="ork-aq__opt' +
        (ownOpen ? " ork-aq__opt--on" : "") +
        '"><input type="radio" name="oc-q-' +
        esc(q.id) +
        '" class="ork-aq__radio" data-oc-q-choice="own"' +
        (ownOpen ? " checked" : "") +
        ' /><span class="ork-aq__opt-body">Свой ответ</span></label>';
      body +=
        '<div class="ork-aq oc-q-form" data-oc-q-id="' +
        esc(q.id) +
        '">' +
        opts +
        '<div class="ork-aq__own' +
        (ownOpen ? "" : " clients-hidden") +
        '"><textarea class="ork-textarea ork-aq__textarea" rows="3" data-oc-q-own="' +
        esc(q.id) +
        '" placeholder="Ваш ответ">' +
        esc(ui.ownText || "") +
        "</textarea></div>" +
        '<label class="ork-aq__remember"><input type="checkbox" data-oc-q-remember="' +
        esc(q.id) +
        '"' +
        (ui.remember ? " checked" : "") +
        ' /><span>Запомнить для похожих случаев</span></label>' +
        (ui.err ? '<p class="ork-aq__error oc-q-err" role="alert">' + esc(ui.err) + "</p>" : "") +
        '<button type="button" class="workspace-button workspace-button--primary oc-q-submit" data-oc-q-submit="' +
        esc(q.id) +
        '"' +
        (ui.busy ? " disabled" : "") +
        ">Ответить агенту</button></div>";
    } else {
      body += '<p class="oc-q-wait">Ждём ответ: ' + esc(q.addressee_name || "—") + "</p>";
    }
    return (
      '<article class="oc-qcard" data-testid="oc-question" data-oc-qcard="' +
      esc(q.id) +
      '">' +
      head +
      body +
      '<p class="oc-q-time">' +
      esc(formatTime(q.created_at)) +
      "</p></article>"
    );
  }

  function footErrHtml() {
    var err = st.sendErr || st.routeErr || st.loadErr;
    return err ? '<p class="oc-err" role="alert">' + esc(err) + "</p>" : "";
  }

  function jsonHeaders() {
    return { Origin: ORIGIN, "Content-Type": "application/json" };
  }

  function ico(n) {
    return '<i data-lucide="' + n + '" aria-hidden="true"></i>';
  }

  function wide() {
    return window.matchMedia && window.matchMedia("(min-width: 761px)").matches;
  }

  function formatTime(iso) {
    return logic.formatFeedTime(iso);
  }

  function parseUrlClaim() {
    return new URL(window.location.href).searchParams.get("claim") || "";
  }

  function parseUrlRoute() {
    return logic.parseUrlChatRoute(new URL(window.location.href).searchParams);
  }

  function pushUrl(replace) {
    var u = new URL(window.location.href);
    if (st.claimId) u.searchParams.set("claim", st.claimId);
    else u.searchParams.delete("claim");
    u.searchParams.delete("agent");
    u.searchParams.delete("thread");
    if (st.route.kind === "dm" && st.route.agent) u.searchParams.set("agent", String(st.route.agent));
    if (st.route.kind === "foreign" && st.route.thread_id != null) {
      u.searchParams.set("thread", String(st.route.thread_id));
    }
    var path = u.pathname + (u.search ? u.search : "");
    var state = { ocClaim: st.claimId, ocRoute: st.route };
    if (replace) window.history.replaceState(state, "", path);
    else window.history.pushState(state, "", path);
  }

  function syncLayout() {
    var layout = logic.mobileShellLayout(st.pane, wide());
    var el = document.getElementById("oc-shell");
    if (el) el.className = layout.shellClass;
    document.body.classList.toggle("oc-chat-mobile-full", layout.mobileFull);
    var hdr = document.querySelector(".ork-chats-page .clients-page-header");
    if (hdr) hdr.classList.toggle("clients-hidden", layout.mobileFull && st.pane === "chat");
  }

  function fit() {
    var sh = document.getElementById("oc-shell");
    if (!sh) return;
    var top = sh.getBoundingClientRect().top + window.scrollY;
    sh.style.setProperty("--oc-top", Math.round(top) + "px");
  }

  function claimPickLabel() {
    if (!st.claim) return "Рекламация";
    return "Рекламация · №" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент");
  }

  function lastPreviewFromChat() {
    if (!isDmView()) {
      var msgs = (st.chat && st.chat.messages) || [];
      for (var i = msgs.length - 1; i >= 0; i -= 1) {
        var m = msgs[i];
        return { text: logic.previewLine(m.author_name, m.text), at: m.created_at };
      }
    }
    if (st.claim && st.claim.last_message_text) {
      return {
        text: logic.previewLine(st.claim.last_message_author, st.claim.last_message_text),
        at: st.claim.last_message_at,
      };
    }
    return { text: "Сообщений пока нет", at: null };
  }

  function rowHtml(opts) {
    var active = Boolean(opts.active);
    var dot = opts.dotOn ? '<span class="oc-dot on" aria-hidden="true"></span>' : "";
    var attrs = opts.attrs || "";
    var titleCls = opts.titleClass ? " " + opts.titleClass : "";
    return (
      '<button type="button" class="oc-row' +
      (active ? " is-sel" : "") +
      '"' +
      attrs +
      ">" +
      '<span class="oc-ava">' +
      ico(opts.icon) +
      dot +
      "</span>" +
      '<span class="oc-rt"><strong class="oc-row-title' +
      titleCls +
      '">' +
      esc(opts.title) +
      '</strong><span class="oc-time">' +
      esc(formatTime(opts.at)) +
      "</span></span>" +
      '<span class="oc-rb"><span class="oc-prev">' +
      esc(opts.prev) +
      "</span></span></button>"
    );
  }

  function navHtml() {
    if (!st.claim && !st.loading) {
      return '<aside class="oc-nav"><div class="oc-scroll"><p class="oc-none">Рекламаций пока нет</p></div></aside>';
    }
    var prev = lastPreviewFromChat();
    var agents = (st.threads && st.threads.agents) || [];
    var foreign = (st.threads && st.threads.foreign_dms) || [];
    var agentRows = agents
      .map(function (a) {
        var p = logic.agentRowPreview(a);
        var at = (a.last_message && a.last_message.created_at) || null;
        return rowHtml({
          title: a.title || a.code,
          icon: "bot",
          prev: p,
          at: at,
          active: logic.routeMatchesSelection(st.route, "agent", a.code, null),
          dotOn: Boolean(a.leads_stage),
          attrs:
            ' data-oc-thread="agent" data-oc-agent="' +
            esc(a.code) +
            '" data-testid="oc-agent-row"',
        });
      })
      .join("");
    var foreignRows = foreign
      .map(function (f) {
        var title = (f.agent_title || f.agent_code) + " · " + (f.user_name || "Сотрудник");
        var at = (f.last_message && f.last_message.created_at) || null;
        return rowHtml({
          title: title,
          titleClass: " oc-row-title--pair",
          icon: "bot",
          prev: logic.foreignRowPreview(f),
          at: at,
          active: logic.routeMatchesSelection(st.route, "foreign", null, f.thread_id),
          dotOn: false,
          attrs:
            ' data-oc-thread="foreign" data-oc-foreign-thread="' +
            esc(String(f.thread_id)) +
            '"',
        });
      })
      .join("");
    var agentsBlock = agents.length
      ? '<div class="oc-sec" data-testid="oc-agents-section"><h3>Агенты</h3></div><div class="oc-rows">' +
        agentRows +
        "</div>"
      : "";
    var foreignBlock = foreign.length
      ? '<div class="oc-sec" data-testid="oc-foreign-dms"><h3>Переписки сотрудников</h3></div><div class="oc-rows">' +
        foreignRows +
        "</div>"
      : "";
    return (
      '<aside class="oc-nav"><div class="oc-scroll" id="oc-scroll">' +
      '<button type="button" class="oc-claim-pick" data-oc-open-picker="1">' +
      ico("chevron-down") +
      "<span>" +
      esc(claimPickLabel()) +
      "</span></button>" +
      agentsBlock +
      '<div class="oc-sec"><h3>Группы</h3></div><div class="oc-rows">' +
      rowHtml({
        title: "Общая группа",
        icon: "users",
        prev: prev.text,
        at: prev.at,
        active: logic.routeMatchesSelection(st.route, "common", null, null),
        dotOn: false,
        attrs: ' data-oc-thread="common"',
      }) +
      "</div>" +
      foreignBlock +
      "</div></aside>"
    );
  }

  function headerSub() {
    if (!st.claim) return "";
    var stage = st.claim.stage_title || st.claim.stage || "";
    return "№" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент") + (stage ? " · " + stage : "");
  }

  function menuHtml() {
    if (!st.menu || !st.claim) return "";
    var items =
      '<button type="button" role="menuitem" data-oc-open-claim="1">' +
      ico("external-link") +
      "Открыть рекламацию</button>";
    if (st.claim.b24_url) {
      items +=
        '<button type="button" role="menuitem" data-oc-b24="1">' +
        ico("paperclip") +
        "Файлы в задаче Битрикс24</button>";
    }
    return '<div class="oc-menu" role="menu">' + items + "</div>";
  }

  function feedFilterHtml() {
    if (isDmView()) return "";
    if (!st.chat || !st.chat.show_work_feed) return "";
    var counts = logic.feedModeCounts(
      (st.chat && st.chat.messages) || [],
      chatQuestions(),
      chatWorkFeed(),
    );
    var impOn = st.feedMode !== "all";
    return (
      '<div class="oc-feed-bar" data-testid="oc-feed-filter">' +
      '<button type="button" class="oc-feed-btn' +
      (impOn ? " is-on" : "") +
      '" data-oc-feed-mode="important" aria-pressed="' +
      (impOn ? "true" : "false") +
      '">Важное <span class="oc-feed-n">' +
      esc(String(counts.important)) +
      "</span></button>" +
      '<button type="button" class="oc-feed-btn' +
      (!impOn ? " is-on" : "") +
      '" data-oc-feed-mode="all" aria-pressed="' +
      (!impOn ? "true" : "false") +
      '">Всё <span class="oc-feed-n">' +
      esc(String(counts.all)) +
      "</span></button></div>"
    );
  }

  function chatHasFeedFilter() {
    if (isDmView()) return false;
    return Boolean(st.chat && st.chat.show_work_feed);
  }

  function dmHeaderSub() {
    if (!st.claim) return "";
    return "№" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент");
  }

  function chatHeaderTitle() {
    if (!isDmView()) return "Общая группа";
    var th = st.chat && st.chat.thread;
    if (st.route.kind === "foreign" && th) {
      return (th.agent_title || th.agent_code || "Агент");
    }
    return (th && th.agent_title) || "Агент";
  }

  function chatHeaderSubLine() {
    if (!st.claim) return "";
    if (st.route.kind === "foreign") {
      var th = st.chat && st.chat.thread;
      var who = (th && th.user_name) || "Сотрудник";
      return who + " · №" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент");
    }
    if (isDmView()) return dmHeaderSub();
    return headerSub();
  }

  function chatHeaderIcon() {
    return isDmView() ? "bot" : "users";
  }

  function chatHeaderHtml() {
    var dm = isDmView();
    return (
      '<header class="oc-top">' +
      '<button type="button" class="oc-ib oc-back" data-oc-back="1" aria-label="Назад">' +
      ico("arrow-left") +
      "</button>" +
      '<span class="oc-ava">' +
      ico(chatHeaderIcon()) +
      "</span>" +
      '<div class="oc-tt"><strong>' +
      esc(chatHeaderTitle()) +
      '</strong><span class="oc-sub">' +
      esc(dm || st.route.kind === "foreign" ? chatHeaderSubLine() : headerSub()) +
      "</span></div>" +
      '<div class="oc-mw"><button type="button" class="oc-ib" data-oc-menu="1" aria-label="Меню" aria-expanded="' +
      (st.menu ? "true" : "false") +
      '">' +
      ico("ellipsis") +
      "</button>" +
      menuHtml() +
      "</div></header>"
    );
  }

  function syncChatChrome(chat) {
    if (!chat) return;
    chat.classList.toggle("has-feed-filter", chatHasFeedFilter());
    var headWrap = document.createElement("div");
    headWrap.innerHTML = chatHeaderHtml();
    var nextHead = headWrap.firstElementChild;
    var curHead = chat.querySelector("header.oc-top");
    if (nextHead && curHead) curHead.replaceWith(nextHead);
    var barHtml = feedFilterHtml();
    var curBar = chat.querySelector(".oc-feed-bar");
    if (barHtml) {
      var barWrap = document.createElement("div");
      barWrap.innerHTML = barHtml;
      var nextBar = barWrap.firstElementChild;
      if (curBar && nextBar) curBar.replaceWith(nextBar);
      else if (!curBar && nextBar) {
        var logEl = chat.querySelector(".oc-log");
        if (logEl) chat.insertBefore(nextBar, logEl);
        else {
          var head = chat.querySelector("header.oc-top");
          if (head) head.insertAdjacentElement("afterend", nextBar);
        }
      }
    } else if (curBar) curBar.remove();
  }

  function stageDividerHtml(stageRow) {
    var agent =
      stageRow.agent_title && String(stageRow.agent_title).trim()
        ? " · ведёт " + stageRow.agent_title
        : "";
    return (
      '<div class="oc-stage-div" data-testid="oc-stage-divider"><span>' +
      esc(String(stageRow.title || "") + agent) +
      "</span></div>"
    );
  }

  function workRowHtml(row) {
    var title = row.agent_title || "Агент";
    return (
      '<div class="oc-msg oc-work" data-testid="oc-work-log" data-msg-id="' +
      esc(String(row.id)) +
      '"><span class="oc-ava oc-ava-s">' +
      ico("bot") +
      '</span><div class="oc-stack"><div class="oc-b"><span class="oc-from">' +
      esc(title) +
      '</span><span class="oc-work-tag">работа агента</span><div class="oc-text' +
      logic.chatBubbleWidthClass(row.text) +
      '">' +
      esc(row.text) +
      '</div></div><div class="oc-foot"><span class="oc-time">' +
      esc(formatTime(row.created_at)) +
      "</span>" +
      logic.messageCopyButtonHtml(logic.copyKeyForFeedWork(row.id), st.copyFeedback, Date.now(), ico) +
      "</div></div></div>"
    );
  }

  function systemRowHtml(row) {
    var head = row.actor
      ? '<span class="oc-sys-who">' + esc(row.actor) + "</span>"
      : "";
    return (
      '<div class="oc-sys" data-testid="oc-system-log" data-msg-id="' +
      esc(String(row.id)) +
      '">' +
      head +
      '<span class="oc-sys-text">' +
      esc(row.text) +
      '</span><span class="oc-sys-time">' +
      esc(formatTime(row.created_at)) +
      "</span></div>"
    );
  }

  function msgHtml(m) {
    var mine = Boolean(m.mine);
    var isAgent = m.author_kind === "agent";
    var icon = isAgent ? "bot" : "user";
    var who =
      !mine && !isAgent
        ? '<span class="oc-from">' +
          esc(m.author_name || "Сотрудник") +
          (m.author_role_label ? " · " + esc(m.author_role_label) : "") +
          "</span>"
        : !mine && isAgent
          ? '<span class="oc-from">' + esc(m.author_name || "Агент") + "</span>"
          : "";
    return (
      '<div class="oc-msg' +
      (mine ? " is-me" : "") +
      '" data-testid="oc-msg" data-msg-id="' +
      esc(String(m.id)) +
      '">' +
      (!mine ? '<span class="oc-ava oc-ava-s">' + ico(icon) + "</span>" : "") +
      '<div class="oc-stack"><div class="oc-b">' +
      who +
      '<div class="oc-text' +
      logic.chatBubbleWidthClass(m.text) +
      '">' +
      esc(m.text) +
      '</div></div><div class="oc-foot"><span class="oc-time">' +
      esc(formatTime(m.created_at)) +
      "</span>" +
      logic.messageCopyButtonHtml(logic.copyKeyForMessage(m.id), st.copyFeedback, Date.now(), ico) +
      "</div></div></div>"
    );
  }

  function chatLogHtml() {
    var msgs = (st.chat && st.chat.messages) || [];
    if (isDmView()) {
      if (!msgs.length) {
        var dmHint = logic.dmChatEmptyHint();
        return (
          '<div class="oc-blank" data-testid="oc-dm-empty">' +
          ico("bot") +
          "<strong>" +
          esc(dmHint.title) +
          "</strong><span>" +
          esc(dmHint.sub) +
          "</span></div>"
        );
      }
      return msgs.map(msgHtml).join("");
    }
    var questions = chatQuestions();
    var feed = chatWorkFeed();
    var stages = chatWorkStages();
    var mode = st.feedMode === "all" ? "all" : "important";
    if (logic.chatLogEmpty(msgs, questions, feed, mode)) {
      var hint = logic.chatLogEmptyHint(msgs, questions, feed);
      return (
        '<div class="oc-blank">' +
        ico("users") +
        "<strong>" +
        esc(hint.title) +
        "</strong><span>" +
        esc(hint.sub) +
        "</span></div>"
      );
    }
    return logic
      .mergeFeedItems(msgs, questions, feed, stages, mode)
      .map(function (item) {
        if (item.kind === "question") return questionCardHtml(item.data);
        if (item.kind === "stage") return stageDividerHtml(item.data);
        if (item.kind === "work") return workRowHtml(item.data);
        if (item.kind === "system") return systemRowHtml(item.data);
        return msgHtml(item.data);
      })
      .join("");
  }

  function inputHint() {
    if (isDmView()) return logic.dmInputHint();
    var agent = (st.chat && st.chat.responder && st.chat.responder.title) || "агент этапа";
    return "Сообщение увидят все участники. Отвечает " + agent + ". Файлы прикладывайте в задачу Битрикс24.";
  }

  function readOnlyBannerText() {
    var th = st.chat && st.chat.thread;
    if (st.route.kind === "foreign" || (th && th.read_only)) {
      return logic.foreignDmReadOnlyBanner();
    }
    return logic.readOnlyBanner(st.chat && st.chat.cannot_write_reason);
  }

  function footModeNow() {
    if (!st.claim) return "empty";
    if (st.chat && !st.chat.can_write) return "ro:" + (st.chat.cannot_write_reason || "");
    return "write";
  }

  function footHtml() {
    if (!st.claim) return "";
    var mode = footModeNow();
    if (mode.indexOf("ro:") === 0) {
      return (
        '<div class="oc-foot-wrap">' +
        footErrHtml() +
        '<div class="oc-readonly" data-testid="oc-readonly">' +
        esc(readOnlyBannerText()) +
        "</div></div>"
      );
    }
    return (
      '<div class="oc-foot-wrap">' +
      footErrHtml() +
      '<p class="oc-hint">' +
      esc(inputHint()) +
      '</p><form class="oc-form" data-oc-send="1"><textarea id="oc-in" rows="1" maxlength="4000" placeholder="Сообщение…">' +
      esc(st.draft) +
      '</textarea><button type="button" class="oc-send" data-oc-do-send="1" aria-label="Отправить"' +
      (st.sending || !st.draft.trim() ? " disabled" : "") +
      ">" +
      ico("arrow-up") +
      "</button></form></div>"
    );
  }

  function chatSectionHtml() {
    if (!st.claim) {
      return (
        '<section class="oc-chat"><div class="oc-log"><div class="oc-blank">' +
        ico("clipboard-list") +
        "<strong>Рекламаций пока нет</strong></div></div></section>"
      );
    }
    return (
      '<section class="oc-chat' +
      (chatHasFeedFilter() ? " has-feed-filter" : "") +
      (isDmView() ? " is-dm" : "") +
      '" data-testid="' +
      (isDmView() ? "oc-dm-chat" : "oc-common-chat") +
      '">' +
      chatHeaderHtml() +
      feedFilterHtml() +
      '<div class="oc-log" id="oc-log">' +
      chatLogHtml() +
      "</div>" +
      footHtml() +
      "</section>"
    );
  }

  function pickerBodyHtml() {
    var items = st.pickerItems || [];
    if (!items.length) return '<p class="oc-none">Ничего не найдено</p>';
    return items
      .map(function (it) {
        var prev = logic.previewLine(it.last_message_author, it.last_message_text);
        var meta = formatTime(it.last_message_at || it.created_at);
        return (
          '<button type="button" class="oc-pick-row" data-oc-pick="' +
          esc(it.id) +
          '"><strong>№' +
          esc(it.claim_no) +
          " · " +
          esc(it.client_name) +
          '</strong><span class="oc-pick-meta">' +
          esc(meta) +
          (prev ? " · " + esc(prev) : "") +
          "</span></button>"
        );
      })
      .join("");
  }

  function pickerHtml() {
    if (!st.pickerOpen) return "";
    return (
      '<div class="oc-picker" data-oc-picker-shade="1"><div class="oc-picker-win" role="dialog" aria-modal="true">' +
      '<header class="oc-picker-head"><button type="button" class="oc-ib" data-oc-picker-close="1" aria-label="Назад">' +
      ico("arrow-left") +
      '</button><h2>Рекламация</h2></header><div class="oc-picker-search"><input type="search" id="oc-picker-q" placeholder="Номер или клиент" value="' +
      esc(st.pickerQ) +
      '" autocomplete="off" /></div><div class="oc-picker-list">' +
      pickerBodyHtml() +
      "</div></div></div>"
    );
  }

  function syncCopyButtons(root) {
    var scope = root || rootEl;
    scope.querySelectorAll("[data-oc-msgcopy]").forEach(function (btn) {
      var id = btn.getAttribute("data-oc-msgcopy");
      if (!id) return;
      var wrap = document.createElement("div");
      wrap.innerHTML = logic.messageCopyButtonHtml(id, st.copyFeedback, Date.now(), ico);
      var next = wrap.firstElementChild;
      if (next) btn.replaceWith(next);
    });
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: scope });
  }

  function scheduleCopyFeedbackClear(until) {
    if (copyFeedbackClearTimer) clearTimeout(copyFeedbackClearTimer);
    copyFeedbackClearTimer = setTimeout(function () {
      copyFeedbackClearTimer = null;
      if (!st.copyFeedback || Date.now() < Number(st.copyFeedback.until)) return;
      st.copyFeedback = null;
      syncCopyButtons();
    }, Math.max(0, until - Date.now()) + 20);
  }

  function captureScroll() {
    var lg = document.getElementById("oc-log");
    if (!lg) return;
    st.logScrollTop = lg.scrollTop;
    st.scrollPinned = lg.scrollHeight - lg.scrollTop - lg.clientHeight < 48;
  }

  function scrollLogToBottom() {
    var lg = document.getElementById("oc-log");
    if (!lg) return;
    lg.scrollTop = lg.scrollHeight;
    st.scrollPinned = true;
  }

  function captureQuestionInputState() {
    var snap = { areas: [], focusChoice: null };
    var lg = document.getElementById("oc-log");
    if (!lg) return snap;
    lg.querySelectorAll("[data-oc-q-own]").forEach(function (ta) {
      if (!(ta instanceof HTMLTextAreaElement)) return;
      var qid = ta.getAttribute("data-oc-q-own");
      if (!qid) return;
      qUiFor(qid).ownText = ta.value;
      if (document.activeElement === ta) {
        snap.areas.push({
          qid: qid,
          start: ta.selectionStart,
          end: ta.selectionEnd,
          scrollTop: ta.scrollTop,
        });
      }
    });
    var active = document.activeElement;
    if (active instanceof HTMLInputElement && active.matches("[data-oc-q-choice]")) {
      var card = active.closest("[data-oc-qcard]");
      if (card) {
        snap.focusChoice = {
          qid: card.getAttribute("data-oc-qcard"),
          choice: active.getAttribute("data-oc-q-choice"),
        };
      }
    }
    return snap;
  }

  function restoreQuestionInputState(snap) {
    if (!snap) return;
    var lg = document.getElementById("oc-log");
    if (!lg) return;
    (snap.areas || []).forEach(function (row) {
      var ta = lg.querySelector('[data-oc-q-own="' + row.qid + '"]');
      if (!(ta instanceof HTMLTextAreaElement)) return;
      var ui = qUiFor(row.qid);
      ta.value = ui.ownText || "";
      ta.focus();
      var len = ta.value.length;
      var start = typeof row.start === "number" ? Math.min(row.start, len) : len;
      var end = typeof row.end === "number" ? Math.min(row.end, len) : len;
      try {
        ta.setSelectionRange(start, end);
      } catch (_e) {
        /* ignore */
      }
      ta.scrollTop = typeof row.scrollTop === "number" ? row.scrollTop : ta.scrollHeight;
    });
    if (snap.focusChoice && snap.focusChoice.qid && snap.focusChoice.choice) {
      var sel = lg.querySelector(
        '[data-oc-qcard="' +
          snap.focusChoice.qid +
          '"] [data-oc-q-choice="' +
          snap.focusChoice.choice +
          '"]',
      );
      if (sel instanceof HTMLInputElement) sel.focus();
    }
  }

  function syncQuestionForms(lg) {
    if (!lg) lg = document.getElementById("oc-log");
    if (!lg) return;
    lg.querySelectorAll("[data-oc-qcard]").forEach(function (card) {
      var qid = card.getAttribute("data-oc-qcard");
      if (!qid) return;
      var ui = qUiFor(qid);
      var form = card.querySelector(".oc-q-form");
      var errHost = form || card;
      var errInCard = errHost.querySelector(".oc-q-err");
      if (ui.err) {
        if (!errInCard) {
          errInCard = document.createElement("p");
          errInCard.className = "ork-aq__error oc-q-err";
          errInCard.setAttribute("role", "alert");
          var submitAnchor = form && form.querySelector(".oc-q-submit");
          if (submitAnchor) form.insertBefore(errInCard, submitAnchor);
          else errHost.appendChild(errInCard);
        }
        errInCard.textContent = ui.err;
      } else if (errInCard) errInCard.remove();
      if (!form) return;
      form.querySelectorAll("[data-oc-q-choice]").forEach(function (inp) {
        if (!(inp instanceof HTMLInputElement)) return;
        var key = inp.getAttribute("data-oc-q-choice") || "";
        inp.checked = key === ui.choice;
        var lab = inp.closest(".ork-aq__opt");
        if (lab) lab.classList.toggle("ork-aq__opt--on", key === ui.choice);
      });
      var ownWrap = form.querySelector(".ork-aq__own");
      if (ownWrap) ownWrap.classList.toggle("clients-hidden", ui.choice !== "own");
      var ta = form.querySelector("[data-oc-q-own]");
      if (ta instanceof HTMLTextAreaElement && document.activeElement !== ta) {
        ta.value = ui.ownText || "";
      }
      var rem = form.querySelector("[data-oc-q-remember]");
      if (rem instanceof HTMLInputElement) rem.checked = Boolean(ui.remember);
      var submitBtn = form.querySelector(".oc-q-submit");
      if (submitBtn instanceof HTMLButtonElement) submitBtn.disabled = Boolean(ui.busy);
    });
    st.renderedQUiFp = logic.qUiFingerprint(st.qUi);
  }

  function grow() {
    var ta = document.getElementById("oc-in");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(140, ta.scrollHeight) + "px";
  }

  function syncSendDisabled() {
    var btn = rootEl.querySelector(".oc-send");
    if (btn instanceof HTMLButtonElement) btn.disabled = st.sending || !st.draft.trim();
  }

  function footNeedsRebuild() {
    if (!st.claim) return false;
    if (st.claimId !== st.renderedFootClaimId) return true;
    if (logic.chatRouteKey(st.route) !== st.renderedRouteKey) return true;
    if (footModeNow() !== st.footMode) return true;
    var metaFp = chatMetaFp();
    if (metaFp !== st.renderedChatMetaFp) return true;
    return false;
  }

  function replaceFoot(chatSection) {
    var footWrap = chatSection.querySelector(".oc-foot-wrap");
    var tmp = document.createElement("div");
    tmp.innerHTML = footHtml();
    var nextFoot = tmp.firstElementChild;
    if (footWrap && nextFoot) footWrap.replaceWith(nextFoot);
    else if (!footWrap && nextFoot) chatSection.appendChild(nextFoot);
    st.footMode = footModeNow();
    st.renderedFootClaimId = st.claimId;
    st.renderedChatMetaFp = chatMetaFp();
    st.renderedSendErr = st.sendErr;
    st.renderedLoadErr = st.loadErr;
    grow();
  }

  function syncFootExtras(chatSection) {
    var errEl = chatSection.querySelector(".oc-err");
    var errText = st.sendErr || st.routeErr || st.loadErr;
    if (errText) {
      if (!errEl) {
        var fw = chatSection.querySelector(".oc-foot-wrap");
        if (fw) {
          var e = document.createElement("p");
          e.className = "oc-err";
          e.setAttribute("role", "alert");
          e.textContent = errText;
          fw.insertBefore(e, fw.firstChild);
        }
      } else errEl.textContent = errText;
    } else if (errEl) errEl.remove();
    st.renderedSendErr = st.sendErr;
    st.renderedRouteErr = st.routeErr;
    st.renderedLoadErr = st.loadErr;
    syncSendDisabled();
  }

  function paintPicker() {
    var host = document.getElementById("oc-picker-host");
    if (!host) {
      host = document.createElement("div");
      host.id = "oc-picker-host";
      rootEl.appendChild(host);
    }
    host.innerHTML = pickerHtml();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: host });
    if (st.pickerOpen) {
      var inp = document.getElementById("oc-picker-q");
      if (inp instanceof HTMLInputElement) inp.focus();
    }
  }

  function paint(full) {
    rootEl.innerHTML =
      '<div class="oc-shell is-' +
      st.pane +
      '" id="oc-shell">' +
      navHtml() +
      chatSectionHtml() +
      '</div><div id="oc-picker-host"></div>';
    st.footMode = footModeNow();
    st.renderedFootClaimId = st.claimId;
    st.renderedRouteKey = logic.chatRouteKey(st.route);
    st.renderedChatMetaFp = chatMetaFp();
    st.renderedSendErr = st.sendErr;
    st.renderedLoadErr = st.loadErr;
    st.renderedFeedFp = feedFpFromChat();
    st.renderedThreadsFp = logic.threadsFingerprint(st.threads);
    st.renderedNavFp = navFingerprint();
    st.renderedRouteErr = st.routeErr;
    st.renderedMsgFp = logic.messagesFingerprint(st.chat && st.chat.messages);
    document.body.classList.add("oc-screen");
    syncLayout();
    paintPicker();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: rootEl });
    fit();
    var lg = document.getElementById("oc-log");
    if (lg) {
      if (st.scrollPinned || full) scrollLogToBottom();
      else lg.scrollTop = st.logScrollTop;
    }
    syncQuestionForms(lg);
    grow();
  }

  function replaceChatSection(shellEl, chatEl) {
    var secWrap = document.createElement("div");
    secWrap.innerHTML = chatSectionHtml();
    var nextChat = secWrap.firstElementChild;
    if (chatEl && nextChat) chatEl.replaceWith(nextChat);
    else if (nextChat) shellEl.appendChild(nextChat);
    st.renderedRouteKey = logic.chatRouteKey(st.route);
    st.renderedFeedFp = feedFpFromChat();
    return nextChat || shellEl.querySelector("section.oc-chat");
  }

  function paintBackground() {
    var shellEl = document.getElementById("oc-shell");
    if (!shellEl) {
      paint(true);
      return;
    }
    syncLayout();
    shellEl.className = "oc-shell is-" + st.pane;

    var navFp = navFingerprint();
    if (navFp !== st.renderedNavFp) {
      var navWrap = document.createElement("div");
      navWrap.innerHTML = navHtml();
      var nextNav = navWrap.firstElementChild;
      var curNav = shellEl.querySelector("aside.oc-nav");
      if (nextNav && curNav) curNav.replaceWith(nextNav);
      st.renderedNavFp = navFp;
      st.renderedThreadsFp = logic.threadsFingerprint(st.threads);
    }

    var chat = shellEl.querySelector("section.oc-chat");
    if (!st.claim) {
      if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: shellEl });
      fit();
      return;
    }
    if (!chat || !document.getElementById("oc-log")) {
      chat = replaceChatSection(shellEl, chat);
    }
    if (!chat) {
      fit();
      return;
    }

    var routeKey = logic.chatRouteKey(st.route);
    if (routeKey !== st.renderedRouteKey) {
      chat = replaceChatSection(shellEl, chat);
    } else {
      syncChatChrome(chat);
    }

    var fp = feedFpFromChat();
    var lg = document.getElementById("oc-log");
    var qSnap = captureQuestionInputState();
    var qUiFp = logic.qUiFingerprint(st.qUi);
    var feedChanged = Boolean(lg && fp !== st.renderedFeedFp);
    var qUiChanged = qUiFp !== st.renderedQUiFp;
    if (lg && feedChanged) {
      captureScroll();
      var atBottom = st.scrollPinned;
      var prevTop = st.logScrollTop;
      lg.innerHTML = chatLogHtml();
      st.renderedFeedFp = fp;
      st.renderedMsgFp = logic.messagesFingerprint(st.chat && st.chat.messages);
      restoreQuestionInputState(qSnap);
      if (atBottom) scrollLogToBottom();
      else lg.scrollTop = prevTop;
    } else if (lg && st.copyFeedback) {
      syncCopyButtons(lg);
    }
    if (lg && (feedChanged || qUiChanged)) syncQuestionForms(lg);

    if (footNeedsRebuild()) replaceFoot(chat);
    else syncFootExtras(chat);

    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: shellEl });
    fit();
  }

  function loadPicker(q) {
    var qs = typeof q === "string" ? q : "";
    return api.apiRequest("/api/ork/chats?q=" + encodeURIComponent(qs)).then(function (r) {
      if (r.response.ok && r.data && Array.isArray(r.data.items)) st.pickerItems = r.data.items;
      else st.pickerItems = [];
    });
  }

  function loadThreads(forClaimId) {
    var claimId = forClaimId || st.claimId;
    if (!claimId) return Promise.resolve();
    var seq = st.threadsLoadSeq;
    return api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/threads")
      .then(function (r) {
        if (seq !== st.threadsLoadSeq || claimId !== st.claimId) return;
        if (!r.response.ok) {
          st.threads = { agents: [], foreign_dms: [] };
          return;
        }
        var data = r.data || {};
        st.threads = {
          agents: Array.isArray(data.agents) ? data.agents : [],
          foreign_dms: Array.isArray(data.foreign_dms) ? data.foreign_dms : [],
        };
      });
  }

  function loadChat(afterId, forClaimId, routeAtStart) {
    var claimId = forClaimId || st.claimId;
    if (!claimId) return Promise.resolve();
    var seq = st.chatLoadSeq;
    var route = routeAtStart || st.route;
    var apiQs = logic.chatApiQuery(route);
    var path =
      "/api/ork/claims/" +
      encodeURIComponent(claimId) +
      "/chat" +
      apiQs +
      (apiQs ? "&" : "?") +
      "after_id=" +
      (afterId != null ? String(afterId) : "0");
    return api.apiRequest(path).then(function (r) {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      var routeStill = logic.chatRouteKey(route) === logic.chatRouteKey(st.route);
      if (
        (r.response.status === 404 || r.response.status === 422) &&
        route.kind !== "common" &&
        routeStill
      ) {
        st.routeErr =
          api.extractErrorMessage(r.data, "") ||
          (r.data && r.data.message) ||
          "Переписка не найдена";
        st.route = { kind: "common" };
        st.renderedRouteKey = "";
        pushUrl(true);
        return loadChat(0, claimId, st.route);
      }
      if (!r.response.ok) {
        st.loadErr =
          api.extractErrorMessage(r.data, "") ||
          (r.data && r.data.message) ||
          "Не удалось загрузить переписку.";
        paintBackground();
        return;
      }
      st.loadErr = "";
      var prev =
        claimId === st.claimId &&
        st.chat &&
        st.chat.messages &&
        logic.chatRouteKey(route) === logic.chatRouteKey(st.route)
          ? st.chat.messages
          : [];
      var data = r.data || {};
      if (!Array.isArray(data.questions)) data.questions = [];
      if (!Array.isArray(data.feed)) data.feed = [];
      if (!Array.isArray(data.stages)) data.stages = [];
      if (afterId > 0 && prev.length) {
        var merged = prev.slice();
        var seen = new Set(
          merged.map(function (m) {
            return m.id;
          }),
        );
        (data.messages || []).forEach(function (m) {
          if (!seen.has(m.id)) merged.push(m);
        });
        data.messages = merged;
      }
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      if (logic.chatRouteKey(route) !== logic.chatRouteKey(st.route)) return;
      st.chat = data;
    });
  }

  function openRoute(nextRoute, opts) {
    opts = opts || {};
    if (!st.claimId) return Promise.resolve();
    saveDraftFromUi();
    st.route = nextRoute;
    restoreDraftForRoute();
    st.sendErr = "";
    clearRouteErr();
    st.menu = false;
    st.chatLoadSeq += 1;
    var seq = st.chatLoadSeq;
    if (!opts.skipUrl) {
      if (opts.replaceUrl) pushUrl(true);
      else pushUrl(false);
    }
    if (!wide()) st.pane = "chat";
    st.scrollPinned = true;
    paintBackground();
    return loadChat(0, st.claimId, st.route).then(function () {
      if (seq !== st.chatLoadSeq) return;
      paintBackground();
      scrollLogToBottom();
    });
  }

  function bootstrap() {
    st.loading = true;
    paint(true);
    return loadPicker("").then(function () {
      var fromUrl = parseUrlClaim();
      var urlRoute = parseUrlRoute();
      var pick =
        (fromUrl &&
          st.pickerItems.find(function (it) {
            return it.id === fromUrl;
          })) ||
        st.pickerItems[0];
      if (pick) {
        st.claimId = pick.id;
        st.claim = pick;
        st.route = urlRoute.kind === "common" ? { kind: "common" } : urlRoute;
        restoreDraftForRoute();
        st.pane = wide() ? "chat" : urlRoute.kind === "common" ? "list" : "chat";
        pushUrl(true);
      }
      st.chatLoadSeq += 1;
      st.threadsLoadSeq += 1;
      var seq = st.chatLoadSeq;
      st.renderedNavFp = "";
      st.renderedRouteKey = "";
      paintBackground();
      return loadThreads(st.claimId).then(function () {
        return loadChat(0, st.claimId, st.route);
      }).then(function () {
        st.loading = false;
        st.scrollPinned = true;
        if (seq !== st.chatLoadSeq) {
          paint(true);
          return;
        }
        paint(true);
      });
    });
  }

  function selectClaim(id, opts) {
    opts = opts || {};
    var it = st.pickerItems.find(function (row) {
      return row.id === id;
    });
    if (!it) return;
    saveDraftFromUi();
    st.pickerOpen = false;
    paintPicker();
    st.chatLoadSeq += 1;
    st.threadsLoadSeq += 1;
    st.claimId = id;
    st.claim = it;
    st.chat = null;
    st.threads = null;
    st.route = opts.route || { kind: "common" };
    st.renderedFeedFp = "";
    st.renderedMsgFp = "";
    st.renderedFootClaimId = "";
    st.renderedChatMetaFp = "";
    st.renderedThreadsFp = "";
    st.renderedRouteKey = "";
    restoreDraftForRoute();
    st.sendErr = "";
    st.loadErr = "";
    clearRouteErr();
    st.qUi = {};
    st.sending = false;
    st.menu = false;
    st.claimSwitching = true;
    st.pane = "chat";
    st.scrollPinned = true;
    if (!opts.skipUrl) {
      if (opts.replaceUrl) pushUrl(true);
      else if (!opts.fromHistory) pushUrl(false);
    }
    paintBackground();
    var seq = st.chatLoadSeq;
    var tSeq = st.threadsLoadSeq;
    return loadThreads(id).then(function () {
      if (tSeq !== st.threadsLoadSeq) return;
      return loadChat(0, id, st.route);
    }).then(function () {
      st.claimSwitching = false;
      if (seq !== st.chatLoadSeq) {
        paint(true);
        return;
      }
      paintBackground();
    });
  }

  function poll() {
    if (document.hidden || st.sending || !st.claimId || st.pickerOpen) return;
    var seq = st.chatLoadSeq;
    var tSeq = st.threadsLoadSeq;
    var claimId = st.claimId;
    var msgs = (st.chat && st.chat.messages) || [];
    var after = msgs.length ? msgs[msgs.length - 1].id : 0;
    var prevFp = feedFpFromChat();
    var prevThreadsFp = logic.threadsFingerprint(st.threads);
    Promise.all([loadThreads(claimId), loadChat(after, claimId, st.route)]).then(function () {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      var nextFp = feedFpFromChat();
      var msgChanged = nextFp !== prevFp;
      var metaFp = chatMetaFp();
      var metaChanged = metaFp !== st.renderedChatMetaFp;
      var threadsChanged = logic.threadsFingerprint(st.threads) !== prevThreadsFp;
      var errChanged =
        st.sendErr !== st.renderedSendErr ||
        st.routeErr !== st.renderedRouteErr ||
        st.loadErr !== st.renderedLoadErr;
      if (!msgChanged && !metaChanged && !errChanged && !threadsChanged && !st.copyFeedback) return;
      if (tSeq !== st.threadsLoadSeq) return;
      paintBackground();
    });
  }

  function copyMessageText(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }).catch(function () { done(false); });
      return;
    }
    done(false);
  }

  function onCopy(copyKey) {
    var text = logic.resolveChatCopyText(
      (st.chat && st.chat.messages) || [],
      chatWorkFeed(),
      copyKey,
    );
    if (!text) return;
    copyMessageText(text, function (ok) {
      if (!ok) return;
      st.copyFeedback = logic.copyFeedbackAfterClick(copyKey, Date.now());
      scheduleCopyFeedbackClear(st.copyFeedback.until);
      syncCopyButtons();
    });
  }

  function sendMessage() {
    if (st.sending || !st.claimId) return;
    var text = st.draft.trim();
    if (!text || !(st.chat && st.chat.can_write)) return;
    var claimId = st.claimId;
    var seq = st.chatLoadSeq;
    var draftAtSend = st.draft;
    var sentText = text;
    st.sending = true;
    syncSendDisabled();
    api
      .apiRequest(
        "/api/ork/claims/" + encodeURIComponent(claimId) + "/chat" + logic.chatApiQuery(st.route),
        {
        method: "POST",
        body: { text: text },
        },
      )
      .then(function (r) {
        st.sending = false;
        if (claimId !== st.claimId || seq !== st.chatLoadSeq) return;
        if (!r.response.ok) {
          st.sendErr =
            api.extractErrorMessage(r.data, "") ||
            (r.data && r.data.message) ||
            "Не удалось отправить сообщение.";
          paintBackground();
          return;
        }
        st.sendErr = "";
        clearRouteErr();
        var ta = document.getElementById("oc-in");
        var currentDraft = ta instanceof HTMLTextAreaElement ? ta.value : st.draft;
        st.draft = logic.draftAfterSuccessfulSend(draftAtSend, sentText, currentDraft);
        st.scrollPinned = true;
        if (ta instanceof HTMLTextAreaElement) {
          ta.value = st.draft;
          grow();
          ta.focus();
        }
        syncSendDisabled();
        return loadChat(0, claimId).then(function () {
          if (claimId !== st.claimId || seq !== st.chatLoadSeq) return;
          paintBackground();
          var taAfter = document.getElementById("oc-in");
          if (taAfter instanceof HTMLTextAreaElement) taAfter.focus();
        });
      })
      .catch(function () {
        st.sending = false;
        if (claimId !== st.claimId) return;
        st.sendErr = "Не удалось отправить сообщение.";
        paintBackground();
        var taErr = document.getElementById("oc-in");
        if (taErr instanceof HTMLTextAreaElement) taErr.focus();
      });
  }

  function submitQuestionAnswer(qid) {
    var questions = chatQuestions();
    var q = questions.find(function (row) {
      return row.id === qid;
    });
    if (!q || !q.can_answer || q.kind === "client_text") return;
    var ui = qUiFor(qid);
    if (ui.busy) return;
    var choice = ui.choice;
    if (!choice) {
      ui.err = "Выберите вариант или напишите свой ответ.";
      syncQuestionForms();
      return;
    }
    var body = { remember: Boolean(ui.remember) };
    if (choice === "own") {
      var txt = String(ui.ownText || "").trim();
      if (!txt) {
        ui.err = "Напишите ответ.";
        syncQuestionForms();
        return;
      }
      body.own_text = ui.ownText;
    } else {
      body.option_key = choice;
    }
    var claimId = st.claimId;
    var seq = st.chatLoadSeq;
    ui.busy = true;
    ui.err = "";
    syncQuestionForms();
    api
      .apiRequest("/api/ork/agent-questions/" + encodeURIComponent(qid) + "/answer", {
        method: "POST",
        body: body,
      })
      .then(function (r) {
        if (claimId !== st.claimId || seq !== st.chatLoadSeq) {
          ui.busy = false;
          return;
        }
        ui.busy = false;
        if (!r.response.ok) {
          ui.err =
            api.extractErrorMessage(r.data, "") ||
            (r.data && r.data.message) ||
            "Не удалось ответить.";
          if (r.response.status === 409) {
            return loadChat(0, claimId).then(function () {
              st.renderedFeedFp = "";
              paintBackground();
            });
          }
          syncQuestionForms();
          return;
        }
        delete st.qUi[qid];
        return loadChat(0, claimId).then(function () {
          if (claimId !== st.claimId || seq !== st.chatLoadSeq) return;
          paintBackground();
        });
      })
      .catch(function () {
        ui.busy = false;
        if (claimId !== st.claimId) return;
        ui.err = "Не удалось ответить.";
        syncQuestionForms();
      });
  }

  rootEl.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!(t instanceof Element)) return;
    if (t.closest("[data-oc-picker-shade]") && t.closest("[data-oc-picker-shade]") === t) {
      st.pickerOpen = false;
      paintPicker();
      return;
    }
    var pickClose = t.closest("[data-oc-picker-close]");
    if (pickClose) {
      st.pickerOpen = false;
      paintPicker();
      return;
    }
    var openPicker = t.closest("[data-oc-open-picker]");
    if (openPicker) {
      st.pickerQ = "";
      loadPicker("").then(function () {
        st.pickerOpen = true;
        paintPicker();
      });
      return;
    }
    var pick = t.closest("[data-oc-pick]");
    if (pick) {
      selectClaim(pick.getAttribute("data-oc-pick") || "");
      return;
    }
    if (t.closest("[data-oc-back]")) {
      st.pane = "list";
      st.menu = false;
      syncLayout();
      paintBackground();
      return;
    }
    if (t.closest("[data-oc-menu]")) {
      st.menu = !st.menu;
      paintBackground();
      return;
    }
    if (t.closest("[data-oc-open-claim]") && st.claim) {
      window.location.href = "/ork/claims/" + encodeURIComponent(st.claim.id);
      return;
    }
    if (t.closest("[data-oc-b24]") && st.claim && st.claim.b24_url) {
      window.open(st.claim.b24_url, "_blank", "noopener,noreferrer");
      st.menu = false;
      paintBackground();
      return;
    }
    var feedModeBtn = t.closest("[data-oc-feed-mode]");
    if (feedModeBtn) {
      var nextMode = feedModeBtn.getAttribute("data-oc-feed-mode") || "";
      if (nextMode && nextMode !== st.feedMode) {
        st.feedMode = nextMode;
        st.scrollPinned = true;
        paintBackground();
        scrollLogToBottom();
      }
      return;
    }
    if (t.closest("[data-oc-do-send]")) {
      ev.preventDefault();
      sendMessage();
      return;
    }
    var cp = t.closest("[data-oc-msgcopy]");
    if (cp) onCopy(cp.getAttribute("data-oc-msgcopy") || "");
    var qSub = t.closest("[data-oc-q-submit]");
    if (qSub) {
      ev.preventDefault();
      submitQuestionAnswer(qSub.getAttribute("data-oc-q-submit") || "");
      return;
    }
    var agentRow = t.closest("[data-oc-agent]");
    if (agentRow) {
      var code = agentRow.getAttribute("data-oc-agent") || "";
      if (code) openRoute({ kind: "dm", agent: code });
      return;
    }
    var foreignRow = t.closest("[data-oc-foreign-thread]");
    if (foreignRow) {
      var tid = Number(foreignRow.getAttribute("data-oc-foreign-thread"));
      if (Number.isFinite(tid) && tid > 0) openRoute({ kind: "foreign", thread_id: Math.floor(tid) });
      return;
    }
    if (t.closest('[data-oc-thread="common"]')) {
      openRoute({ kind: "common" });
      if (!wide()) {
        st.pane = "chat";
        syncLayout();
        scrollLogToBottom();
      }
      return;
    }
    if (t.closest("[data-oc-thread]") && !wide()) {
      st.pane = "chat";
      st.scrollPinned = true;
      syncLayout();
      paintBackground();
      scrollLogToBottom();
    }
  });

  rootEl.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-oc-send]")) return;
    ev.preventDefault();
    sendMessage();
  });

  rootEl.addEventListener("change", function (ev) {
    var t = ev.target;
    if (t instanceof HTMLInputElement && t.matches("[data-oc-q-choice]")) {
      var card = t.closest("[data-oc-qcard]");
      var qid = card && card.getAttribute("data-oc-qcard");
      if (qid) {
        qUiFor(qid).choice = t.getAttribute("data-oc-q-choice") || "";
        qUiFor(qid).err = "";
        syncQuestionForms();
      }
    }
    if (t instanceof HTMLInputElement && t.matches("[data-oc-q-remember]")) {
      var qcard = t.closest("[data-oc-qcard]");
      var qrid = qcard && qcard.getAttribute("data-oc-qcard");
      if (qrid) qUiFor(qrid).remember = t.checked;
    }
  });

  rootEl.addEventListener("input", function (ev) {
    var t = ev.target;
    if (t instanceof HTMLTextAreaElement && t.id === "oc-in") {
      st.draft = t.value;
      if (st.sendErr) {
        st.sendErr = "";
        syncFootExtras(document.querySelector("section.oc-chat") || rootEl);
      }
      grow();
      syncSendDisabled();
    }
    var qOwn = t instanceof HTMLTextAreaElement ? t.getAttribute("data-oc-q-own") : null;
    if (qOwn) {
      qUiFor(qOwn).ownText = t.value;
    }
    if (t instanceof HTMLInputElement && t.id === "oc-picker-q") {
      st.pickerQ = t.value;
      loadPicker(st.pickerQ).then(function () {
        var list = document.querySelector(".oc-picker-list");
        if (list) list.innerHTML = pickerBodyHtml();
      });
    }
  });

  rootEl.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && st.pickerOpen) {
      st.pickerOpen = false;
      paintPicker();
    }
    var t = ev.target;
    if (t instanceof HTMLTextAreaElement && t.id === "oc-in") {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        sendMessage();
      }
    }
  });

  window.addEventListener("resize", function () {
    syncLayout();
    fit();
  });

  window.addEventListener("popstate", function () {
    var id = parseUrlClaim();
    var urlRoute = parseUrlRoute();
    if (id && id !== st.claimId) {
      selectClaim(id, { fromHistory: true, skipUrl: true, route: urlRoute });
      return;
    }
    if (!id || id !== st.claimId) return;
    saveDraftFromUi();
    st.route = urlRoute;
    restoreDraftForRoute();
    st.chatLoadSeq += 1;
    var seq = st.chatLoadSeq;
    st.pane = wide() ? "chat" : urlRoute.kind === "common" ? "list" : "chat";
    paintBackground();
    loadChat(0, st.claimId, st.route).then(function () {
      if (seq !== st.chatLoadSeq) return;
      paintBackground();
    });
  });

  shell.ensureAuthenticated(function (user, reason) {
    if (reason === "forbidden" || !user) {
      accessEl.textContent = "Раздел недоступен. Войдите в личный кабинет.";
      accessEl.classList.remove("clients-hidden");
      return;
    }
  if (reason === "service") {
      accessEl.textContent = "Сервис временно недоступен.";
      accessEl.classList.remove("clients-hidden");
      return;
    }
    shell.mountAuthenticatedChrome("ork-chats", {
      showClients: Boolean(user && shell.canReadClients(user)),
    });
    api.apiRequest("/api/ork/me").then(function (r) {
      if (!r.response.ok || !r.data || !r.data.menu || !r.data.menu.claims) {
        accessEl.textContent = "Раздел недоступен для вашей роли.";
        accessEl.classList.remove("clients-hidden");
        return;
      }
      rootEl.classList.remove("clients-hidden");
      bootstrap().then(function () {
        if (!pollTimer) pollTimer = setInterval(poll, 12000);
      });
    });
  });
})();