(function () {
  "use strict";

  var STORAGE_FAB = "lk-tan-chat-fab-pos";
  var STORAGE_PANEL = "lk-tan-chat-panel-pos";
  var ANALYST_ROLES = { admin: true, director: true };

  function readPos(key) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (typeof p.x === "number" && typeof p.y === "number") return p;
    } catch (_e) {
      /* ignore */
    }
    return null;
  }

  function writePos(key, el) {
    try {
      var r = el.getBoundingClientRect();
      localStorage.setItem(key, JSON.stringify({ x: r.left, y: r.top }));
    } catch (_e) {
      /* ignore */
    }
  }

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  function place(el, pos, fallbackX, fallbackY) {
    var x = pos ? pos.x : fallbackX;
    var y = pos ? pos.y : fallbackY;
    x = clamp(x, 8, window.innerWidth - el.offsetWidth - 8);
    y = clamp(y, 8, window.innerHeight - el.offsetHeight - 8);
    el.style.left = x + "px";
    el.style.top = y + "px";
  }

  function makeDraggable(handle, target, storageKey) {
    var dragging = false;
    var startX = 0;
    var startY = 0;
    var origLeft = 0;
    var origTop = 0;

    function onPointerDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      var r = target.getBoundingClientRect();
      origLeft = r.left;
      origTop = r.top;
      handle.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    }

    function onPointerMove(e) {
      if (!dragging) return;
      var dx = e.clientX - startX;
      var dy = e.clientY - startY;
      var x = clamp(origLeft + dx, 8, window.innerWidth - target.offsetWidth - 8);
      var y = clamp(origTop + dy, 8, window.innerHeight - target.offsetHeight - 8);
      target.style.left = x + "px";
      target.style.top = y + "px";
      target.style.right = "auto";
      target.style.bottom = "auto";
    }

    function onPointerUp(e) {
      if (!dragging) return;
      dragging = false;
      writePos(storageKey, target);
      handle.releasePointerCapture?.(e.pointerId);
    }

    handle.addEventListener("pointerdown", onPointerDown);
    handle.addEventListener("pointermove", onPointerMove);
    handle.addEventListener("pointerup", onPointerUp);
    handle.addEventListener("pointercancel", onPointerUp);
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

  function mountLkAnalystChat(user) {
    if (!user || !ANALYST_ROLES[user.role]) return;
    if (document.getElementById("lk-tan-chat-root")) return;

    var root = document.createElement("div");
    root.id = "lk-tan-chat-root";
    root.className = "lk-tan-chat-root";

    var fab = document.createElement("button");
    fab.type = "button";
    fab.className = "lk-tan-chat-fab";
    fab.setAttribute("aria-label", "Открыть чат Тан");
    fab.setAttribute("aria-expanded", "false");
    fab.title = "Тан — аналитик ЛК (только чтение)";
    fab.textContent = "Тан";

    var panel = document.createElement("section");
    panel.className = "lk-tan-chat-panel";
    panel.setAttribute("aria-label", "Чат аналитика Тан");
    panel.hidden = true;

    panel.innerHTML =
      '<header class="lk-tan-chat-panel__head" data-tan-drag-handle>' +
      '<div><h2 class="lk-tan-chat-panel__title">Тан</h2>' +
      '<p class="lk-tan-chat-panel__hint">Только чтение данных ЛК</p></div>' +
      '<button type="button" class="lk-tan-chat-panel__close" aria-label="Закрыть">×</button>' +
      "</header>" +
      '<div class="lk-tan-chat-messages" role="log" aria-live="polite"></div>' +
      '<form class="lk-tan-chat-compose">' +
      '<textarea class="lk-tan-chat-input" rows="2" placeholder="Спросите о клиентах, продажах или задачах…" maxlength="4000"></textarea>' +
      '<button type="submit" class="lk-tan-chat-send" aria-label="Отправить">↑</button>' +
      "</form>";

    root.appendChild(fab);
    root.appendChild(panel);
    document.body.appendChild(root);

    fab.style.position = "fixed";
    panel.style.position = "fixed";
    place(fab, readPos(STORAGE_FAB), window.innerWidth - 72, window.innerHeight - 88);
    place(panel, readPos(STORAGE_PANEL), window.innerWidth - 420, window.innerHeight - 600);

    makeDraggable(fab, fab, STORAGE_FAB);
    makeDraggable(panel.querySelector("[data-tan-drag-handle]"), panel, STORAGE_PANEL);

    var messagesEl = panel.querySelector(".lk-tan-chat-messages");
    var inputEl = panel.querySelector(".lk-tan-chat-input");
    var sendBtn = panel.querySelector(".lk-tan-chat-send");
    var form = panel.querySelector(".lk-tan-chat-compose");
    var streaming = false;
    var abortCtrl = null;

    function appendBubble(kind, text) {
      var b = document.createElement("div");
      b.className = "lk-tan-chat-bubble lk-tan-chat-bubble--" + kind;
      b.textContent = text;
      messagesEl.appendChild(b);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return b;
    }

    function setOpen(open) {
      panel.hidden = !open;
      panel.classList.toggle("is-open", open);
      fab.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) inputEl.focus();
    }

    fab.addEventListener("click", function () {
      setOpen(panel.hidden);
    });
    panel.querySelector(".lk-tan-chat-panel__close").addEventListener("click", function () {
      setOpen(false);
    });

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (streaming) return;
      var text = String(inputEl.value || "").trim();
      if (!text) return;
      appendBubble("user", text);
      inputEl.value = "";
      streaming = true;
      sendBtn.disabled = true;
      var assistantBubble = appendBubble("assistant", "");

      abortCtrl = new AbortController();
      fetch("/api/lk-analyst-chat/message", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        credentials: "same-origin",
        body: JSON.stringify({ message: text }),
        signal: abortCtrl.signal,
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
                  assistantBubble.textContent += ev.data.text;
                  messagesEl.scrollTop = messagesEl.scrollHeight;
                }
                if (ev.event === "error" && ev.data.message) {
                  assistantBubble.remove();
                  appendBubble("error", ev.data.message);
                }
              });
              return pump();
            });
          }
          return pump();
        })
        .catch(function (err) {
          if (assistantBubble.textContent) return;
          assistantBubble.remove();
          appendBubble("error", (err && err.message) || "Ошибка сети.");
        })
        .finally(function () {
          streaming = false;
          sendBtn.disabled = false;
          abortCtrl = null;
        });
    });
  }

  function tryMountFromShell() {
    var shell = window.ClientsShell;
    if (!shell || !shell.ensureAuthenticated) return;
    shell.ensureAuthenticated(function (user) {
      if (!user) return;
      fetch("/api/lk-analyst-chat/status", { credentials: "same-origin" })
        .then(function (r) {
          if (r.status === 200) mountLkAnalystChat(user);
        })
        .catch(function () {
          /* feature off or network */
        });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", tryMountFromShell);
  } else {
    tryMountFromShell();
  }
})();