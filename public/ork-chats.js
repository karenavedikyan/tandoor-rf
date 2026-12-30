(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var logic = window.OrkChatsLogic;
  var rootEl = document.getElementById("oc-root");
  var accessEl = document.getElementById("oc-access");
  if (!api || !shell || !rootEl || !logic) return;

  var esc = shell.escapeHtml;
  function escLink(v) {
    var tl = window.OrkTextLinks;
    if (tl && typeof tl.linkifyDisplayText === "function") return tl.linkifyDisplayText(v, esc);
    return esc(v);
  }
  var ORIGIN = window.location.origin;
  var pollTimer = null;
  var copyFeedbackClearTimer = null;
  var meUserId = "";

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
    renderedOrphanDraft: "",
    renderedRouteWarn: "",
    claimSwitching: false,
    writeInClaim: null,
    commonNavPreview: null,
    commonSide: { lastMsgId: 0, messages: [] },
    renderedCommonMembersFp: "",
    membersPatchBusy: false,
    membersPatchErr: "",
    candidatesErr: "",
    candidatesReady: false,
    overlayEpoch: 0,
    membersLoading: false,
    membersLoadErr: "",
    focusAfterOverlay: "",
    membersFocusKey: "",
    modalReturnFocusSel: "",
    routeWarn: "",
    modal: null,
    modalFp: "",
    membersSheet: null,
    deleteDlg: null,
    candidates: null,
    commonMembers: null,
    modalBusy: false,
    modalErr: "",
    modalReturnFocus: null,
    orphanDraft: "",
    orphanDraftKey: "",
  };

  function navFingerprint() {
    var prev = st.commonNavPreview ? st.commonNavPreview.text + "|" + String(st.commonNavPreview.at || "") : "";
    var cm = commonMembersCount();
    return (
      logic.threadsFingerprint(st.threads) +
      "|" +
      logic.chatRouteKey(st.route) +
      "|" +
      prev +
      "|" +
      String(canWriteInClaim()) +
      "|" +
      String(cm != null ? cm : "")
    );
  }

  function commonMembersFingerprint() {
    var cm = st.commonMembers;
    if (!cm) return "";
    return (
      String((cm.agents || []).length) +
      "|" +
      String((cm.users || []).length) +
      "|" +
      String(Boolean(cm.can_edit))
    );
  }

  function clearRouteErr() {
    st.routeErr = "";
  }

  function isGroupView() {
    if (!st.route || st.route.kind !== "foreign") return false;
    if (logic.isGroupThread(st.chat)) return true;
    var tid = st.route.thread_id;
    var groups = (st.threads && st.threads.groups) || [];
    return groups.some(function (g) {
      return Number(g.thread_id) === Number(tid);
    });
  }

  function isDmView() {
    if (isGroupView()) return false;
    return logic.isDmChatView(st.route, st.chat);
  }

  function isForeignDmView() {
    return (
      st.route.kind === "foreign" &&
      st.chat &&
      st.chat.thread &&
      st.chat.thread.kind === "dm"
    );
  }

  function claimCanWrite() {
    if (st.writeInClaim != null) return Boolean(st.writeInClaim);
    if (st.chat && typeof st.chat.can_write === "boolean" && (!st.route || st.route.kind === "common")) {
      return st.chat.can_write;
    }
    return false;
  }

  function canWriteInClaim() {
    return claimCanWrite();
  }

  function clearOrphanDraft() {
    st.orphanDraft = "";
    st.orphanDraftKey = "";
    st.routeWarn = "";
  }

  function commonPreviewFromMessages(messages) {
    var msgs = (messages || []).slice().reverse();
    for (var i = 0; i < msgs.length; i += 1) {
      var m = msgs[i];
      if (m.message_kind === "system") continue;
      return logic.commonNavPreviewLine({
        text: m.text,
        created_at: m.created_at,
        from_agent: m.author_kind === "agent",
        author_name: m.author_name,
        mine: Boolean(m.mine),
      });
    }
    return { text: "Сообщений пока нет", at: null };
  }

  function lastMessageId(msgs) {
    if (!msgs || !msgs.length) return 0;
    return Number(msgs[msgs.length - 1].id) || 0;
  }

  function mergeMessageLists(prev, batch) {
    var merged = prev.slice();
    var seen = new Set(
      merged.map(function (m) {
        return m.id;
      }),
    );
    (batch || []).forEach(function (m) {
      if (!seen.has(m.id)) merged.push(m);
    });
    return merged;
  }

  function applyCommonSideFromMessages(messages, canWrite) {
    var msgs = messages || [];
    st.commonSide.messages = msgs;
    st.commonSide.lastMsgId = lastMessageId(msgs);
    st.commonNavPreview = commonPreviewFromMessages(msgs);
    if (typeof canWrite === "boolean") st.writeInClaim = canWrite;
  }

  function applyCommonFromMainChat(data) {
    if (!data) return;
    applyCommonSideFromMessages(data.messages || [], data.can_write);
  }

  function chatFetchPath(claimId, route, afterId) {
    var apiQs = logic.chatApiQuery(route);
    return (
      "/api/ork/claims/" +
      encodeURIComponent(claimId) +
      "/chat" +
      apiQs +
      (apiQs ? "&" : "?") +
      "after_id=" +
      String(afterId != null ? afterId : 0)
    );
  }

  function fetchChatPage(claimId, route, afterId) {
    return api.apiRequest(chatFetchPath(claimId, route, afterId));
  }

  function chaseCommonTail(claimId, messages, afterId, canWrite) {
    if (!messages || messages.length < 500) {
      applyCommonSideFromMessages(messages || [], canWrite);
      return Promise.resolve();
    }
    var lastId = lastMessageId(messages);
    if (!lastId) {
      applyCommonSideFromMessages(messages, canWrite);
      return Promise.resolve();
    }
    return fetchChatPage(claimId, { kind: "common" }, lastId).then(function (r) {
      if (claimId !== st.claimId || !r.response.ok || !r.data) {
        applyCommonSideFromMessages(messages, canWrite);
        return;
      }
      var batch = r.data.messages || [];
      var merged = mergeMessageLists(messages, batch);
      if (batch.length >= 500) return chaseCommonTail(claimId, merged, lastMessageId(merged), r.data.can_write);
      applyCommonSideFromMessages(merged, r.data.can_write);
    });
  }

  function syncCommonSideQuiet(claimId) {
    if (!claimId || st.route.kind === "common") return Promise.resolve();
    var after = st.commonSide.lastMsgId || 0;
    var prevMsgs = st.commonSide.messages || [];
    return fetchChatPage(claimId, { kind: "common" }, after).then(function (r) {
      if (claimId !== st.claimId) return;
      if (!r.response.ok || !r.data) return;
      var batch = r.data.messages || [];
      if (typeof r.data.can_write === "boolean") st.writeInClaim = r.data.can_write;
      if (!batch.length && after > 0) return;
      var merged = after > 0 ? mergeMessageLists(prevMsgs, batch) : batch;
      if (!after && batch.length >= 500) return chaseCommonTail(claimId, merged, 0, r.data.can_write);
      applyCommonSideFromMessages(merged, r.data.can_write);
    });
  }

  function chaseMainChatTail(claimId, route, messages, data, seq) {
    if (!messages || messages.length < 500) return Promise.resolve({ messages: messages, data: data });
    var lastId = lastMessageId(messages);
    return fetchChatPage(claimId, route, lastId).then(function (r) {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId || !r.response.ok || !r.data) {
        return { messages: messages, data: data };
      }
      var batch = r.data.messages || [];
      var merged = mergeMessageLists(messages, batch);
      var next = Object.assign({}, data, { messages: merged });
      if (batch.length >= 500) return chaseMainChatTail(claimId, route, merged, next, seq);
      return { messages: merged, data: next };
    });
  }

  function focusMembersInSheet() {
    requestAnimationFrame(function () {
      var host = document.querySelector('[data-testid="oc-common-members-modal"]');
      if (!host) return;
      var key = st.membersFocusKey;
      if (key) {
        var t = host.querySelector(key);
        if (t instanceof HTMLElement) {
          t.focus();
          return;
        }
      }
      var close = host.querySelector("[data-oc-members-close]");
      if (close instanceof HTMLElement) close.focus();
    });
  }

  function focusModalSaveButton() {
    requestAnimationFrame(function () {
      var btn = document.querySelector("[data-oc-modal-save]");
      if (btn instanceof HTMLElement) btn.focus();
    });
  }

  function focusAfterOverlayClose() {
    var sel = st.focusAfterOverlay;
    if (sel) {
      var el = document.querySelector(sel);
      if (el instanceof HTMLElement) {
        el.focus();
        st.focusAfterOverlay = "";
        return;
      }
    }
  }

  function nextOverlayEpoch() {
    st.overlayEpoch += 1;
    return st.overlayEpoch;
  }

  function refreshOverlayIfCurrent(epoch) {
    if (epoch !== st.overlayEpoch) return;
    if (!st.modal && !st.membersSheet && !st.deleteDlg) return;
    paintOverlays(true);
  }

  function commonMembersCount() {
    var cm = st.commonMembers;
    if (!cm) return null;
    return (cm.agents || []).length + (cm.users || []).length;
  }

  function ensureCommonMembersLoaded() {
    if (st.commonMembers) return Promise.resolve();
    return loadCommonMembers();
  }

  function ownsCurrentDm() {
    return (
      st.route.kind === "dm" &&
      st.chat &&
      st.chat.thread &&
      st.chat.thread.kind === "dm" &&
      !st.chat.thread.read_only
    );
  }

  function modalOpen() {
    return Boolean(st.modal || st.membersSheet || st.deleteDlg);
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
    var fp;
    if (isGroupView()) fp = logic.groupChatMetaFingerprint(st.chat);
    else if (isDmView()) fp = logic.dmChatMetaFingerprint(st.chat);
    else fp = logic.chatMetaFingerprint(st.chat);
    if (!isGroupView() && !isDmView()) fp += "|cm:" + commonMembersFingerprint();
    return fp;
  }

  function chatWorkFeed() {
    return (st.chat && st.chat.feed) || [];
  }

  function chatWorkStages() {
    return (st.chat && st.chat.stages) || [];
  }

  function feedFpFromChat() {
    if (isGroupView() || isDmView()) {
      return (
        (isGroupView() ? "grp" : "dm") +
        "|" +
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
      st.qUi[id] = { choice: "", ownText: "", remember: false, err: "", busy: false };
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
    var err = st.sendErr || st.loadErr;
    if (!st.orphanDraft) err = err || st.routeErr || st.routeWarn;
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
    if (el) {
      el.className = layout.shellClass;
      el.classList.toggle("oc-menu-open", Boolean(st.menu));
    }
    document.body.classList.toggle("oc-chat-mobile-full", layout.mobileFull);
    var hdr = document.querySelector(".ork-chats-page .clients-page-header");
    if (hdr) hdr.classList.toggle("clients-hidden", layout.mobileFull && st.pane === "chat");
  }

  function fit() {
    var sh = document.getElementById("oc-shell");
    if (!sh) return;
    var top = sh.getBoundingClientRect().top + window.scrollY;
    sh.style.setProperty("--oc-top", Math.round(top) + "px");
    positionHeaderMenu();
  }

  function positionHeaderMenu() {
    var menu = document.querySelector("header.oc-top .oc-menu");
    if (!(menu instanceof HTMLElement)) return;
    if (wide() || !st.menu) {
      menu.style.position = "";
      menu.style.top = "";
      menu.style.right = "";
      menu.style.bottom = "";
      menu.style.zIndex = "";
      return;
    }
    var btn = document.querySelector("header.oc-top [data-oc-menu]");
    if (!(btn instanceof HTMLElement)) return;
    var r = btn.getBoundingClientRect();
    var below = r.bottom + 4;
    var menuH = menu.offsetHeight || 220;
    var top = below + menuH > window.innerHeight - 8 ? Math.max(8, r.top - menuH - 4) : below;
    menu.style.position = "fixed";
    menu.style.top = Math.round(top) + "px";
    menu.style.right = Math.round(Math.max(8, window.innerWidth - r.right)) + "px";
    menu.style.bottom = "auto";
    menu.style.zIndex = "200";
  }

  function claimPickLabel() {
    if (!st.claim) return "Рекламация";
    return "Рекламация · №" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент");
  }

  function lastPreviewFromChat() {
    if (st.commonNavPreview) return st.commonNavPreview;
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

  function groupRowHtml(g) {
    var at = (g.last_message && g.last_message.created_at) || null;
    var prev = logic.groupRowPreview(g);
    return rowHtml({
      title: g.title || "Группа",
      icon: "users",
      prev: prev,
      at: at,
      active: logic.routeMatchesSelection(st.route, "foreign", null, g.thread_id),
      dotOn: false,
      attrs:
        ' data-oc-thread="foreign" data-oc-group-thread="' +
        esc(String(g.thread_id)) +
        '" data-testid="oc-group-row"',
    });
  }

  function navHtml() {
    if (!st.claim && !st.loading) {
      return '<aside class="oc-nav"><div class="oc-scroll"><p class="oc-none">Рекламаций пока нет</p></div></aside>';
    }
    var prev = lastPreviewFromChat();
    var agents = (st.threads && st.threads.agents) || [];
    var foreign = (st.threads && st.threads.foreign_dms) || [];
    var groups = (st.threads && st.threads.groups) || [];
    var myGroups = groups.filter(function (g) {
      return g.is_member !== false;
    });
    var staffGroups = groups.filter(function (g) {
      return g.is_member === false;
    });
    var groupsCount = 1 + myGroups.length;
    var canWrite = canWriteInClaim();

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
            '" data-oc-foreign-dm="1"',
        });
      })
      .join("");

    var agentsHead =
      '<div class="oc-sec" data-testid="oc-agents-section"><h3>Агенты <span>' +
      esc(String(agents.length)) +
      "</span></h3>" +
      (canWrite
        ? '<button type="button" class="oc-plus" data-oc-open-common-members="1" data-testid="oc-agents-add">' +
          ico("plus") +
          "Добавить</button>"
        : "") +
      "</div>";
    var agentsBlock = agents.length
      ? agentsHead + '<div class="oc-rows">' + agentRows + "</div>"
      : canWrite
        ? agentsHead + '<div class="oc-rows"></div>'
        : "";

    var groupRows =
      rowHtml({
        title: "Общая группа",
        icon: "users",
        prev: prev.text,
        at: prev.at,
        active: logic.routeMatchesSelection(st.route, "common", null, null),
        dotOn: false,
        attrs: ' data-oc-thread="common" data-testid="oc-common-row"',
      }) + myGroups.map(groupRowHtml).join("");

    var groupsHead =
      '<div class="oc-sec" data-testid="oc-groups-section"><h3>Группы <span>' +
      esc(String(groupsCount)) +
      "</span></h3>" +
      (canWrite
        ? '<button type="button" class="oc-plus" data-oc-open-create-group="1" data-testid="oc-create-group">' +
          ico("plus") +
          "Создать</button>"
        : "") +
      "</div>";

    var foreignBlock = foreign.length
      ? '<div class="oc-sec" data-testid="oc-foreign-dms"><h3>Переписки сотрудников</h3></div><div class="oc-rows">' +
        foreignRows +
        "</div>"
      : "";
    var staffBlock = staffGroups.length
      ? '<div class="oc-sec" data-testid="oc-staff-groups"><h3>Группы сотрудников</h3></div><div class="oc-rows">' +
        staffGroups.map(groupRowHtml).join("") +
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
      groupsHead +
      '<div class="oc-rows">' +
      groupRows +
      "</div>" +
      foreignBlock +
      staffBlock +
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
    var items = "";
    var th = st.chat && st.chat.thread;
    if (isGroupView() && th) {
      if (th.can_edit) {
        items +=
          '<button type="button" role="menuitem" data-oc-edit-group="1">' +
          ico("users") +
          "Изменить состав</button>";
      }
      if (ownsCurrentDm() && canWriteInClaim()) {
        items +=
          '<button type="button" role="menuitem" data-oc-convert-dm="1">' +
          ico("user-plus") +
          "Добавить участника</button>";
      }
    } else if (ownsCurrentDm() && canWriteInClaim()) {
      items +=
        '<button type="button" role="menuitem" data-oc-convert-dm="1">' +
        ico("user-plus") +
        "Добавить участника</button>";
    }
    items +=
      '<button type="button" role="menuitem" data-oc-open-claim="1">' +
      ico("external-link") +
      "Открыть рекламацию</button>";
    if (st.claim.b24_url) {
      items +=
        '<button type="button" role="menuitem" data-oc-b24="1">' +
        ico("paperclip") +
        "Файлы в задаче Битрикс24</button>";
    }
    if (isGroupView() && th && th.can_delete) {
      items +=
        '<button type="button" role="menuitem" data-oc-delete-group="1">' +
        ico("trash-2") +
        "Удалить группу</button>";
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
    if (isGroupView()) {
      var gt = st.chat && st.chat.thread && st.chat.thread.title;
      return gt || "Группа";
    }
    if (!isDmView()) return "Общая группа";
    var th = st.chat && st.chat.thread;
    if (isForeignDmView() && th) {
      return (th.agent_title || th.agent_code || "Агент");
    }
    return (th && th.agent_title) || "Агент";
  }

  function chatHeaderSubLine() {
    if (!st.claim) return "";
    if (isGroupView()) {
      var th = st.chat && st.chat.thread;
      var mem = logic.groupMembersLine((th && th.members) || [], 72);
      return (
        "№" +
        st.claim.claim_no +
        " · " +
        (st.claim.client_name || "клиент") +
        (mem ? " · " + mem : "")
      );
    }
    if (isForeignDmView()) {
      var thf = st.chat && st.chat.thread;
      var who = (thf && thf.user_name) || "Сотрудник";
      return who + "\n" + dmHeaderSub();
    }
    if (isDmView()) return dmHeaderSub();
    return headerSub();
  }

  function chatHeaderIcon() {
    if (isGroupView()) return "users";
    return isDmView() ? "bot" : "users";
  }

  function headerActionBtn(label, attrs, compactInner) {
    var aria = ' aria-label="' + esc(label) + '"';
    var inner = compactInner
      ? '<span class="oc-hbtn-long">' + esc(label) + '</span><span class="oc-hbtn-short">' + compactInner + "</span>"
      : esc(label);
    return '<button type="button" class="oc-hbtn" ' + attrs + aria + ">" + inner + "</button>";
  }

  function chatHeaderActions() {
    var bits = "";
    if (isGroupView()) {
      var th = st.chat && st.chat.thread;
      var n = (th && th.members && th.members.length) || 0;
      var glabel = "Участники " + n;
      bits += headerActionBtn(
        glabel,
        'data-oc-group-members="1" data-testid="oc-group-members-btn"',
        ico("users") + '<span class="oc-hbtn-n">' + esc(String(n)) + "</span>",
      );
    } else if (!isDmView()) {
      var cnt = commonMembersCount();
      var clabel = cnt != null ? "Участники " + cnt : "Участники";
      bits += headerActionBtn(
        clabel,
        'data-oc-open-common-members="1" data-testid="oc-common-members-btn"',
        ico("users") + '<span class="oc-hbtn-n">' + esc(cnt != null ? String(cnt) : "…") + "</span>",
      );
    }
    if (ownsCurrentDm() && canWriteInClaim()) {
      bits += headerActionBtn(
        "Добавить",
        'data-oc-convert-dm="1" data-testid="oc-dm-add-btn"',
        ico("user-plus"),
      );
    }
    return bits;
  }

  function chatHeaderHtml() {
    var dm = isDmView();
    var sub = isGroupView() || dm || isForeignDmView() ? chatHeaderSubLine() : headerSub();
    return (
      '<header class="oc-top">' +
      '<button type="button" class="oc-ib oc-back" data-oc-back="1" aria-label="Назад">' +
      ico("arrow-left") +
      "</button>" +
      '<span class="oc-ava">' +
      ico(chatHeaderIcon()) +
      "</span>" +
      '<div class="oc-tt"><strong class="oc-tt-title">' +
      esc(chatHeaderTitle()) +
      '</strong><span class="oc-sub">' +
      sub
        .split("\n")
        .map(function (line) {
          return '<span class="oc-sub-line">' + esc(line) + "</span>";
        })
        .join("") +
      "</span></div>" +
      '<div class="oc-top-actions">' +
      chatHeaderActions() +
      '</div><div class="oc-mw"><button type="button" class="oc-ib" data-oc-menu="1" aria-label="Меню" aria-expanded="' +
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
      '</span><span class="oc-work-tag">работа агента</span><div class="oc-text">' +
      escLink(row.text) +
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
      escLink(row.text) +
      '</span><span class="oc-sys-time">' +
      esc(formatTime(row.created_at)) +
      "</span></div>"
    );
  }

  function groupSystemHtml(m) {
    return (
      '<div class="oc-sys oc-sys-group" data-testid="oc-group-system" data-msg-id="' +
      esc(String(m.id)) +
      '"><span class="oc-sys-text">' +
      escLink(m.text) +
      '</span><span class="oc-sys-time">' +
      esc(formatTime(m.created_at)) +
      "</span></div>"
    );
  }

  function msgHtml(m) {
    if (isGroupView() && m.message_kind === "system") return groupSystemHtml(m);
    var mine = Boolean(m.mine);
    var isAgent = m.author_kind === "agent";
    var icon = isAgent ? "bot" : "user";
    var showWho = isGroupView() ? !mine : !mine;
    var who =
      showWho && !isAgent
        ? '<span class="oc-from">' +
          esc(m.author_name || "Сотрудник") +
          (m.author_role_label && !isGroupView() ? " · " + esc(m.author_role_label) : "") +
          "</span>"
        : showWho && isAgent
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
      '<div class="oc-text">' +
      escLink(m.text) +
      '</div></div><div class="oc-foot"><span class="oc-time">' +
      esc(formatTime(m.created_at)) +
      "</span>" +
      logic.messageCopyButtonHtml(logic.copyKeyForMessage(m.id), st.copyFeedback, Date.now(), ico) +
      "</div></div></div>"
    );
  }

  function chatLogHtml() {
    var msgs = (st.chat && st.chat.messages) || [];
    if (isGroupView()) {
      if (!msgs.length) {
        var gHint = logic.groupChatEmptyHint();
        return (
          '<div class="oc-blank" data-testid="oc-group-empty">' +
          ico("users") +
          "<strong>" +
          esc(gHint.title) +
          "</strong><span>" +
          esc(gHint.sub) +
          "</span></div>"
        );
      }
      return msgs.map(msgHtml).join("");
    }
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
    if (isGroupView()) return logic.groupInputHint();
    if (isDmView()) return logic.dmInputHint();
    var agent = (st.chat && st.chat.responder && st.chat.responder.title) || "агент этапа";
    return "Сообщение увидят все участники. Отвечает " + agent + ". Файлы прикладывайте в задачу Битрикс24.";
  }

  function readOnlyBannerText() {
    var th = st.chat && st.chat.thread;
    if (isGroupView() && th && th.read_only) return logic.groupReadOnlyBanner();
    if (isForeignDmView() || (th && th.read_only && !isGroupView())) {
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
    if (st.orphanDraft) {
      return (
        '<div class="oc-foot-wrap" data-testid="oc-orphan-draft">' +
        footErrHtml() +
        '<p class="oc-hint">' +
        esc(st.routeWarn || "Группа недоступна.") +
        " Текст сохранён — скопируйте, если нужно.</p>" +
        '<div class="oc-orphan"><textarea readonly rows="2">' +
        esc(st.orphanDraft) +
        '</textarea><div class="oc-orphan-acts"><button type="button" class="oc-copy-orphan" data-oc-copy-orphan="1" aria-label="Копировать">' +
        ico("copy") +
        'Копировать</button><button type="button" data-oc-dismiss-orphan="1">Закрыть</button></div></div></div>'
      );
    }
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
      '</p><form class="oc-form" data-oc-send="1"><textarea id="oc-in" rows="1" maxlength="4000" placeholder="' +
      esc(isGroupView() ? "Сообщение группе" : "Сообщение…") +
      '">' +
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
    var testId = "oc-common-chat";
    if (isGroupView()) testId = "oc-group-chat";
    else if (isDmView()) testId = "oc-dm-chat";
    return (
      '<section class="oc-chat' +
      (chatHasFeedFilter() ? " has-feed-filter" : "") +
      (isDmView() ? " is-dm" : "") +
      (isGroupView() ? " is-group" : "") +
      '" data-testid="' +
      testId +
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

  function candidateAgentRow(a, state) {
    var locked = Boolean(state.locked);
    var on = Boolean(state.checked);
    var badge = logic.agentBadgeLabel(a);
    return (
      '<label class="oc-ck' +
      (on ? " on" : "") +
      (locked ? " is-lock" : "") +
      '"><input type="checkbox"' +
      (on ? " checked" : "") +
      (locked ? " disabled" : "") +
      ' data-oc-pick-agent="' +
      esc(a.code) +
      '" /><span class="oc-ava oc-ava-sm">' +
      ico("bot") +
      '</span><span class="oc-ckn"><strong>' +
      esc(a.title || a.code) +
      "</strong>" +
      (badge ? '<span class="oc-tag">' + esc(badge) + "</span>" : "") +
      (state.note ? '<span class="oc-tag oc-tag-dim">' + esc(state.note) + "</span>" : "") +
      '</span><span class="oc-box" aria-hidden="true">' +
      (locked ? ico("lock") : ico("check")) +
      "</span></label>"
    );
  }

  function candidateUserRow(u, state) {
    var locked = Boolean(state.locked);
    var on = Boolean(state.checked);
    var badge = logic.userBadgeLabel(u);
    return (
      '<label class="oc-ck' +
      (on ? " on" : "") +
      (locked ? " is-lock" : "") +
      '"><input type="checkbox"' +
      (on ? " checked" : "") +
      (locked ? " disabled" : "") +
      ' data-oc-pick-user="' +
      esc(u.user_id) +
      '" /><span class="oc-ava oc-ava-sm">' +
      ico("user") +
      '</span><span class="oc-ckn"><strong>' +
      esc(u.full_name) +
      "</strong>" +
      (badge ? '<span class="oc-tag">' + esc(badge) + "</span>" : "") +
      '</span><span class="oc-box" aria-hidden="true">' +
      (locked ? ico("lock") : ico("check")) +
      "</span></label>"
    );
  }

  function modalIntro(mode) {
    if (mode === "edit") return "Кого добавите, тот увидит всю историю группы.";
    if (mode === "convert") {
      var title = (st.modal && st.modal.agentTitle) || "агентом";
      return "Переписка с агентом «" + title + "» станет группой. Все, кого добавите, увидят историю.";
    }
    var no = (st.claim && st.claim.claim_no) || "—";
    return "Группа внутри рекламации №" + no + ". Отметьте, с кем обсудить: агентов и сотрудников.";
  }

  function modalSubmitLabel(mode) {
    if (mode === "convert") return "Добавить";
    if (mode === "edit") return "Сохранить";
    return "Создать";
  }

  function modalCandidateLists() {
    var cands = st.candidates || { agents: [], users: [] };
    var agents = (cands.agents || []).slice();
    var users = (cands.users || []).slice();
    var m = st.modal;
    if (m && m.mode === "edit") {
      var th = st.chat && st.chat.thread;
      (th && th.members ? th.members : []).forEach(function (mem) {
        if (mem.kind === "agent") {
          if (!agents.some(function (a) {
            return a.code === mem.code;
          })) {
            agents.push({ code: mem.code, title: mem.title || mem.code });
          }
        } else if (mem.kind === "human" && mem.user_id && mem.user_id !== meUserId) {
          if (!users.some(function (u) {
            return u.user_id === mem.user_id;
          })) {
            users.push({ user_id: mem.user_id, full_name: mem.title || "Сотрудник", role_label: "" });
          }
        }
      });
    }
    users = users.filter(function (u) {
      return u.user_id !== meUserId;
    });
    return { agents: agents, users: users };
  }

  function modalHtml() {
    var m = st.modal;
    if (!m) return "";
    var lists = modalCandidateLists();
    var agents = lists.agents
      .map(function (a) {
        var locked = m.lockedAgents && m.lockedAgents[a.code];
        var checked = locked || (m.agents && m.agents[a.code]);
        var note = m.mode === "convert" && a.code === m.fromAgent ? "эта переписка" : "";
        return candidateAgentRow(a, { locked: locked, checked: checked, note: note });
      })
      .join("");
    var users = lists.users
      .map(function (u) {
        var locked = m.lockedUsers && m.lockedUsers[u.user_id];
        var checked = locked || (m.users && m.users[u.user_id]);
        return candidateUserRow(u, { locked: locked, checked: checked });
      })
      .join("");
    var pickBlock =
      st.candidatesErr && st.candidatesReady
        ? '<p class="oc-err" role="alert">' +
          esc(st.candidatesErr) +
          '</p><button type="button" class="primary" data-oc-retry-candidates="1">Повторить</button>'
        : !st.candidatesReady
          ? '<p class="oc-note">Загрузка…</p>'
          : '<div class="oc-fg"><span>Агенты</span><div class="oc-cks" data-testid="oc-modal-agents">' +
            agents +
            '</div></div><div class="oc-fg"><span>Сотрудники</span><div class="oc-cks" data-testid="oc-modal-users">' +
            users +
            "</div></div>";
    return (
      '<div class="oc-modal" data-oc-modal-shade="1" data-testid="oc-group-modal"><div class="oc-win" role="dialog" aria-modal="true" aria-labelledby="oc-modal-title" tabindex="-1" data-oc-modal-win="1">' +
      '<div class="oc-wh"><h3 id="oc-modal-title">' +
      esc(m.mode === "edit" ? "Состав группы" : m.mode === "convert" ? "Добавить в переписку" : "Новая группа") +
      '</h3><button type="button" class="oc-ib" data-oc-modal-close="1" aria-label="Закрыть">' +
      ico("x") +
      "</button></div>" +
      '<div class="oc-win-body"><p class="oc-note">' +
      esc(modalIntro(m.mode)) +
      "</p>" +
      '<div class="oc-f" data-oc-modal-form="1">' +
      '<label class="oc-fg"><span>Название (можно не писать)</span><input id="oc-g-title" type="text" maxlength="40" value="' +
      esc(m.title || "") +
      '" placeholder="Например: Эксперт и склад" /></label>' +
      pickBlock +
      "</div></div>" +
      (st.modalErr ? '<p class="oc-err oc-modal-foot-err" role="alert">' + esc(st.modalErr) + "</p>" : "") +
      '<div class="oc-acts"><button type="button" data-oc-modal-close="1"' +
      (st.modalBusy ? " disabled" : "") +
      '>Отмена</button><button type="button" class="primary" data-oc-modal-save="1"' +
      (st.modalBusy || !st.candidatesReady || (st.candidatesErr && st.candidatesReady) ? " disabled" : "") +
      ">" +
      esc(modalSubmitLabel(m.mode)) +
      "</button></div></div></div>"
    );
  }

  function membersSheetHtml() {
    var sheet = st.membersSheet;
    if (!sheet) return "";
    if (sheet.kind === "common") {
      var cm = st.commonMembers || { agents: [], users: [], can_edit: false };
      var rows =
        (cm.agents || [])
          .map(function (a) {
            var lock = !a.removable;
            return (
              '<div class="oc-mem"><span class="oc-ava oc-ava-sm">' +
              ico("bot") +
              '</span><span class="oc-mem-t"><strong>' +
              esc(a.title) +
              "</strong>" +
              (a.leads_stage ? '<span class="oc-tag">ведёт этап</span>' : "") +
              (lock ? '<span class="oc-tag">авто</span>' : "") +
              "</span>" +
              (cm.can_edit && a.removable
                ? '<button type="button" class="oc-mem-rm" data-oc-rm-common-agent="' +
                  esc(a.code) +
                  '"' +
                  (st.membersPatchBusy ? " disabled" : "") +
                  ">Убрать</button>"
                : lock
                  ? '<span class="oc-lock" aria-hidden="true">' +
                    ico("lock") +
                    "</span>"
                  : "") +
              "</div>"
            );
          })
          .join("") +
        (cm.users || [])
          .map(function (u) {
            var lock = !u.removable;
            return (
              '<div class="oc-mem"><span class="oc-ava oc-ava-sm">' +
              ico("user") +
              '</span><span class="oc-mem-t"><strong>' +
              esc(u.full_name) +
              '</strong><span class="oc-tag">' +
              esc(u.role_label || "") +
              "</span>" +
              (lock ? '<span class="oc-tag">авто</span>' : "") +
              "</span>" +
              (cm.can_edit && u.removable
                ? '<button type="button" class="oc-mem-rm" data-oc-rm-common-user="' +
                  esc(u.user_id) +
                  '"' +
                  (st.membersPatchBusy ? " disabled" : "") +
                  ">Убрать</button>"
                : lock
                  ? '<span class="oc-lock" aria-hidden="true">' +
                    ico("lock") +
                    "</span>"
                  : "") +
              "</div>"
            );
          })
          .join("");
      var existingA = {};
      var existingU = {};
      (cm.agents || []).forEach(function (a) {
        existingA[a.code] = true;
      });
      (cm.users || []).forEach(function (u) {
        existingU[u.user_id] = true;
      });
      var addAgents = (st.candidates && st.candidates.agents) || [];
      var addUsers = (st.candidates && st.candidates.users) || [];
      var addAgentsBlock =
        cm.can_edit
          ? '<div class="oc-fg"><span>Добавить агента</span><div class="oc-add-agents">' +
            addAgents
              .filter(function (a) {
                return !existingA[a.code];
              })
              .map(function (a) {
                return (
                  '<button type="button" class="oc-plus" data-oc-add-common-agent="' +
                  esc(a.code) +
                  '"' +
                  (st.membersPatchBusy ? " disabled" : "") +
                  ">" +
                  ico("plus") +
                  esc(a.title || a.code) +
                  "</button>"
                );
              })
              .join("") +
            "</div></div>"
          : "";
      var addUsersBlock =
        cm.can_edit
          ? '<div class="oc-fg"><span>Добавить сотрудника</span><div class="oc-add-agents">' +
            addUsers
              .filter(function (u) {
                return !existingU[u.user_id];
              })
              .map(function (u) {
                return (
                  '<button type="button" class="oc-plus" data-oc-add-common-user="' +
                  esc(u.user_id) +
                  '"' +
                  (st.membersPatchBusy ? " disabled" : "") +
                  ">" +
                  ico("plus") +
                  esc(u.full_name || u.user_id) +
                  (logic.userBadgeLabel(u) ? " · " + esc(logic.userBadgeLabel(u)) : "") +
                  "</button>"
                );
              })
              .join("") +
            "</div></div>"
          : "";
      var addBlock = "";
      if (cm.can_edit) {
        if (!st.candidatesReady && !st.candidatesErr) addBlock = '<p class="oc-note">Загрузка…</p>';
        else if (st.candidatesErr && st.candidatesReady) {
          addBlock =
            '<p class="oc-err" role="alert">' +
            esc(st.candidatesErr) +
            '</p><button type="button" class="primary" data-oc-retry-candidates="1">Повторить</button>';
        } else addBlock = addAgentsBlock + addUsersBlock;
      }
      return (
        '<div class="oc-modal" data-oc-modal-shade="1" data-testid="oc-common-members-modal"><div class="oc-win" role="dialog" aria-modal="true" tabindex="-1" data-oc-modal-win="1">' +
        '<div class="oc-wh"><h3>Участники рекламации</h3><button type="button" class="oc-ib" data-oc-members-close="1" aria-label="Закрыть">' +
        ico("x") +
        "</button></div>" +
        '<div class="oc-win-body"><p class="oc-note">Агенты цепочки подключаются сами, когда рекламация переходит на их этап. Убрать можно только тех, кого добавили вручную.</p>' +
        (st.membersLoadErr && !rows
          ? '<p class="oc-err" role="alert">' +
            esc(st.membersLoadErr) +
            '</p><button type="button" class="primary" data-oc-retry-members-load="1">Повторить</button>'
          : "") +
        (st.membersLoading && !rows ? '<p class="oc-note">Загрузка…</p>' : "") +
        (st.membersPatchErr ? '<p class="oc-err" role="alert">' + esc(st.membersPatchErr) + "</p>" : "") +
        '<div class="oc-mem-rows">' +
        rows +
        "</div>" +
        addBlock +
        "</div>" +
        '<div class="oc-acts"><button type="button" class="primary" data-oc-members-close="1"' +
        (st.membersPatchBusy ? " disabled" : "") +
        ">Закрыть</button></div></div></div>"
      );
    }
    var th = st.chat && st.chat.thread;
    var mems = (th && th.members) || [];
    var body = mems
      .map(function (m) {
        var icon = m.kind === "agent" ? "bot" : "user";
        return (
          '<div class="oc-mem"><span class="oc-ava oc-ava-sm">' +
          ico(icon) +
          '</span><span class="oc-mem-t"><strong>' +
          esc(m.title) +
          "</strong>" +
          (m.is_creator ? '<span class="oc-tag">создатель</span>' : "") +
          "</span></div>"
        );
      })
      .join("");
    return (
      '<div class="oc-modal" data-oc-modal-shade="1" data-testid="oc-group-members-modal"><div class="oc-win" role="dialog" aria-modal="true" tabindex="-1" data-oc-modal-win="1">' +
      '<div class="oc-wh"><h3>Состав группы</h3><button type="button" class="oc-ib" data-oc-members-close="1" aria-label="Закрыть">' +
      ico("x") +
      "</button></div>" +
      '<div class="oc-win-body"><div class="oc-mem-rows">' +
      body +
      '</div></div><div class="oc-acts"><button type="button" class="primary" data-oc-members-close="1">Закрыть</button></div></div></div>'
    );
  }

  function deleteDialogHtml() {
    var d = st.deleteDlg;
    if (!d) return "";
    return (
      '<div class="oc-modal" data-oc-modal-shade="1" data-testid="oc-delete-group-modal"><div class="oc-win" role="dialog" aria-modal="true" tabindex="-1" data-oc-modal-win="1">' +
      '<div class="oc-wh"><h3>Удалить группу «' +
      esc(d.title) +
      '»?</h3></div>' +
      '<div class="oc-win-body"><p class="oc-note">Переписка этой группы исчезнет. Общая группа и личные переписки с агентами останутся.</p>' +
      (st.modalErr ? '<p class="oc-err" role="alert">' + esc(st.modalErr) + "</p>" : "") +
      "</div>" +
      '<div class="oc-acts"><button type="button" data-oc-delete-cancel="1">Отмена</button><button type="button" class="oc-danger" data-oc-delete-yes="1"' +
      (st.modalBusy ? " disabled" : "") +
      ">Удалить</button></div></div></div>"
    );
  }

  function overlaysHtml() {
    return pickerHtml() + modalHtml() + membersSheetHtml() + deleteDialogHtml();
  }

  function modalFingerprint() {
    var m = st.modal;
    if (!m) return "";
    return (
      m.mode +
      "|" +
      String(m.threadId || "") +
      "|" +
      String(m.title || "") +
      "|" +
      Object.keys(m.agents || {})
        .sort()
        .join(",") +
      "|" +
      Object.keys(m.users || {})
        .sort()
        .join(",") +
      "|" +
      String(st.modalBusy) +
      "|" +
      st.modalErr
    );
  }

  function overlayFocusPick(host, ae) {
    if (!(host instanceof HTMLElement)) return "win";
    if (!(ae instanceof HTMLElement) || !host.contains(ae)) return "win";
    if (ae.matches("[data-oc-modal-win]")) return "win";
    if (ae.matches("[data-oc-modal-close]")) return "close";
    if (ae.matches("[data-oc-modal-save]")) return "save";
    if (ae.matches("[data-oc-members-close]")) return "members-close";
    if (ae.matches("[data-oc-delete-cancel]")) return "delete-cancel";
    if (ae.matches("[data-oc-delete-yes]")) return "delete-yes";
    if (ae.matches("[data-oc-retry-candidates]")) return "retry-candidates";
    if (ae.matches("[data-oc-retry-members-load]")) return "retry-members";
    if (ae.matches("[data-oc-pick-agent]")) return "a:" + ae.getAttribute("data-oc-pick-agent");
    if (ae.matches("[data-oc-pick-user]")) return "u:" + ae.getAttribute("data-oc-pick-user");
    if (ae.matches("[data-oc-add-common-agent]")) return "add-a:" + ae.getAttribute("data-oc-add-common-agent");
    if (ae.matches("[data-oc-add-common-user]")) return "add-u:" + ae.getAttribute("data-oc-add-common-user");
    if (ae.matches("[data-oc-rm-common-agent]")) return "rm-a:" + ae.getAttribute("data-oc-rm-common-agent");
    if (ae.matches("[data-oc-rm-common-user]")) return "rm-u:" + ae.getAttribute("data-oc-rm-common-user");
    if (ae.id) return "#" + ae.id;
    return "win";
  }

  function resolveOverlayFocusTarget(host, pick) {
    if (!(host instanceof HTMLElement) || !pick) return null;
    var tgt = null;
    if (pick === "win") tgt = host.querySelector("[data-oc-modal-win]");
    else if (pick === "close") tgt = host.querySelector("[data-oc-modal-close]");
    else if (pick === "save") tgt = host.querySelector("[data-oc-modal-save]");
    else if (pick === "members-close") tgt = host.querySelector("[data-oc-members-close]");
    else if (pick === "delete-cancel") tgt = host.querySelector("[data-oc-delete-cancel]");
    else if (pick === "delete-yes") tgt = host.querySelector("[data-oc-delete-yes]");
    else if (pick === "retry-candidates") tgt = host.querySelector("[data-oc-retry-candidates]");
    else if (pick === "retry-members") tgt = host.querySelector("[data-oc-retry-members-load]");
    else if (pick.indexOf("a:") === 0) tgt = host.querySelector('[data-oc-pick-agent="' + pick.slice(2) + '"]');
    else if (pick.indexOf("u:") === 0) tgt = host.querySelector('[data-oc-pick-user="' + pick.slice(2) + '"]');
    else if (pick.indexOf("add-a:") === 0) tgt = host.querySelector('[data-oc-add-common-agent="' + pick.slice(6) + '"]');
    else if (pick.indexOf("add-u:") === 0) tgt = host.querySelector('[data-oc-add-common-user="' + pick.slice(6) + '"]');
    else if (pick.indexOf("rm-a:") === 0) tgt = host.querySelector('[data-oc-rm-common-agent="' + pick.slice(5) + '"]');
    else if (pick.indexOf("rm-u:") === 0) tgt = host.querySelector('[data-oc-rm-common-user="' + pick.slice(5) + '"]');
    else if (pick.indexOf("#") === 0) tgt = host.querySelector(pick);
    if (tgt instanceof HTMLElement) return tgt;
  }

  function ensureFocusInsideOverlay(host) {
    if (!(host instanceof HTMLElement)) return;
    var ae = document.activeElement;
    if (ae instanceof HTMLElement && host.contains(ae)) return;
    var win = host.querySelector("[data-oc-modal-win]");
    if (win instanceof HTMLElement) {
      try {
        win.focus();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  function restoreOverlayFocus(host, snap) {
    if (!(host instanceof HTMLElement) || !snap) return;
    var pick = snap.focusPick || "win";
    var tgt = resolveOverlayFocusTarget(host, pick);
    if (tgt instanceof HTMLElement) {
      try {
        tgt.focus();
      } catch (_e) {
        /* ignore */
      }
    }
    ensureFocusInsideOverlay(host);
  }

  function captureModalUi() {
    var snap = { title: "", agents: {}, users: {}, focusPick: "win" };
    var host = document.getElementById("oc-overlay-host");
    var m = st.modal;
    if (host) snap.focusPick = overlayFocusPick(host, document.activeElement);
    if (!m) return snap;
    snap.title = m.title;
    snap.agents = Object.assign({}, m.agents);
    snap.users = Object.assign({}, m.users);
    if (!host) return snap;
    var ti = host.querySelector("#oc-g-title");
    if (ti instanceof HTMLInputElement) {
      snap.title = ti.value;
      snap.titleSel = [ti.selectionStart, ti.selectionEnd];
    }
    host.querySelectorAll("[data-oc-pick-agent]").forEach(function (inp) {
      if (!(inp instanceof HTMLInputElement)) return;
      var code = inp.getAttribute("data-oc-pick-agent");
      if (code && !inp.disabled) snap.agents[code] = inp.checked;
    });
    host.querySelectorAll("[data-oc-pick-user]").forEach(function (inp) {
      if (!(inp instanceof HTMLInputElement)) return;
      var uid = inp.getAttribute("data-oc-pick-user");
      if (uid && !inp.disabled) snap.users[uid] = inp.checked;
    });
    m.agents = snap.agents;
    m.users = snap.users;
    m.title = snap.title;
    snap.focusPick = overlayFocusPick(host, document.activeElement);
    return snap;
  }

  function restoreModalUi(snap) {
    if (!snap) return;
    if (st.modal) {
      st.modal.title = snap.title;
      st.modal.agents = snap.agents;
      st.modal.users = snap.users;
    }
    var host = document.getElementById("oc-overlay-host");
    if (!host) return;
    if (snap.scroll) {
      var sa = host.querySelector('[data-testid="oc-modal-agents"]');
      var su = host.querySelector('[data-testid="oc-modal-users"]');
      if (sa instanceof HTMLElement) sa.scrollTop = snap.scroll.agents;
      if (su instanceof HTMLElement) su.scrollTop = snap.scroll.users;
    }
    var ti2 = host.querySelector("#oc-g-title");
    if (ti2 instanceof HTMLInputElement && snap.title != null) {
      ti2.value = String(snap.title);
      if (snap.titleSel && snap.titleSel.length === 2) {
        try {
          ti2.setSelectionRange(snap.titleSel[0], snap.titleSel[1]);
        } catch (_e) {
          /* ignore */
        }
      }
    }
  }

  function overlayFocusables(win) {
    return Array.prototype.slice
      .call(
        win.querySelectorAll(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      )
      .filter(function (el) {
        return el instanceof HTMLElement && el.offsetParent !== null;
      });
  }

  function bindOverlayFocusTrap(host) {
    var win = host.querySelector("[data-oc-modal-win]");
    if (!(win instanceof HTMLElement) || win.dataset.ocTrap === "1") return;
    win.dataset.ocTrap = "1";
    win.addEventListener("keydown", function (ev) {
      if (ev.key !== "Tab") return;
      var items = overlayFocusables(win);
      if (!items.length) return;
      var first = items[0];
      var last = items[items.length - 1];
      var active = document.activeElement;
      if (active === win) {
        ev.preventDefault();
        (ev.shiftKey ? last : first).focus();
        return;
      }
      if (ev.shiftKey) {
        if (active === first || !win.contains(active)) {
          ev.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        ev.preventDefault();
        first.focus();
      }
    });
  }

  function paintOverlays(preserveFocus) {
    var host = document.getElementById("oc-overlay-host");
    if (!host) {
      host = document.createElement("div");
      host.id = "oc-overlay-host";
      rootEl.appendChild(host);
    }
    var snap = preserveFocus ? captureModalUi() : null;
    if (snap) {
      var hostPrev = document.getElementById("oc-overlay-host");
      snap.scroll = { agents: 0, users: 0 };
      if (hostPrev) {
        var sa0 = hostPrev.querySelector('[data-testid="oc-modal-agents"]');
        var su0 = hostPrev.querySelector('[data-testid="oc-modal-users"]');
        if (sa0 instanceof HTMLElement) snap.scroll.agents = sa0.scrollTop;
        if (su0 instanceof HTMLElement) snap.scroll.users = su0.scrollTop;
      }
    }
    host.innerHTML = overlaysHtml();
    st.modalFp = modalFingerprint();
    if (snap) restoreModalUi(snap);
    bindOverlayFocusTrap(host);
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: host });
    if (st.modal || st.membersSheet || st.deleteDlg) {
      if (snap) restoreOverlayFocus(host, snap);
      else {
        var win0 = host.querySelector("[data-oc-modal-win]");
        if (win0 instanceof HTMLElement) win0.focus();
      }
    }
  }

  function rememberModalOpener(trigger) {
    st.modalReturnFocus = trigger instanceof HTMLElement ? trigger : null;
    st.modalReturnFocusSel = "";
    if (!(trigger instanceof HTMLElement)) return;
    var tid = trigger.getAttribute("data-testid");
    if (tid) st.modalReturnFocusSel = '[data-testid="' + tid + '"]';
    else if (trigger.matches("[data-oc-menu]")) st.modalReturnFocusSel = "header.oc-top [data-oc-menu]";
    else if (trigger.hasAttribute("data-oc-open-common-members")) {
      st.modalReturnFocusSel = '[data-testid="oc-common-members-btn"]';
    }
  }

  function resolveModalOpener(fallback) {
    var opener = fallback;
    if (!(opener instanceof HTMLElement) || !document.contains(opener)) {
      if (st.modalReturnFocusSel) {
        var q = document.querySelector(st.modalReturnFocusSel);
        if (q instanceof HTMLElement) opener = q;
      }
    }
    return opener instanceof HTMLElement && document.contains(opener) ? opener : null;
  }

  function closeModalUi() {
    nextOverlayEpoch();
    var opener = resolveModalOpener(st.modalReturnFocus);
    st.modal = null;
    st.modalErr = "";
    st.modalBusy = false;
    st.modalFp = "";
    st.membersSheet = null;
    st.membersPatchErr = "";
    st.membersPatchBusy = false;
    st.membersFocusKey = "";
    st.deleteDlg = null;
    paintOverlays(false);
    var focusOpener = resolveModalOpener(opener);
    if (!st.focusAfterOverlay && focusOpener) {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          focusOpener.focus();
        });
      });
    } else {
      focusAfterOverlayClose();
    }
    st.modalReturnFocus = null;
    st.modalReturnFocusSel = "";
    st.focusAfterOverlay = "";
  }

  function loadCandidates() {
    if (!st.claimId) return Promise.resolve();
    st.candidatesReady = false;
    st.candidatesErr = "";
    return api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(st.claimId) + "/chat/candidates")
      .then(function (r) {
        st.candidatesReady = true;
        if (r.response.ok && r.data) {
          st.candidates = r.data;
          st.candidatesErr = "";
        } else {
          st.candidates = { agents: [], users: [] };
          st.candidatesErr =
            api.extractErrorMessage(r.data, "") || (r.data && r.data.message) || "Не удалось загрузить список.";
        }
      })
      .catch(function () {
        st.candidatesReady = true;
        st.candidates = { agents: [], users: [] };
        st.candidatesErr = "Не удалось загрузить список.";
      });
  }

  function membersFocusAfterPatch(body) {
    if (!body) return;
    var addA = body.add_agent_codes;
    var remA = body.remove_agent_codes;
    var addU = body.add_user_ids;
    var remU = body.remove_user_ids;
    if (addA && addA.length === 1) st.membersFocusKey = '[data-oc-rm-common-agent="' + addA[0] + '"]';
    else if (remA && remA.length === 1) st.membersFocusKey = '[data-oc-add-common-agent="' + remA[0] + '"]';
    else if (addU && addU.length === 1) st.membersFocusKey = '[data-oc-rm-common-user="' + addU[0] + '"]';
    else if (remU && remU.length === 1) st.membersFocusKey = '[data-oc-add-common-user="' + remU[0] + '"]';
  }

  function patchCommonMembers(body) {
    if (!st.claimId || st.membersPatchBusy) return Promise.resolve();
    membersFocusAfterPatch(body);
    st.membersPatchBusy = true;
    st.membersPatchErr = "";
    paintOverlays(true);
    var claimId = st.claimId;
    return api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/members", {
        method: "PATCH",
        body: body,
      })
      .then(function (r) {
        st.membersPatchBusy = false;
        if (!r.response.ok) {
          st.membersPatchErr =
            api.extractErrorMessage(r.data, "") || (r.data && r.data.message) || "Не удалось изменить состав.";
          paintOverlays(true);
          focusMembersInSheet();
          return;
        }
        st.membersPatchErr = "";
        st.renderedCommonMembersFp = "";
        return loadCommonMembers()
          .then(function () {
            return loadThreads(claimId);
          })
          .then(function () {
            st.renderedCommonMembersFp = commonMembersFingerprint();
            paintOverlays(true);
            paintBackground();
            focusMembersInSheet();
            if (st.route.kind === "common") return loadChat(0, claimId);
          });
      })
      .catch(function () {
        st.membersPatchBusy = false;
        st.membersPatchErr = "Не удалось изменить состав.";
        paintOverlays(true);
        focusMembersInSheet();
      });
  }

  function loadCommonMembers() {
    if (!st.claimId) return Promise.resolve();
    st.membersLoading = true;
    return api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(st.claimId) + "/chat/members")
      .then(function (r) {
        if (r.response.ok && r.data) {
          st.commonMembers = r.data;
          st.membersLoadErr = "";
        } else {
          st.membersLoadErr =
            api.extractErrorMessage(r.data, "") || (r.data && r.data.message) || "Не удалось загрузить участников.";
        }
      })
      .catch(function () {
        st.membersLoadErr = "Не удалось загрузить участников.";
      })
      .then(function () {
        st.membersLoading = false;
      });
  }

  function openCreateGroupModal(trigger) {
    if (!canWriteInClaim()) return;
    rememberModalOpener(trigger);
    st.modal = {
      mode: "create",
      title: "",
      agents: {},
      users: {},
      lockedAgents: {},
      lockedUsers: {},
    };
    st.modalErr = "";
    var epoch = nextOverlayEpoch();
    paintOverlays(false);
    loadCandidates().then(function () {
      refreshOverlayIfCurrent(epoch);
    });
  }

  function openConvertModal(trigger) {
    if (!ownsCurrentDm()) return;
    var th = st.chat && st.chat.thread;
    var agent = (th && th.agent_code) || st.route.agent;
    var title = (th && th.agent_title) || agent;
    rememberModalOpener(trigger);
    var locked = {};
    if (agent) locked[agent] = true;
    var agents = {};
    if (agent) agents[agent] = true;
    st.modal = {
      mode: "convert",
      fromAgent: agent,
      agentTitle: title,
      title: "",
      agents: agents,
      users: {},
      lockedAgents: locked,
      lockedUsers: {},
    };
    st.modalErr = "";
    var epoch = nextOverlayEpoch();
    paintOverlays(false);
    loadCandidates().then(function () {
      refreshOverlayIfCurrent(epoch);
    });
  }

  function openEditGroupModal(trigger) {
    var th = st.chat && st.chat.thread;
    if (!th || !th.can_edit) return;
    rememberModalOpener(trigger);
    var lockedU = {};
    var pickA = {};
    var pickU = {};
    var initialA = {};
    var initialU = {};
    (th.members || []).forEach(function (m) {
      if (m.kind === "agent") {
        pickA[m.code] = true;
        initialA[m.code] = true;
      } else if (m.kind === "human") {
        initialU[m.user_id] = true;
        if (m.user_id !== meUserId) pickU[m.user_id] = true;
        if (m.is_creator) lockedU[m.user_id] = true;
      }
    });
    st.modal = {
      mode: "edit",
      threadId: th.id,
      title: th.title || "",
      agents: pickA,
      users: pickU,
      initialAgents: initialA,
      initialUsers: initialU,
      lockedAgents: {},
      lockedUsers: lockedU,
    };
    st.modalErr = "";
    var epoch = nextOverlayEpoch();
    paintOverlays(false);
    loadCandidates().then(function () {
      refreshOverlayIfCurrent(epoch);
    });
  }

  function collectModalSelection() {
    captureModalUi();
    var m = st.modal;
    if (!m) return { agent_codes: [], user_ids: [], title: "" };
    if (m.mode === "edit") {
      var addA = [];
      var remA = [];
      var addU = [];
      var remU = [];
      var initA = m.initialAgents || {};
      var initU = m.initialUsers || {};
      Object.keys(m.agents || {}).forEach(function (k) {
        var on = Boolean(m.agents[k]);
        if (on && !initA[k]) addA.push(k);
        if (!on && initA[k]) remA.push(k);
      });
      Object.keys(m.users || {}).forEach(function (k) {
        if (m.lockedUsers && m.lockedUsers[k]) return;
        var on = Boolean(m.users[k]);
        if (on && !initU[k]) addU.push(k);
        if (!on && initU[k]) remU.push(k);
      });
      Object.keys(initU).forEach(function (k) {
        if (m.lockedUsers && m.lockedUsers[k] && !m.users[k]) m.users[k] = true;
      });
      return {
        title: String(m.title || "").trim(),
        add_agent_codes: addA,
        remove_agent_codes: remA,
        add_user_ids: addU,
        remove_user_ids: remU,
      };
    }
    var agent_codes = Object.keys(m.agents || {}).filter(function (k) {
      return m.agents[k];
    });
    var user_ids = Object.keys(m.users || {}).filter(function (k) {
      return m.users[k];
    });
    if (m.mode === "convert" && m.fromAgent) {
      agent_codes = agent_codes.filter(function (c) {
        return c !== m.fromAgent;
      });
      user_ids = user_ids.filter(function (id) {
        return id !== meUserId;
      });
    }
    if (m.mode === "create") {
      user_ids = user_ids.filter(function (id) {
        return id !== meUserId;
      });
    }
    return { agent_codes: agent_codes, user_ids: user_ids, title: String(m.title || "").trim() };
  }

  function saveGroupModal() {
    if (!st.modal || st.modalBusy || !st.claimId) return;
    var m = st.modal;
    var sel = collectModalSelection();
    var prevTitle = (st.chat && st.chat.thread && st.chat.thread.title) || "";
    var empty =
      m.mode === "edit"
        ? !sel.add_agent_codes.length &&
          !sel.remove_agent_codes.length &&
          !sel.add_user_ids.length &&
          !sel.remove_user_ids.length &&
          sel.title === prevTitle
        : m.mode === "convert"
          ? !sel.agent_codes.length && !sel.user_ids.length
          : !sel.agent_codes.length && !sel.user_ids.length;
    if (empty) {
      st.modalErr = m.mode === "edit" ? "Измените состав или название." : logic.modalSelectionError(m.mode);
      paintOverlays(true);
      return;
    }
    st.modalBusy = true;
    st.modalErr = "";
    var busySnap = captureModalUi();
    if (busySnap) busySnap.focusPick = "save";
    paintOverlays(true);
    restoreModalUi(busySnap);
    var claimId = st.claimId;
    var req;
    if (m.mode === "edit") {
      req = api.apiRequest(
        "/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/groups/" + encodeURIComponent(String(m.threadId)),
        {
          method: "PATCH",
          body: {
            title: sel.title,
            add_agent_codes: sel.add_agent_codes,
            remove_agent_codes: sel.remove_agent_codes,
            add_user_ids: sel.add_user_ids,
            remove_user_ids: sel.remove_user_ids,
          },
        },
      );
    } else if (m.mode === "convert") {
      var bodyConv = {
        from_agent: m.fromAgent,
        agent_codes: sel.agent_codes,
        user_ids: sel.user_ids,
        title: sel.title,
      };
      req = api.apiRequest("/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/groups", {
        method: "POST",
        body: bodyConv,
      });
    } else {
      req = api.apiRequest("/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/groups", {
        method: "POST",
        body: { title: sel.title, agent_codes: sel.agent_codes, user_ids: sel.user_ids },
      });
    }
    req
      .then(function (r) {
        st.modalBusy = false;
        if (!r.response.ok) {
          st.modalErr =
            api.extractErrorMessage(r.data, "") ||
            (r.data && r.data.message) ||
            "Не удалось сохранить.";
          paintOverlays(true);
          focusModalSaveButton();
          return;
        }
        var threadId = Number(r.data && r.data.thread_id);
        st.modal = null;
        st.modalFp = "";
        paintOverlays(false);
        return loadThreads(claimId).then(function () {
          if (threadId > 0) {
            return openRoute({ kind: "foreign", thread_id: threadId }, { replaceUrl: true });
          }
          return loadChat(0, claimId);
        }).then(function () {
          paintBackground();
          scrollLogToBottom();
        });
      })
      .catch(function () {
        st.modalBusy = false;
        st.modalErr = "Не удалось сохранить.";
        paintOverlays(true);
        focusModalSaveButton();
      });
  }

  function openMembersSheet(kind, trigger) {
    rememberModalOpener(trigger);
    st.membersPatchErr = "";
    st.membersLoadErr = "";
    if (kind === "common") {
      st.membersSheet = { kind: "common" };
      var epoch = nextOverlayEpoch();
      paintOverlays(false);
      return Promise.all([loadCommonMembers(), loadCandidates()]).then(function () {
        refreshOverlayIfCurrent(epoch);
        st.renderedCommonMembersFp = commonMembersFingerprint();
        paintBackground();
      });
    }
    st.membersSheet = { kind: "group" };
    paintOverlays(false);
  }

  function confirmDeleteGroup() {
    var th = st.chat && st.chat.thread;
    if (!th || !th.can_delete) return;
    st.deleteDlg = { threadId: th.id, title: th.title || "Группа" };
    st.modalErr = "";
    st.menu = false;
    st.focusAfterOverlay = "header.oc-top [data-oc-menu]";
    paintBackground();
    paintOverlays(false);
  }

  function deleteGroupNow() {
    var d = st.deleteDlg;
    if (!d || st.modalBusy || !st.claimId) return;
    st.modalBusy = true;
    paintOverlays(true);
    var claimId = st.claimId;
    api
      .apiRequest(
        "/api/ork/claims/" + encodeURIComponent(claimId) + "/chat/groups/" + encodeURIComponent(String(d.threadId)),
        { method: "DELETE" },
      )
      .then(function (r) {
        st.modalBusy = false;
        if (!r.response.ok) {
          st.modalErr =
            api.extractErrorMessage(r.data, "") ||
            (r.data && r.data.message) ||
            "Не удалось удалить.";
          paintOverlays(true);
          return;
        }
        st.deleteDlg = null;
        paintOverlays(false);
        return loadThreads(claimId).then(function () {
          return openRoute({ kind: "common" }, { replaceUrl: true, pane: wide() ? "chat" : "list" });
        });
      })
      .catch(function () {
        st.modalBusy = false;
        st.modalErr = "Не удалось удалить.";
        paintOverlays(true);
      });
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
    if (Boolean(st.orphanDraft) !== Boolean(st.renderedOrphanDraft)) return true;
    if ((st.routeWarn || "") !== (st.renderedRouteWarn || "")) return true;
    var metaFp = chatMetaFp();
    if (metaFp !== st.renderedChatMetaFp) return true;
    return false;
  }

  function replaceFoot(chatSection) {
    var prevTa = document.getElementById("oc-in");
    var hadFocus = prevTa instanceof HTMLTextAreaElement && document.activeElement === prevTa;
    var selStart = hadFocus ? prevTa.selectionStart : 0;
    var selEnd = hadFocus ? prevTa.selectionEnd : 0;
    if (prevTa instanceof HTMLTextAreaElement) st.draft = prevTa.value;
    var footWrap = chatSection.querySelector(".oc-foot-wrap");
    var tmp = document.createElement("div");
    tmp.innerHTML = footHtml();
    var nextFoot = tmp.firstElementChild;
    if (footWrap && nextFoot) footWrap.replaceWith(nextFoot);
    else if (!footWrap && nextFoot) chatSection.appendChild(nextFoot);
    if (hadFocus) {
      var nextTa = document.getElementById("oc-in");
      if (nextTa instanceof HTMLTextAreaElement) {
        nextTa.focus();
        try {
          nextTa.setSelectionRange(selStart, selEnd);
        } catch (_e) {
          /* ignore */
        }
      }
    }
    st.footMode = footModeNow();
    st.renderedFootClaimId = st.claimId;
    st.renderedChatMetaFp = chatMetaFp();
    st.renderedSendErr = st.sendErr;
    st.renderedLoadErr = st.loadErr;
    st.renderedOrphanDraft = st.orphanDraft;
    st.renderedRouteWarn = st.routeWarn;
    grow();
  }

  function syncFootExtras(chatSection) {
    var errEl = chatSection.querySelector(".oc-err");
    var errText = st.sendErr || st.loadErr;
    if (!st.orphanDraft) errText = errText || st.routeErr || st.routeWarn;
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
    paintOverlays(false);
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
      '</div><div id="oc-overlay-host"></div>';
    if (!rootEl.dataset.orkTextLinkBound) {
      rootEl.dataset.orkTextLinkBound = "1";
      rootEl.addEventListener("click", function (ev) {
        var a = ev.target && ev.target.closest && ev.target.closest("a.ork-text-link");
        if (a) ev.stopPropagation();
      });
    }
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
    paintOverlays(false);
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
    positionHeaderMenu();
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
          st.threads = { agents: [], foreign_dms: [], groups: [] };
          return;
        }
        var data = r.data || {};
        st.threads = {
          agents: Array.isArray(data.agents) ? data.agents : [],
          foreign_dms: Array.isArray(data.foreign_dms) ? data.foreign_dms : [],
          groups: Array.isArray(data.groups) ? data.groups : [],
        };
      });
  }

  function loadChat(afterId, forClaimId, routeAtStart) {
    var claimId = forClaimId || st.claimId;
    if (!claimId) return Promise.resolve();
    var seq = st.chatLoadSeq;
    var route = routeAtStart || st.route;
    var after = afterId != null ? afterId : 0;
  var wantFullTail = after === 0;
    return fetchChatPage(claimId, route, after).then(function (r) {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      var routeStill = logic.chatRouteKey(route) === logic.chatRouteKey(st.route);
      if (
        (r.response.status === 404 || r.response.status === 422) &&
        route.kind !== "common" &&
        routeStill
      ) {
        var wasGroup = false;
        if (logic.isThreadRoute(route)) {
          var gl = (st.threads && st.threads.groups) || [];
          wasGroup = gl.some(function (g) {
            return Number(g.thread_id) === Number(route.thread_id);
          });
          if (st.chat && st.chat.thread && st.chat.thread.kind === "group") wasGroup = true;
        }
        saveDraftFromUi();
        if (wasGroup && st.draft) {
          st.orphanDraft = st.draft;
          st.orphanDraftKey = logic.draftStoreKey(claimId, route);
          st.drafts[st.orphanDraftKey] = st.draft;
        }
        if (wasGroup) {
          st.routeWarn = "Группа недоступна.";
          st.routeErr = "";
        } else {
          st.routeWarn = "";
          st.routeErr = api.extractErrorMessage(r.data, "") || "Переписка не найдена";
        }
        st.route = { kind: "common" };
        st.draft = st.drafts[logic.draftStoreKey(claimId, st.route)] || "";
        st.renderedRouteKey = "";
        pushUrl(true);
        if (!wide()) st.pane = "chat";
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
      if (after > 0 && prev.length) {
        data.messages = mergeMessageLists(prev, data.messages || []);
      }
      var tailPromise;
      if (wantFullTail && (data.messages || []).length >= 500) {
        tailPromise = chaseMainChatTail(claimId, route, data.messages || [], data, seq);
      } else {
        tailPromise = Promise.resolve({ messages: data.messages || [], data: data });
      }
      return tailPromise.then(function (packed) {
        if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
        if (logic.chatRouteKey(route) !== logic.chatRouteKey(st.route)) return;
        data = packed.data || data;
        data.messages = packed.messages || data.messages || [];
        st.chat = data;
        if (route.kind === "common") {
          applyCommonFromMainChat(data);
          return loadCommonMembers().then(function () {
            st.renderedCommonMembersFp = commonMembersFingerprint();
          });
        }
      });
    });
  }

  function openRoute(nextRoute, opts) {
    opts = opts || {};
    if (!st.claimId) return Promise.resolve();
    saveDraftFromUi();
    clearOrphanDraft();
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
    if (opts.pane) st.pane = opts.pane;
    else if (!wide()) st.pane = "chat";
    st.scrollPinned = true;
    paintBackground();
    return loadChat(0, st.claimId, st.route)
      .then(function () {
        if (seq !== st.chatLoadSeq) return;
        return syncCommonSideQuiet(st.claimId);
      })
      .then(function () {
        if (seq !== st.chatLoadSeq) return;
        if (st.route.kind !== "common") return loadCommonMembers();
      })
      .then(function () {
        if (seq !== st.chatLoadSeq) return;
        st.renderedCommonMembersFp = commonMembersFingerprint();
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
      return loadThreads(st.claimId)
        .then(function () {
          return loadChat(0, st.claimId, st.route);
        })
        .then(function () {
          return syncCommonSideQuiet(st.claimId);
        })
        .then(function () {
          if (st.route.kind !== "common") return loadCommonMembers();
        })
        .then(function () {
          st.renderedCommonMembersFp = commonMembersFingerprint();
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
    clearOrphanDraft();
    st.pickerOpen = false;
    paintPicker();
    st.chatLoadSeq += 1;
    st.threadsLoadSeq += 1;
    st.claimId = id;
    st.claim = it;
    st.chat = null;
    st.threads = null;
    st.commonNavPreview = null;
    st.writeInClaim = null;
    st.commonMembers = null;
    st.commonSide = { lastMsgId: 0, messages: [] };
    st.renderedCommonMembersFp = "";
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
    return loadThreads(id)
      .then(function () {
        if (tSeq !== st.threadsLoadSeq) return;
        return loadChat(0, id, st.route);
      })
      .then(function () {
        if (tSeq !== st.threadsLoadSeq) return;
        return syncCommonSideQuiet(id);
      })
      .then(function () {
        if (tSeq !== st.threadsLoadSeq) return;
        if (st.route.kind !== "common") return loadCommonMembers();
      })
      .then(function () {
        if (tSeq !== st.threadsLoadSeq) return;
        st.renderedCommonMembersFp = commonMembersFingerprint();
      st.claimSwitching = false;
      if (seq !== st.chatLoadSeq) {
        paint(true);
        return;
      }
      paintBackground();
    });
  }

  function poll() {
    if (document.hidden || st.sending || !st.claimId || st.pickerOpen || modalOpen()) return;
    var seq = st.chatLoadSeq;
    var tSeq = st.threadsLoadSeq;
    var claimId = st.claimId;
    var msgs = (st.chat && st.chat.messages) || [];
    var after = msgs.length ? msgs[msgs.length - 1].id : 0;
    var prevFp = feedFpFromChat();
    var prevThreadsFp = logic.threadsFingerprint(st.threads);
    var sidePromise = st.route.kind === "common" ? Promise.resolve() : syncCommonSideQuiet(claimId);
    Promise.all([loadThreads(claimId), loadChat(after, claimId, st.route), sidePromise]).then(function () {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      var nextFp = feedFpFromChat();
      var msgChanged = nextFp !== prevFp;
      var metaFp = chatMetaFp();
      var metaChanged = metaFp !== st.renderedChatMetaFp;
      var threadsChanged = logic.threadsFingerprint(st.threads) !== prevThreadsFp;
      var memFp = commonMembersFingerprint();
      var membersChanged = memFp !== st.renderedCommonMembersFp;
      if (membersChanged) st.renderedCommonMembersFp = memFp;
      var navFp = navFingerprint();
      var navChanged = navFp !== st.renderedNavFp;
      var errChanged =
        st.sendErr !== st.renderedSendErr ||
        st.routeErr !== st.renderedRouteErr ||
        st.loadErr !== st.renderedLoadErr;
      if (!msgChanged && !metaChanged && !errChanged && !threadsChanged && !membersChanged && !navChanged && !st.copyFeedback) return;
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
    var modalShade = t.closest("[data-oc-modal-shade]");
    if (modalShade && modalShade === t) {
      if (st.deleteDlg) {
        st.deleteDlg = null;
        paintOverlays(false);
        return;
      }
      if (st.membersSheet) {
        closeModalUi();
        return;
      }
      if (st.modal) {
        closeModalUi();
        return;
      }
    }
    if (t.closest("[data-oc-modal-close]") || t.closest("[data-oc-members-close]") || t.closest("[data-oc-delete-cancel]")) {
      closeModalUi();
      return;
    }
    if (t.closest("[data-oc-modal-save]")) {
      saveGroupModal();
      return;
    }
    if (t.closest("[data-oc-delete-yes]")) {
      deleteGroupNow();
      return;
    }
    if (t.closest("[data-oc-open-create-group]")) {
      openCreateGroupModal(t.closest("[data-oc-open-create-group]"));
      return;
    }
    if (t.closest("[data-oc-open-common-members]")) {
      openMembersSheet("common", t.closest("[data-oc-open-common-members]"));
      return;
    }
    if (t.closest("[data-oc-group-members]")) {
      var gbtn = t.closest("[data-oc-group-members]");
      var gth = st.chat && st.chat.thread;
      if (gth && gth.can_edit) openEditGroupModal(gbtn);
      else openMembersSheet("group", gbtn);
      return;
    }
    if (t.closest("[data-oc-convert-dm]") || t.closest("[data-oc-edit-group]")) {
      st.menu = false;
      st.focusAfterOverlay = "header.oc-top [data-oc-menu]";
      paintBackground();
      if (t.closest("[data-oc-edit-group]")) openEditGroupModal(t.closest("[data-oc-edit-group]"));
      else openConvertModal(t.closest("[data-oc-convert-dm]"));
      return;
    }
    if (t.closest("[data-oc-retry-candidates]")) {
      var candEpoch = nextOverlayEpoch();
      loadCandidates().then(function () {
        refreshOverlayIfCurrent(candEpoch);
      });
      return;
    }
    if (t.closest("[data-oc-retry-members-load]")) {
      st.membersLoadErr = "";
      var memEpoch = nextOverlayEpoch();
      loadCommonMembers().then(function () {
        refreshOverlayIfCurrent(memEpoch);
        st.renderedCommonMembersFp = commonMembersFingerprint();
        paintBackground();
      });
      return;
    }
    if (t.closest("[data-oc-dismiss-orphan]")) {
      clearOrphanDraft();
      paintBackground();
      return;
    }
    if (t.closest("[data-oc-delete-group]")) {
      st.focusAfterOverlay = "header.oc-top [data-oc-menu]";
      confirmDeleteGroup();
      return;
    }
    if (t.closest("[data-oc-copy-orphan]")) {
      if (st.orphanDraft) {
        copyMessageText(st.orphanDraft, function () {});
      }
      return;
    }
    var addCA = t.closest("[data-oc-add-common-agent]");
    if (addCA) {
      var ac = addCA.getAttribute("data-oc-add-common-agent");
      if (ac && st.claimId) {
        st.membersFocusKey = '[data-oc-add-common-agent="' + ac + '"]';
        patchCommonMembers({ add_agent_codes: [ac] });
      }
      return;
    }
    var addCU = t.closest("[data-oc-add-common-user]");
    if (addCU) {
      var uid = addCU.getAttribute("data-oc-add-common-user");
      if (uid && st.claimId) {
        st.membersFocusKey = '[data-oc-add-common-user="' + uid + '"]';
        patchCommonMembers({ add_user_ids: [uid] });
      }
      return;
    }
    var rmA = t.closest("[data-oc-rm-common-agent]");
    if (rmA) {
      var code = rmA.getAttribute("data-oc-rm-common-agent");
      if (code && st.claimId) {
        st.membersFocusKey = '[data-oc-rm-common-agent="' + code + '"]';
        patchCommonMembers({ remove_agent_codes: [code] });
      }
      return;
    }
    var rmU = t.closest("[data-oc-rm-common-user]");
    if (rmU) {
      var uidRm = rmU.getAttribute("data-oc-rm-common-user");
      if (uidRm && st.claimId) {
        st.membersFocusKey = '[data-oc-rm-common-user="' + uidRm + '"]';
        patchCommonMembers({ remove_user_ids: [uidRm] });
      }
      return;
    }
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
      clearOrphanDraft();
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
      if (code) {
        clearOrphanDraft();
        openRoute({ kind: "dm", agent: code });
      }
      return;
    }
    var groupRow = t.closest("[data-oc-group-thread]");
    if (groupRow) {
      var gid = Number(groupRow.getAttribute("data-oc-group-thread"));
      if (Number.isFinite(gid) && gid > 0) {
        clearOrphanDraft();
        openRoute({ kind: "foreign", thread_id: Math.floor(gid) });
      }
      return;
    }
    var foreignRow = t.closest("[data-oc-foreign-thread]");
    if (foreignRow) {
      var tid = Number(foreignRow.getAttribute("data-oc-foreign-thread"));
      if (Number.isFinite(tid) && tid > 0) {
        clearOrphanDraft();
        openRoute({ kind: "foreign", thread_id: Math.floor(tid) });
      }
      return;
    }
    if (t.closest('[data-oc-thread="common"]')) {
      clearOrphanDraft();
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
    if (st.modal && t instanceof HTMLInputElement && t.matches("[data-oc-pick-agent]")) {
      var ac = t.getAttribute("data-oc-pick-agent");
      if (ac && !t.disabled) {
        if (!st.modal.agents) st.modal.agents = {};
        st.modal.agents[ac] = t.checked;
        var labA = t.closest(".oc-ck");
        if (labA) labA.classList.toggle("on", t.checked);
      }
    }
    if (st.modal && t instanceof HTMLInputElement && t.matches("[data-oc-pick-user]")) {
      var uid = t.getAttribute("data-oc-pick-user");
      if (uid && !t.disabled) {
        if (!st.modal.users) st.modal.users = {};
        st.modal.users[uid] = t.checked;
        var labU = t.closest(".oc-ck");
        if (labU) labU.classList.toggle("on", t.checked);
      }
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

  function onDocKey(ev) {
    if (ev.key !== "Escape") return;
    if (st.modal || st.membersSheet || st.deleteDlg) {
      if (st.deleteDlg) {
        st.deleteDlg = null;
        paintOverlays(false);
        focusAfterOverlayClose();
      } else {
        closeModalUi();
      }
      ev.preventDefault();
      return;
    }
    if (st.menu) {
      st.menu = false;
      paintBackground();
      ev.preventDefault();
    }
  }
  document.addEventListener("keydown", onDocKey);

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
    loadChat(0, st.claimId, st.route)
      .then(function () {
        if (seq !== st.chatLoadSeq) return;
        return syncCommonSideQuiet(st.claimId);
      })
      .then(function () {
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
      meUserId = String((r.data.user && r.data.user.id) || r.data.user_id || r.data.id || "");
      rootEl.classList.remove("clients-hidden");
      bootstrap().then(function () {
        if (!pollTimer) pollTimer = setInterval(poll, 12000);
      });
    });
  });
})();