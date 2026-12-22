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
    pickerItems: [],
    pane: "list",
    pickerOpen: false,
    pickerQ: "",
    draft: "",
    menu: false,
    err: "",
    loading: false,
    sending: false,
    copyFeedback: null,
    scrollPinned: true,
    logScrollTop: 0,
    chatLoadSeq: 0,
    renderedMsgFp: "",
    footMode: "",
    renderedFootClaimId: "",
    renderedChatMetaFp: "",
    renderedErr: "",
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

  function formatTime(iso) {
    return logic.formatFeedTime(iso);
  }

  function parseUrl() {
    return new URL(window.location.href).searchParams.get("claim") || "";
  }

  function pushUrl(replace) {
    var u = new URL(window.location.href);
    if (st.claimId) u.searchParams.set("claim", st.claimId);
    else u.searchParams.delete("claim");
    var path = u.pathname + (u.search ? u.search : "");
    if (replace) window.history.replaceState({ ocClaim: st.claimId }, "", path);
    else window.history.pushState({ ocClaim: st.claimId }, "", path);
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
    var msgs = (st.chat && st.chat.messages) || [];
    for (var i = msgs.length - 1; i >= 0; i -= 1) {
      var m = msgs[i];
      return { text: logic.previewLine(m.author_name, m.text), at: m.created_at };
    }
    if (st.claim && st.claim.last_message_text) {
      return {
        text: logic.previewLine(st.claim.last_message_author, st.claim.last_message_text),
        at: st.claim.last_message_at,
      };
    }
    return { text: "Сообщений пока нет", at: null };
  }

  function rowHtml(title, icon, prev, at, active) {
    return (
      '<button type="button" class="oc-row' +
      (active ? " is-sel" : "") +
      '" data-oc-thread="common">' +
      '<span class="oc-ava">' +
      ico(icon) +
      "</span>" +
      '<span class="oc-rt"><strong>' +
      esc(title) +
      '</strong><span class="oc-time">' +
      esc(formatTime(at)) +
      "</span></span>" +
      '<span class="oc-rb"><span class="oc-prev">' +
      esc(prev) +
      "</span></span></button>"
    );
  }

  function navHtml() {
    if (!st.claim && !st.loading) {
      return '<aside class="oc-nav"><div class="oc-scroll"><p class="oc-none">Рекламаций пока нет</p></div></aside>';
    }
    var prev = lastPreviewFromChat();
    return (
      '<aside class="oc-nav"><div class="oc-scroll" id="oc-scroll">' +
      '<button type="button" class="oc-claim-pick" data-oc-open-picker="1">' +
      ico("chevron-down") +
      "<span>" +
      esc(claimPickLabel()) +
      "</span></button>" +
      '<div class="oc-sec"><h3>Группы</h3></div><div class="oc-rows">' +
      rowHtml("Общая группа", "users", prev.text, prev.at, true) +
      "</div></div></aside>"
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

  function chatTopHtml() {
    return (
      '<header class="oc-top">' +
      '<button type="button" class="oc-ib oc-back" data-oc-back="1" aria-label="Назад">' +
      ico("arrow-left") +
      "</button>" +
      '<span class="oc-ava">' +
      ico("users") +
      "</span>" +
      '<div class="oc-tt"><strong>Общая группа</strong><span class="oc-sub">' +
      esc(headerSub()) +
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
      '<div class="oc-text">' +
      esc(m.text) +
      '</div></div><div class="oc-foot"><span class="oc-time">' +
      esc(formatTime(m.created_at)) +
      "</span>" +
      logic.messageCopyButtonHtml(m.id, st.copyFeedback, Date.now(), ico) +
      "</div></div></div>"
    );
  }

  function chatLogHtml() {
    var msgs = (st.chat && st.chat.messages) || [];
    if (!msgs.length) {
      return (
        '<div class="oc-blank">' +
        ico("users") +
        "<strong>Сообщений пока нет</strong><span>Напишите участникам общей группы.</span></div>"
      );
    }
    return msgs.map(msgHtml).join("");
  }

  function inputHint() {
    var agent = (st.chat && st.chat.responder && st.chat.responder.title) || "агент этапа";
    return "Сообщение увидят все участники. Отвечает " + agent + ". Файлы прикладывайте в задачу Битрикс24.";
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
        (st.err ? '<p class="oc-err" role="alert">' + esc(st.err) + "</p>" : "") +
        '<div class="oc-readonly" data-testid="oc-readonly">' +
        esc(logic.readOnlyBanner(st.chat && st.chat.cannot_write_reason)) +
        "</div></div>"
      );
    }
    return (
      '<div class="oc-foot-wrap">' +
      (st.err ? '<p class="oc-err" role="alert">' + esc(st.err) + "</p>" : "") +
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
      '<section class="oc-chat">' +
      chatTopHtml() +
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
    if (footModeNow() !== st.footMode) return true;
    var metaFp = logic.chatMetaFingerprint(st.chat);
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
    st.renderedChatMetaFp = logic.chatMetaFingerprint(st.chat);
    st.renderedErr = st.err;
    grow();
  }

  function syncFootExtras(chatSection) {
    var errEl = chatSection.querySelector(".oc-err");
    if (st.err) {
      if (!errEl) {
        var fw = chatSection.querySelector(".oc-foot-wrap");
        if (fw) {
          var e = document.createElement("p");
          e.className = "oc-err";
          e.setAttribute("role", "alert");
          e.textContent = st.err;
          fw.insertBefore(e, fw.firstChild);
        }
      } else errEl.textContent = st.err;
    } else if (errEl) errEl.remove();
    st.renderedErr = st.err;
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
    st.renderedChatMetaFp = logic.chatMetaFingerprint(st.chat);
    st.renderedErr = st.err;
    st.renderedMsgFp = logic.messagesFingerprint(st.chat && st.chat.messages);
    document.body.classList.add("oc-screen");
    syncLayout();
    paintPicker();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: rootEl });
    fit();
    var lg = document.getElementById("oc-log");
    if (lg) {
      if (st.scrollPinned || full) lg.scrollTop = lg.scrollHeight;
      else lg.scrollTop = st.logScrollTop;
    }
    grow();
  }

  function paintBackground() {
    var shellEl = document.getElementById("oc-shell");
    if (!shellEl) {
      paint(true);
      return;
    }
    syncLayout();
    shellEl.className = "oc-shell is-" + st.pane;

    var navWrap = document.createElement("div");
    navWrap.innerHTML = navHtml();
    var nextNav = navWrap.firstElementChild;
    var curNav = shellEl.querySelector("aside.oc-nav");
    if (nextNav && curNav) curNav.replaceWith(nextNav);

    var chat = shellEl.querySelector("section.oc-chat");
    if (!chat || !st.claim) {
      if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: shellEl });
      fit();
      return;
    }

    var topWrap = document.createElement("div");
    topWrap.innerHTML = chatTopHtml();
    var nextTop = topWrap.firstElementChild;
    var curTop = chat.querySelector("header.oc-top");
    if (nextTop && curTop) curTop.replaceWith(nextTop);

    var fp = logic.messagesFingerprint(st.chat && st.chat.messages);
    var lg = document.getElementById("oc-log");
    if (lg && fp !== st.renderedMsgFp) {
      captureScroll();
      var atBottom = st.scrollPinned;
      var prevTop = st.logScrollTop;
      lg.innerHTML = chatLogHtml();
      st.renderedMsgFp = fp;
      if (atBottom) lg.scrollTop = lg.scrollHeight;
      else lg.scrollTop = prevTop;
    } else if (lg && st.copyFeedback) {
      syncCopyButtons(lg);
    }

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

  function loadChat(afterId, forClaimId) {
    var claimId = forClaimId || st.claimId;
    if (!claimId) return Promise.resolve();
    var seq = st.chatLoadSeq;
    var path =
      "/api/ork/claims/" +
      encodeURIComponent(claimId) +
      "/chat?after_id=" +
      (afterId != null ? String(afterId) : "0");
    return api.apiRequest(path).then(function (r) {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      if (!r.response.ok) {
        st.err = (r.data && r.data.message) || "Не удалось загрузить переписку.";
        paintBackground();
        return;
      }
      st.err = "";
      var prev = claimId === st.claimId && st.chat && st.chat.messages ? st.chat.messages : [];
      var data = r.data || {};
      if (afterId > 0 && prev.length) {
        var merged = prev.slice();
        var seen = new Set(merged.map(function (m) {
          return m.id;
        }));
        (data.messages || []).forEach(function (m) {
          if (!seen.has(m.id)) merged.push(m);
        });
        data.messages = merged;
      }
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      st.chat = data;
    });
  }

  function bootstrap() {
    st.loading = true;
    paint(true);
    return loadPicker("").then(function () {
      var fromUrl = parseUrl();
      var pick =
        (fromUrl &&
          st.pickerItems.find(function (it) {
            return it.id === fromUrl;
          })) ||
        st.pickerItems[0];
      if (pick) {
        st.claimId = pick.id;
        st.claim = pick;
        st.pane = wide() ? "chat" : "list";
        pushUrl(true);
      }
      st.chatLoadSeq += 1;
      var seq = st.chatLoadSeq;
      return loadChat(0, st.claimId).then(function () {
        if (seq !== st.chatLoadSeq) return;
        st.loading = false;
        st.scrollPinned = true;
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
    st.pickerOpen = false;
    paintPicker();
    st.chatLoadSeq += 1;
    st.claimId = id;
    st.claim = it;
    st.chat = null;
    st.renderedMsgFp = "";
    st.renderedFootClaimId = "";
    st.renderedChatMetaFp = "";
    if (!opts.keepDraft) st.draft = "";
    st.err = "";
    st.sending = false;
    st.menu = false;
    st.pane = "chat";
    st.scrollPinned = true;
    if (!opts.skipUrl) {
      if (opts.replaceUrl) pushUrl(true);
      else if (!opts.fromHistory) pushUrl(false);
    }
    paintBackground();
    var seq = st.chatLoadSeq;
    return loadChat(0, id).then(function () {
      if (seq !== st.chatLoadSeq) return;
      paintBackground();
    });
  }

  function poll() {
    if (document.hidden || st.sending || !st.claimId || st.pickerOpen) return;
    var seq = st.chatLoadSeq;
    var claimId = st.claimId;
    var msgs = (st.chat && st.chat.messages) || [];
    var after = msgs.length ? msgs[msgs.length - 1].id : 0;
    var prevFp = logic.messagesFingerprint(msgs);
    loadChat(after, claimId).then(function () {
      if (seq !== st.chatLoadSeq || claimId !== st.claimId) return;
      var nextFp = logic.messagesFingerprint(st.chat && st.chat.messages);
      var msgChanged = nextFp !== prevFp;
      var metaFp = logic.chatMetaFingerprint(st.chat);
      var metaChanged = metaFp !== st.renderedChatMetaFp;
      var errChanged = st.err !== st.renderedErr;
      if (!msgChanged && !metaChanged && !errChanged && !st.copyFeedback) return;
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

  function onCopy(id) {
    var msgs = (st.chat && st.chat.messages) || [];
    var m = msgs.find(function (row) {
      return String(row.id) === String(id);
    });
    if (!m) return;
    copyMessageText(m.text, function (ok) {
      if (!ok) return;
      st.copyFeedback = logic.copyFeedbackAfterClick(id, Date.now());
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
    st.sending = true;
    st.err = "";
    syncSendDisabled();
    api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(claimId) + "/chat", {
        method: "POST",
        body: { text: text },
      })
      .then(function (r) {
        st.sending = false;
        if (claimId !== st.claimId || seq !== st.chatLoadSeq) return;
        if (!r.response.ok) {
          st.err = (r.data && r.data.message) || "Не удалось отправить сообщение.";
          paintBackground();
          return;
        }
        st.draft = "";
        st.scrollPinned = true;
        var ta = document.getElementById("oc-in");
        if (ta instanceof HTMLTextAreaElement) {
          ta.value = "";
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
        st.err = "Не удалось отправить сообщение.";
        paintBackground();
        var taErr = document.getElementById("oc-in");
        if (taErr instanceof HTMLTextAreaElement) taErr.focus();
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
    if (t.closest("[data-oc-do-send]")) {
      ev.preventDefault();
      sendMessage();
      return;
    }
    var cp = t.closest("[data-oc-msgcopy]");
    if (cp) onCopy(cp.getAttribute("data-oc-msgcopy") || "");
    if (t.closest("[data-oc-thread]") && !wide()) {
      st.pane = "chat";
      syncLayout();
      paintBackground();
    }
  });

  rootEl.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-oc-send]")) return;
    ev.preventDefault();
    sendMessage();
  });

  rootEl.addEventListener("input", function (ev) {
    var t = ev.target;
    if (t instanceof HTMLTextAreaElement && t.id === "oc-in") {
      st.draft = t.value;
      grow();
      syncSendDisabled();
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
    var id = parseUrl();
    if (id === st.claimId) return;
    if (!id) return;
    selectClaim(id, { fromHistory: true, skipUrl: true });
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