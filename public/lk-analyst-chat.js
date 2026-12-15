(function () {
  "use strict";

  var MAX_STORED = 20;
  var DEFAULT_POS = { r: 20, b: 100 };
  var TOOL_LABELS = {
    clients_search: "Поиск клиентов",
    client_card: "Карточка клиента",
    sales_overview: "Сводка продаж",
    sales_top_clients: "Топ клиентов",
    sales_top_sku: "Топ SKU",
    work_tasks: "Моя работа",
    ork_claims: "Рекламации ОРК",
    ork_approvals: "Согласования ОРК",
    scope_summary: "Зона доступа",
  };

  var state = {
    user: null,
    roleLabel: "",
    drawerOpen: false,
    messages: [],
    streaming: false,
    pos: { r: DEFAULT_POS.r, b: DEFAULT_POS.b },
    loose: false,
    drag: null,
    justDragged: false,
    abortCtrl: null,
  };

  function ico(name) {
    return '<i data-lucide="' + name + '" aria-hidden="true"></i>';
  }

  function ensureLucide() {
    if (window.lucide && window.lucide.createIcons) {
      window.lucide.createIcons();
      return Promise.resolve();
    }
    if (document.querySelector('script[src="/brand/lucide.js"]')) {
      return new Promise(function (resolve) {
        var t = setInterval(function () {
          if (window.lucide && window.lucide.createIcons) {
            clearInterval(t);
            window.lucide.createIcons();
            resolve();
          }
        }, 50);
        setTimeout(function () {
          clearInterval(t);
          resolve();
        }, 3000);
      });
    }
    return new Promise(function (resolve) {
      var s = document.createElement("script");
      s.src = "/brand/lucide.js";
      s.onload = function () {
        if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
        resolve();
      };
      s.onerror = function () {
        resolve();
      };
      document.body.appendChild(s);
    });
  }

  function storageKey(userId) {
    return "lk-tan-chat:" + userId;
  }

  function loadStored(userId) {
    try {
      var raw = sessionStorage.getItem(storageKey(userId));
      if (!raw) return [];
      var data = JSON.parse(raw);
      if (!data || !Array.isArray(data.messages)) return [];
      return data.messages.slice(-MAX_STORED);
    } catch (_e) {
      return [];
    }
  }

  function saveStored() {
    if (!state.user || !state.user.id) return;
    try {
      sessionStorage.setItem(
        storageKey(state.user.id),
        JSON.stringify({ messages: state.messages.slice(-MAX_STORED) }),
      );
    } catch (_e) {
      /* ignore */
    }
  }

  function roleScopeText(role) {
    if (role === "admin") return "Вся база · права администратора";
    return "Вся база · без административных действий";
  }

  function roleSubText(role) {
    if (role === "admin") return "На связи · администратор";
    return "На связи · директор";
  }

  function promptsForRole(role) {
    var base = [
      { icon: "layout-grid", text: "Сводка по базе и доступам" },
      { icon: "trending-up", text: "Топ-5 клиентов по продажам за месяц" },
    ];
    if (role === "admin") {
      return base.concat(
        { icon: "alert-triangle", text: "Открытые рекламации и сроки" },
        { icon: "users", text: "Продажи по командам за месяц" },
      );
    }
    return base.concat({ icon: "clipboard-check", text: "Рекламации на согласовании" });
  }

  function toolLabel(name) {
    return TOOL_LABELS[name] || name;
  }

  function formatSrc(tools) {
    if (!tools || !tools.length) return "Данные ЛК";
    return "Данные ЛК · " + tools.map(toolLabel).join(", ");
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(v, Math.max(lo, hi)));
  }

  function place() {
    var d = document.getElementById("lk-tan-dock");
    if (!d || d.hidden) return;
    var w = d.offsetWidth;
    var h = d.offsetHeight;
    var m = 8;
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    if (d.querySelector(".lk-tan-drawer") && state.loose) {
      var keep = 110;
      var bar = 58;
      state.pos.r = clamp(state.pos.r, Math.min(m, keep - w), vw - keep);
      state.pos.b = clamp(state.pos.b, Math.min(m, bar - h), vh - h - m);
    } else {
      state.pos.r = clamp(state.pos.r, m, vw - w - m);
      state.pos.b = clamp(state.pos.b, m, vh - h - m);
    }
    d.style.right = state.pos.r + "px";
    d.style.bottom = state.pos.b + "px";
    d.style.left = "auto";
    d.style.top = "auto";
  }

  function headHtml() {
    var hasMsg = state.messages.length > 0;
    return (
      '<header class="lk-tan-bar" data-lk-tan-drag>' +
      '<span class="lk-tan-badge">' +
      ico("bot") +
      "</span>" +
      '<div class="lk-tan-title"><b>Тан-агент</b>' +
      '<span class="lk-tan-sub"><i class="lk-tan-dot"></i>' +
      state.roleLabel +
      "</span></div>" +
      '<div class="lk-tan-tools">' +
      (hasMsg
        ? '<button type="button" data-lk-tan-new title="Новый разговор" aria-label="Новый разговор">' +
          ico("rotate-ccw") +
          "</button>"
        : "") +
      '<button type="button" data-lk-tan-collapse title="Свернуть" aria-label="Свернуть">' +
      ico("chevron-down") +
      "</button>" +
      '<span class="lk-tan-grip" aria-hidden="true">' +
      ico("grip-horizontal") +
      "</span>" +
      "</div></header>"
    );
  }

  function helloHtml() {
    return (
      '<div class="lk-tan-hello">' +
      '<span class="lk-tan-spark">' +
      ico("sparkles") +
      "</span>" +
      "<b>Чем помочь сегодня?</b>" +
      "<p>Отвечаю только по данным, доступным вам в ЛК. Без записи и отправки.</p>" +
      '<span class="lk-tan-scope">' +
      ico("lock") +
      roleScopeText(state.user && state.user.role) +
      "</span></div>"
    );
  }

  function promptsHtml() {
    var list = promptsForRole(state.user && state.user.role);
    var grid = list.length <= 3 ? " is-list" : "";
    var html =
      '<div class="lk-tan-prompts' +
      grid +
      '">' +
      list
        .map(function (p) {
          return (
            '<button type="button" data-lk-tan-prompt="' +
            encodeURIComponent(p.text) +
            '"><span class="lk-tan-pico">' +
            ico(p.icon) +
            '</span><span class="lk-tan-ptext">' +
            p.text +
            "</span>" +
            ico("arrow-right") +
            "</button>"
          );
        })
        .join("") +
      "</div>";
    return html;
  }

  function messagesHtml() {
    var parts = [];
    if (!state.messages.length) {
      parts.push(helloHtml());
      parts.push(promptsHtml());
    } else {
      state.messages.forEach(function (m) {
        if (m.role === "user") {
          parts.push('<div class="lk-tan-msg lk-tan-me">' + escapeHtml(m.content) + "</div>");
        } else {
          parts.push(
            '<div class="lk-tan-row">' +
              '<span class="lk-tan-ava">' +
              ico("bot") +
              "</span>" +
              '<div class="lk-tan-msg lk-tan-bot">' +
              '<span class="lk-tan-src">' +
              ico("database") +
              formatSrc(m.tools) +
              "</span>" +
              (m.typing
                ? '<div class="lk-tan-typing" aria-label="Набирает ответ"><span></span><span></span><span></span></div>'
                : escapeHtml(m.content || "…")) +
              "</div></div>",
          );
        }
      });
    }
    return parts.join("");
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function chatBodyHtml() {
    return (
      '<div class="lk-tan-chat">' +
      '<div class="lk-tan-log" role="log" aria-live="polite">' +
      messagesHtml() +
      "</div>" +
      '<form class="lk-tan-form" autocomplete="off">' +
      '<input type="text" maxlength="4000" placeholder="Спросите о клиентах, продажах или задачах…" aria-label="Сообщение" />' +
      '<button type="submit" aria-label="Отправить">' +
      ico("arrow-up") +
      "</button></form></div>"
    );
  }

  function renderDock(fresh) {
    var d = document.getElementById("lk-tan-dock");
    if (!d) return;
    if (state.drawerOpen) {
      d.innerHTML =
        '<div class="lk-tan-drawer' +
        (fresh ? " is-opening" : "") +
        '" role="dialog" aria-label="Тан-агент">' +
        headHtml() +
        chatBodyHtml() +
        "</div>";
    } else {
      state.loose = false;
      d.innerHTML =
        '<button type="button" class="lk-tan-fab" data-lk-tan-open data-lk-tan-drag aria-label="Открыть Тан-агента" title="Тан-агент. Можно перетащить">' +
        ico("bot") +
        "<span>Тан</span><i class=\"lk-tan-dot\"></i></button>";
    }
    ensureLucide().then(place);
    bindDockEvents();
  }

  function bindDockEvents() {
    var d = document.getElementById("lk-tan-dock");
    if (!d) return;
    var openBtn = d.querySelector("[data-lk-tan-open]");
    if (openBtn) {
      openBtn.addEventListener("click", function (e) {
        if (state.justDragged) return;
        state.drawerOpen = true;
        renderDock(true);
      });
    }
    var collapse = d.querySelector("[data-lk-tan-collapse]");
    if (collapse) {
      collapse.addEventListener("click", function () {
        state.drawerOpen = false;
        renderDock(false);
      });
    }
    var neu = d.querySelector("[data-lk-tan-new]");
    if (neu) {
      neu.addEventListener("click", function () {
        newConversation();
      });
    }
    d.querySelectorAll("[data-lk-tan-prompt]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var text = decodeURIComponent(btn.getAttribute("data-lk-tan-prompt") || "");
        sendMessage(text);
      });
    });
    var form = d.querySelector(".lk-tan-form");
    if (form) {
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var input = form.querySelector("input");
        var text = input && String(input.value || "").trim();
        if (!text || state.streaming) return;
        input.value = "";
        sendMessage(text);
      });
    }
  }

  function newConversation() {
    if (state.abortCtrl) state.abortCtrl.abort();
    state.messages = [];
    state.streaming = false;
    saveStored();
    renderDock(false);
  }

  function parseSseBlock(block) {
    var lines = block.split("\n");
    var eventName = "message";
    var dataLines = [];
    lines.forEach(function (line) {
      if (line.indexOf("event:") === 0) eventName = line.slice(6).trim();
      if (line.indexOf("data:") === 0) dataLines.push(line.slice(5).trim());
    });
    if (!dataLines.length) return null;
    try {
      return { event: eventName, data: JSON.parse(dataLines.join("\n")) };
    } catch (_e) {
      return null;
    }
  }

  function historyPayload() {
    return state.messages
      .filter(function (m) {
        return !m.typing && (m.role === "user" || m.role === "assistant") && m.content;
      })
      .map(function (m) {
        return { role: m.role, content: m.content };
      })
      .slice(-MAX_STORED);
  }

  function updateLog() {
    var log = document.querySelector("#lk-tan-dock .lk-tan-log");
    if (!log) return;
    log.innerHTML = messagesHtml();
    ensureLucide();
    log.scrollTop = log.scrollHeight;
  }

  function sendMessage(text) {
    state.messages.push({ role: "user", content: text });
    state.messages.push({ role: "assistant", content: "", tools: [], typing: true });
    saveStored();
    state.streaming = true;
    updateLog();
    var headOnly = document.querySelector("#lk-tan-dock .lk-tan-bar");
    if (headOnly && headOnly.parentElement) {
      headOnly.outerHTML = headHtml();
      ensureLucide();
      bindDockEvents();
    }

    state.abortCtrl = new AbortController();
    var assistant = state.messages[state.messages.length - 1];

    fetch("/api/lk-analyst-chat/message", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      credentials: "same-origin",
      body: JSON.stringify({ message: text, history: historyPayload().slice(0, -2) }),
      signal: state.abortCtrl.signal,
    })
      .then(function (res) {
        if (!res.ok) {
          return res.text().then(function (t) {
            var msg = "Не удалось отправить сообщение.";
            try {
              var j = JSON.parse(t);
              if (j.error && j.error.message) msg = j.error.message;
            } catch (_e) {
              /* ignore */
            }
            throw new Error(msg);
          });
        }
        if (!res.body) throw new Error("Нет потока ответа.");
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = "";
        assistant.typing = true;
        function pump() {
          return reader.read().then(function (chunk) {
            if (chunk.done) return;
            buf += decoder.decode(chunk.value, { stream: true });
            var parts = buf.split("\n\n");
            buf = parts.pop() || "";
            parts.forEach(function (block) {
              var ev = parseSseBlock(block);
              if (!ev) return;
              if (ev.event === "delta" && ev.data.text) {
                assistant.typing = false;
                assistant.content += ev.data.text;
                updateLog();
              }
              if (ev.event === "tool" && ev.data.name) {
                if (assistant.tools.indexOf(ev.data.name) < 0) assistant.tools.push(ev.data.name);
                updateLog();
              }
              if (ev.event === "error" && ev.data.message) {
                assistant.typing = false;
                assistant.content = ev.data.message;
                assistant.error = true;
                updateLog();
              }
            });
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) {
        assistant.typing = false;
        if (!assistant.content) assistant.content = (err && err.message) || "Ошибка сети.";
        updateLog();
      })
      .finally(function () {
        assistant.typing = false;
        state.streaming = false;
        state.abortCtrl = null;
        saveStored();
        renderDock(false);
      });
  }

  function endDrag() {
    if (!state.drag) return;
    if (state.drag.moved) {
      state.justDragged = true;
      setTimeout(function () {
        state.justDragged = false;
      }, 50);
    }
    try {
      state.drag.el.releasePointerCapture(state.drag.id);
    } catch (_e) {
      /* ignore */
    }
    state.drag = null;
    document.body.classList.remove("lk-tan-dragging");
  }

  function mountDock(user) {
    state.user = user;
    state.roleLabel = roleSubText(user.role);
    state.messages = loadStored(user.id);
    var d = document.getElementById("lk-tan-dock");
    if (!d) {
      d = document.createElement("div");
      d.id = "lk-tan-dock";
      document.body.appendChild(d);
    }
    d.hidden = false;
    state.drawerOpen = false;
    renderDock(true);
  }

  function tryMount() {
    var shell = window.ClientsShell;
    if (!shell || !shell.ensureAuthenticated) return;
    shell.ensureAuthenticated(function (user) {
      if (!user || (user.role !== "admin" && user.role !== "director")) return;
      fetch("/api/lk-analyst-chat/status", { credentials: "same-origin" })
        .then(function (r) {
          if (r.status === 200) {
            ensureLucide().then(function () {
              mountDock(user);
            });
          }
        })
        .catch(function () {
          /* off */
        });
    });
  }

  document.addEventListener("pointerdown", function (e) {
    var h = e.target.closest && e.target.closest("[data-lk-tan-drag]");
    if (!h || e.button > 0) return;
    if (!h.matches(".lk-tan-fab") && e.target.closest("button")) return;
    state.drag = {
      id: e.pointerId,
      el: h,
      x: e.clientX,
      y: e.clientY,
      r: state.pos.r,
      b: state.pos.b,
      moved: false,
    };
    try {
      h.setPointerCapture(e.pointerId);
    } catch (_e) {
      /* ignore */
    }
  });

  document.addEventListener(
    "pointermove",
    function (e) {
      if (!state.drag || e.pointerId !== state.drag.id) return;
      if (e.pointerType === "mouse" && e.buttons === 0) {
        endDrag();
        return;
      }
      var dx = e.clientX - state.drag.x;
      var dy = e.clientY - state.drag.y;
      if (!state.drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      state.drag.moved = true;
      state.loose = true;
      document.body.classList.add("lk-tan-dragging");
      state.pos.r = state.drag.r - dx;
      state.pos.b = state.drag.b - dy;
      place();
      e.preventDefault();
    },
    { passive: false },
  );

  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);

  document.addEventListener("dragstart", function (e) {
    if (state.drag || (e.target.closest && e.target.closest("#lk-tan-dock"))) e.preventDefault();
  });

  document.addEventListener("selectstart", function (e) {
    if (state.drag || (e.target.closest && e.target.closest("[data-lk-tan-drag]"))) e.preventDefault();
  });

  document.addEventListener("mousedown", function (e) {
    var h = e.target.closest && e.target.closest(".lk-tan-bar[data-lk-tan-drag]");
    if (h && !e.target.closest("button")) e.preventDefault();
  });

  document.addEventListener(
    "touchmove",
    function (e) {
      if (state.drag && state.drag.moved && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );

  window.addEventListener(
    "click",
    function (e) {
      if (state.justDragged) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    },
    true,
  );

  document.addEventListener("dblclick", function (e) {
    var h = e.target.closest && e.target.closest(".lk-tan-bar[data-lk-tan-drag]");
    if (!h || e.target.closest("button")) return;
    state.pos = { r: DEFAULT_POS.r, b: DEFAULT_POS.b };
    state.loose = false;
    place();
  });

  window.addEventListener("resize", place);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryMount);
  } else {
    tryMount();
  }
})();