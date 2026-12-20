(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var appEl = document.getElementById("ac-app");
  var accessEl = document.getElementById("ac-access");
  if (!api || !shell || !appEl) return;

  var esc = shell.escapeHtml;
  var ORIGIN = window.location.origin;
  var pollTimer = null;

  var state = {
    rooms: [],
    agents: [],
    view: { kind: "room", code: "general" },
    messages: [],
    draft: "",
    composeError: "",
    mobile: "chat",
    tabScrollViewKey: "",
  };

  function jsonHeaders() {
    return { Origin: ORIGIN, "Content-Type": "application/json" };
  }

  function formatWhen(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function deliveryLabel(status) {
    if (status === "read") return "Прочитано";
    if (status === "delivered") return "Доставлено";
    return "В очереди: агент получит при подключении";
  }

  function currentRoom() {
    return state.view.kind === "room" ? state.rooms.find(function (r) { return r.code === state.view.code; }) : null;
  }

  function currentAgent() {
    return state.view.kind === "agent" ? state.agents.find(function (a) { return a.code === state.view.code; }) : null;
  }

  function renderTabs() {
    var tabs = document.getElementById("ac-room-tabs");
    if (!tabs) return;
    var html = state.rooms
      .map(function (room) {
        var active = state.view.kind === "room" && state.view.code === room.code;
        var unread = room.unread > 0 ? '<span class="ork-tab-count">' + room.unread + "</span>" : "";
        return (
          '<button type="button" class="ork-subtabs__btn' +
          (active ? " ork-subtabs__btn--active" : "") +
          '" data-ac-room="' +
          esc(room.code) +
          '" role="tab" aria-selected="' +
          (active ? "true" : "false") +
          '">' +
          esc(room.name) +
          unread +
          "</button>"
        );
      })
      .join("");
    if (state.view.kind === "agent") {
      var ag = currentAgent();
      if (ag) {
        html +=
          '<button type="button" class="ork-subtabs__btn ork-subtabs__btn--active" role="tab" aria-selected="true">' +
          esc(ag.name) +
          "</button>";
      }
    }
    tabs.innerHTML = html;
  }

  function currentViewKey() {
    return state.view.kind + ":" + state.view.code;
  }

  function scrollActiveChatTabHorizontally() {
    var row = document.querySelector(".agent-chat-tabs-row");
    var tabs = document.getElementById("ac-room-tabs");
    if (!row || !tabs) return;
    var active = tabs.querySelector(".ork-subtabs__btn--active");
    if (!active) return;
    var rowRect = row.getBoundingClientRect();
    var tabRect = active.getBoundingClientRect();
    if (tabRect.left < rowRect.left) {
      row.scrollLeft -= rowRect.left - tabRect.left;
    } else if (tabRect.right > rowRect.right) {
      row.scrollLeft += tabRect.right - rowRect.right;
    }
  }

  function maybeScrollActiveChatTab(force) {
    var key = currentViewKey();
    if (!force && key === state.tabScrollViewKey) return;
    state.tabScrollViewKey = key;
    requestAnimationFrame(scrollActiveChatTabHorizontally);
  }

  function renderContext() {
    var el = document.getElementById("ac-context");
    if (!el) return;
    if (state.view.kind === "room") {
      var room = currentRoom();
      if (!room) {
        el.textContent = "";
        return;
      }
      var members =
        room.members && room.members.length
          ? room.members.map(function (m) { return m.name; }).join(", ")
          : "В комнате нет агентов";
      el.innerHTML =
        "<strong>" +
        esc(room.name) +
        "</strong> — " +
        esc(room.note) +
        "<br />Состав: " +
        esc(members);
      return;
    }
    var agent = currentAgent();
    if (!agent) {
      el.textContent = "";
      return;
    }
    el.innerHTML =
      "Личные сообщения: <strong>" +
      esc(agent.name) +
      "</strong><br />Состояние связи: " +
      esc(agent.connection);
  }

  function renderFeed() {
    var feed = document.getElementById("ac-feed-panel");
    if (!feed) return;
    if (!state.messages.length) {
      var hint =
        state.view.kind === "agent"
          ? "Сообщений пока нет. Напишите агенту: текст получит только он."
          : "Сообщений пока нет. Напишите в комнату.";
      feed.innerHTML = '<p class="ork-empty">' + esc(hint) + "</p>";
      return;
    }
    feed.innerHTML = state.messages
      .map(function (m) {
        var isAdmin = m.author && m.author.kind === "admin";
        var cls = isAdmin ? "agent-chat-msg agent-chat-msg--self" : "agent-chat-msg agent-chat-msg--agent";
        if (m.needs_reply) cls += " agent-chat-msg--needs-reply";
        var who =
          isAdmin
            ? "Вы"
            : esc(m.author.name) + ' <span class="agent-chat-msg__agent-tag">агент</span>';
        var delivery =
          isAdmin && state.view.kind === "agent" && m.delivery_status
            ? '<div class="agent-chat-msg__delivery">' + esc(deliveryLabel(m.delivery_status)) + "</div>"
            : "";
        var tag = m.needs_reply ? '<span class="agent-chat-msg__tag">Нужен ответ</span>' : "";
        return (
          '<article class="' +
          cls +
          '">' +
          '<div class="agent-chat-msg__meta">' +
          who +
          " · " +
          formatWhen(m.created_at) +
          "</div>" +
          '<div class="agent-chat-msg__bubble">' +
          esc(m.text) +
          "</div>" +
          tag +
          delivery +
          "</article>"
        );
      })
      .join("");
    feed.scrollTop = feed.scrollHeight;
  }

  function renderAgents() {
    var list = document.getElementById("ac-agents");
    var countEl = document.getElementById("ac-agent-count");
    if (countEl) countEl.textContent = String(state.agents.length);
    if (!list) return;
    list.innerHTML = state.agents
      .map(function (a) {
        var selected = state.view.kind === "agent" && state.view.code === a.code;
        var unread = a.unread > 0 ? '<span class="ork-tab-count">' + a.unread + "</span>" : "";
        return (
          '<li><button type="button" class="agent-chat-agent-btn' +
          (selected ? " is-selected" : "") +
          '" data-ac-agent="' +
          esc(a.code) +
          '" aria-label="Написать агенту: ' +
          esc(a.name) +
          ", непрочитанных " +
          a.unread +
          '">' +
          '<div class="agent-chat-agent-btn__name">' +
          esc(a.name) +
          unread +
          "</div>" +
          '<div class="agent-chat-agent-btn__note">' +
          esc(a.role_note) +
          "</div>" +
          '<div class="agent-chat-agent-btn__row"><span>' +
          esc(a.connection) +
          "</span></div>" +
          "</button></li>"
        );
      })
      .join("");
  }

  function composeHasText() {
    var textarea = document.getElementById("ac-text");
    return Boolean(textarea && String(textarea.value || "").trim());
  }

  function renderComposeLabel() {
    var label = document.getElementById("ac-compose-label");
    var textarea = document.getElementById("ac-text");
    var sendBtn = document.getElementById("ac-send");
    if (textarea && document.activeElement !== textarea && state.draft !== textarea.value) {
      textarea.value = state.draft;
    }
    if (sendBtn) sendBtn.disabled = !composeHasText();
    if (!label) return;
    if (state.view.kind === "agent") {
      var ag = currentAgent();
      label.textContent = ag ? 'Сообщение агенту «' + ag.name + "»" : "Сообщение агенту";
    } else {
      var room = currentRoom();
      label.textContent = room ? 'Сообщение в комнату «' + room.name + "»" : "Сообщение в комнату";
    }
    var err = document.getElementById("ac-compose-error");
    if (err) {
      if (state.composeError) {
        err.textContent = state.composeError;
        err.classList.remove("clients-hidden");
      } else {
        err.textContent = "";
        err.classList.add("clients-hidden");
      }
    }
  }

  function applyMobilePaneUi() {
    document.querySelectorAll("[data-ac-mobile]").forEach(function (btn) {
      var pane = btn.getAttribute("data-ac-mobile") || "chat";
      var on = pane === state.mobile;
      btn.classList.toggle("ork-segment__btn--active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (appEl) {
      appEl.classList.remove("agent-chat-grid--mobile-chat", "agent-chat-grid--mobile-agents");
      appEl.classList.add(state.mobile === "chat" ? "agent-chat-grid--mobile-chat" : "agent-chat-grid--mobile-agents");
    }
  }

  function setMobilePane(mode) {
    state.mobile = mode === "agents" ? "agents" : "chat";
    applyMobilePaneUi();
  }

  function renderAll() {
    renderTabs();
    renderContext();
    renderFeed();
    renderAgents();
    renderComposeLabel();
    applyMobilePaneUi();
  }

  function messagesQuery() {
    if (state.view.kind === "room") return "/api/admin/agent-chat/messages?room=" + encodeURIComponent(state.view.code);
    return "/api/admin/agent-chat/messages?agent=" + encodeURIComponent(state.view.code);
  }

  function readBody() {
    if (!state.messages.length) return null;
    var last = state.messages[state.messages.length - 1];
    return { up_to_id: Number(last.id) };
  }

  function markRead() {
    var body = readBody();
    if (!body) return Promise.resolve();
    var payload =
      state.view.kind === "room"
        ? Object.assign({ room: state.view.code }, body)
        : Object.assign({ agent: state.view.code }, body);
    return api
      .apiRequest("/api/admin/agent-chat/read", { method: "POST", headers: jsonHeaders(), body: payload })
      .catch(function () {});
  }

  function loadMessages() {
    return api.apiRequest(messagesQuery()).then(function (r) {
      if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить сообщения."));
      state.messages = r.data.items || [];
      renderFeed();
      return markRead().then(refreshState);
    });
  }

  function refreshState() {
    return api.apiRequest("/api/admin/agent-chat/state").then(function (r) {
      if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось обновить состояние."));
      state.rooms = r.data.rooms || [];
      state.agents = r.data.agents || [];
      renderAll();
    });
  }

  function refresh() {
    return refreshState().then(loadMessages);
  }

  function setView(kind, code) {
    state.view = { kind: kind, code: code };
    state.composeError = "";
    return refresh().then(function () {
      maybeScrollActiveChatTab(true);
    });
  }

  function sendMessage(text) {
    var payload =
      state.view.kind === "room"
        ? { room: state.view.code, text: text }
        : { agent: state.view.code, text: text };
    return api
      .apiRequest("/api/admin/agent-chat/messages", { method: "POST", headers: jsonHeaders(), body: payload })
      .then(function (r) {
        if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось отправить сообщение."));
        state.draft = "";
        state.composeError = "";
        var ta = document.getElementById("ac-text");
        if (ta) ta.value = "";
        return refresh();
      })
      .then(function () {
        var ta = document.getElementById("ac-text");
        if (ta) ta.focus();
      });
  }

  function startPoll() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (document.hidden) return;
      refresh().catch(function () {});
    }, 12000);
  }

  document.getElementById("ac-room-tabs").addEventListener("click", function (ev) {
    var code = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-ac-room");
    if (code) setView("room", code).catch(function (err) { state.composeError = err.message; renderComposeLabel(); });
  });

  document.getElementById("ac-agents").addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest && ev.target.closest("[data-ac-agent]");
    if (!btn) return;
    var code = btn.getAttribute("data-ac-agent");
    setMobilePane("chat");
    setView("agent", code).catch(function (err) { state.composeError = err.message; renderComposeLabel(); });
  });

  document.querySelectorAll("[data-ac-mobile]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      setMobilePane(btn.getAttribute("data-ac-mobile") || "chat");
      renderAll();
    });
  });

  var compose = document.getElementById("ac-compose");
  var textarea = document.getElementById("ac-text");
  if (textarea) {
    textarea.addEventListener("input", function () {
      state.draft = textarea.value;
      renderComposeLabel();
    });
    textarea.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        compose.dispatchEvent(new Event("submit", { cancelable: true }));
      }
    });
  }

  if (compose) {
    compose.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var text = (textarea && textarea.value ? textarea.value : "").trim();
      if (!text) return;
      state.composeError = "";
      sendMessage(text).catch(function (err) {
        state.composeError = err.message || "Ошибка отправки";
        renderComposeLabel();
      });
    });
  }

  shell.ensureAuthenticated(function (user, reason) {
    if (reason === "forbidden" || !user) return;
    if (user.role !== "admin") {
      accessEl.textContent = "Недоступно для вашей роли";
      accessEl.classList.remove("clients-hidden");
      return;
    }
    shell.mountAuthenticatedChrome("admin-agent-chat", {
      showClients: true,
      showAdminAccess: true,
      showAccessWorkspace: true,
    });
    appEl.classList.remove("clients-hidden");
  refresh()
      .then(function () {
        maybeScrollActiveChatTab(true);
        startPoll();
      })
      .catch(function (err) {
        accessEl.textContent = err.message || "Ошибка загрузки";
        accessEl.classList.remove("clients-hidden");
      });
  });
})();