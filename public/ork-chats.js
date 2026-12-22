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
    if (!iso) return "";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  }

  function parseUrl() {
    var u = new URL(window.location.href);
    return u.searchParams.get("claim") || "";
  }

  function pushUrl(replace) {
    var u = new URL(window.location.href);
    if (st.claimId) u.searchParams.set("claim", st.claimId);
    else u.searchParams.delete("claim");
    var path = u.pathname + (u.search ? u.search : "");
    if (replace) window.history.replaceState({}, "", path);
    else window.history.pushState({}, "", path);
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
    var stage = st.claim.stage_title || st.claim.stage || "";
    var base = "Рекламация · №" + st.claim.claim_no + " · " + (st.claim.client_name || "клиент");
    if (stage) base += " · " + stage;
    return base;
  }

  function lastPreviewFromChat() {
    var msgs = (st.chat && st.chat.messages) || [];
    for (var i = msgs.length - 1; i >= 0; i -= 1) {
      var m = msgs[i];
      return {
        text: logic.previewLine(m.author_name, m.text),
        at: m.created_at,
      };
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
      return (
        '<aside class="oc-nav"><div class="oc-scroll"><p class="oc-none">Рекламаций пока нет</p></div></aside>'
      );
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
    return (
      "Сообщение увидят все участники. Отвечает " +
      agent +
      ". Файлы прикладывайте в задачу Битрикс24."
    );
  }

  function chatHtml() {
    if (!st.claim) {
      return (
        '<section class="oc-chat"><div class="oc-log"><div class="oc-blank">' +
        ico("clipboard-list") +
        "<strong>Рекламаций пока нет</strong></div></div></section>"
      );
    }
    var ro = st.chat && !st.chat.can_write;
    var roReason = st.chat && st.chat.cannot_write_reason;
    var foot = "";
    if (ro) {
      foot =
        '<motiondiv></motiondiv><div class="oc-readonly" data-testid="oc-readonly">' +
        esc(logic.readOnlyBanner(roReason)) +
        "</div>";
    } else {
      foot =
        '<p class="oc-hint">' +
        esc(inputHint()) +
        '</p><form class="oc-form" data-oc-send="1"><textarea id="oc-in" rows="1" maxlength="4000" placeholder="Сообщение…"' +
        (st.sending ? " disabled" : "") +
        ">" +
        esc(st.draft) +
        '</textarea><button type="button" class="oc-send" data-oc-do-send="1" aria-label="Отправить"' +
        (st.sending || !st.draft.trim() ? " disabled" : "") +
        ">" +
        ico("arrow-up") +
        "</button></form>";
    }
    foot = foot.replace("<motiondiv></motiondiv>", "");
    if (st.err) foot = '<p class="oc-err" role="alert">' + esc(st.err) + "</p>" + foot;
    return (
      '<section class="oc-chat">' +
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
      "</div></header>" +
      '<div class="oc-log" id="oc-log">' +
      chatLogHtml() +
      "</div>" +
      foot +
      "</section>"
    );
  }

  function pickerHtml() {
    if (!st.pickerOpen) return "";
    var items = st.pickerItems || [];
    var body = items.length
      ? items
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
          .join("")
      : '<p class="oc-none">Ничего не найдено</p>';
    return (
      '<div class="oc-picker" data-oc-picker-shade="1"><div class="oc-picker-win" role="dialog" aria-modal="true">' +
      '<header class="oc-picker-head"><button type="button" class="oc-ib" data-oc-picker-close="1" aria-label="Назад">' +
      ico("arrow-left") +
      '</button><h2>Рекламация</h2></header><div class="oc-picker-search"><input type="search" id="oc-picker-q" placeholder="Номер или клиент" value="' +
      esc(st.pickerQ) +
      '" autocomplete="off" /></div><div class="oc-picker-list">' +
      body +
      "</div></div></div>"
    );
  }

  function paint() {
    rootEl.innerHTML =
      '<div class="oc-shell is-' +
      st.pane +
      '" id="oc-shell">' +
      navHtml() +
      chatHtml() +
      "</div>" +
      pickerHtml();
    document.body.classList.add("oc-screen");
    syncLayout();
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ root: rootEl });
    fit();
    var lg = document.getElementById("oc-log");
    if (lg) {
      if (st.scrollPinned) lg.scrollTop = lg.scrollHeight;
      else lg.scrollTop = st.logScrollTop;
    }
    grow();
  }

  function grow() {
    var ta = document.getElementById("oc-in");
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(140, ta.scrollHeight) + "px";
  }

  function captureScroll() {
    var lg = document.getElementById("oc-log");
    if (!lg) return;
    st.logScrollTop = lg.scrollTop;
    st.scrollPinned = lg.scrollHeight - lg.scrollTop - lg.clientHeight < 48;
  }

  function loadPicker(q) {
    var qs = typeof q === "string" ? q : "";
    return api.apiRequest("/api/ork/chats?q=" + encodeURIComponent(qs)).then(function (r) {
      if (r.response.ok && r.data && Array.isArray(r.data.items)) st.pickerItems = r.data.items;
      else st.pickerItems = [];
    });
  }

  function loadChat(afterId) {
    if (!st.claimId) return Promise.resolve();
    var path =
      "/api/ork/claims/" +
      encodeURIComponent(st.claimId) +
      "/chat?after_id=" +
      (afterId != null ? String(afterId) : "0");
    return api.apiRequest(path).then(function (r) {
      if (!r.response.ok) {
        st.err = (r.data && r.data.message) || "Не удалось загрузить переписку.";
        return;
      }
      st.err = "";
      var prev = (st.chat && st.chat.messages) || [];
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
      st.chat = data;
    });
  }

  function bootstrap() {
    st.loading = true;
    paint();
    return loadPicker("").then(function () {
      var fromUrl = parseUrl();
      var pick =
        (fromUrl && st.pickerItems.find(function (it) {
          return it.id === fromUrl;
        })) ||
        st.pickerItems[0];
      if (pick) {
        st.claimId = pick.id;
        st.claim = pick;
        st.pane = wide() ? "chat" : "list";
        pushUrl(true);
      }
      return loadChat(0).then(function () {
        st.loading = false;
        st.scrollPinned = true;
        paint();
      });
    });
  }

  function selectClaim(id) {
    var it = st.pickerItems.find(function (row) {
      return row.id === id;
    });
    if (!it) return;
    st.claimId = id;
    st.claim = it;
    st.chat = null;
    st.draft = "";
    st.err = "";
    st.menu = false;
    st.pickerOpen = false;
    st.pane = "chat";
    st.scrollPinned = true;
    pushUrl(false);
    loadChat(0).then(function () {
      paint();
    });
  }

  function poll() {
    if (document.hidden || st.sending || !st.claimId || st.pickerOpen) return;
    captureScroll();
    var msgs = (st.chat && st.chat.messages) || [];
    var after = msgs.length ? msgs[msgs.length - 1].id : 0;
    loadChat(after).then(function () {
      paint();
    });
  }

  function copyMessageText(text, done) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard
        .writeText(text)
        .then(function () {
          done(true);
        })
        .catch(function () {
          done(false);
        });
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
      if (ok) {
        st.copyFeedback = logic.copyFeedbackAfterClick(id, Date.now());
        paint();
        setTimeout(function () {
          st.copyFeedback = null;
          paint();
        }, 2000);
      }
    });
  }

  function sendMessage() {
    if (st.sending || !st.claimId) return;
    var text = st.draft.trim();
    if (!text || !(st.chat && st.chat.can_write)) return;
    st.sending = true;
    st.err = "";
    paint();
    api
      .apiRequest("/api/ork/claims/" + encodeURIComponent(st.claimId) + "/chat", {
        method: "POST",
        body: { text: text },
      })
      .then(function (r) {
        st.sending = false;
        if (!r.response.ok) {
          st.err = (r.data && r.data.message) || "Не удалось отправить сообщение.";
          paint();
          return;
        }
        st.draft = "";
        st.scrollPinned = true;
        return loadChat(0).then(function () {
          paint();
        });
      })
      .catch(function () {
        st.sending = false;
        st.err = "Не удалось отправить сообщение.";
        paint();
      });
  }

  rootEl.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!(t instanceof Element)) return;
    if (t.closest("[data-oc-picker-shade]") && t.closest("[data-oc-picker-shade]") === t) {
      st.pickerOpen = false;
      paint();
      return;
    }
    var pickClose = t.closest("[data-oc-picker-close]");
    if (pickClose) {
      st.pickerOpen = false;
      paint();
      return;
    }
    var openPicker = t.closest("[data-oc-open-picker]");
    if (openPicker) {
      st.pickerQ = "";
      loadPicker("").then(function () {
        st.pickerOpen = true;
        paint();
        var inp = document.getElementById("oc-picker-q");
        if (inp) inp.focus();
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
      paint();
      return;
    }
    if (t.closest("[data-oc-menu]")) {
      st.menu = !st.menu;
      paint();
      return;
    }
    if (t.closest("[data-oc-open-claim]") && st.claim) {
      window.location.href = "/ork/claims/" + encodeURIComponent(st.claim.id);
      return;
    }
    if (t.closest("[data-oc-b24]") && st.claim && st.claim.b24_url) {
      window.open(st.claim.b24_url, "_blank", "noopener,noreferrer");
      st.menu = false;
      paint();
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
      paint();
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
      var btn = rootEl.querySelector(".oc-send");
      if (btn instanceof HTMLButtonElement) btn.disabled = st.sending || !st.draft.trim();
    }
    if (t instanceof HTMLInputElement && t.id === "oc-picker-q") {
      st.pickerQ = t.value;
      loadPicker(st.pickerQ).then(function () {
        var list = rootEl.querySelector(".oc-picker-list");
        if (list) {
          var html = st.pickerItems.length
            ? st.pickerItems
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
                .join("")
            : '<p class="oc-none">Ничего не найдено</p>';
          list.innerHTML = html;
        }
      });
    }
  });

  rootEl.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && st.pickerOpen) {
      st.pickerOpen = false;
      paint();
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
    if (id && id !== st.claimId) selectClaim(id);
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
})();