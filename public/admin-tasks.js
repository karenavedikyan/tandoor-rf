(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var appEl = document.getElementById("at-app");
  var accessEl = document.getElementById("at-access");
  if (!api || !shell || !appEl) return;

  var esc = shell.escapeHtml;
  var ORIGIN = window.location.origin;
  var state = {
    tab: "open",
    preview: "max",
    tasks: { open: [], done: [] },
    expandedId: null,
    context: {},
    contextLoading: {},
    actionError: {},
    actionNote: {},
    channels: [],
  };

  var sourceLabels = { kb: "База знаний", ork: "ОРК", access: "Доступ" };
  var DETAIL_LINK_CLS = "admin-tasks-detail__link";

  function jsonHeaders() {
    return { Origin: ORIGIN, "Content-Type": "application/json" };
  }

  function formatWhen(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  }

  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll("[data-at-tab]").forEach(function (btn) {
      var on = btn.getAttribute("data-at-tab") === tab;
      btn.classList.toggle("ork-subtabs__btn--active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.getElementById("at-list-open").classList.toggle("clients-hidden", tab !== "open");
    document.getElementById("at-list-open").hidden = tab !== "open";
    document.getElementById("at-list-done").classList.toggle("clients-hidden", tab !== "done");
    document.getElementById("at-list-done").hidden = tab !== "done";
    var hint = document.getElementById("at-done-retention-hint");
    if (hint) {
      hint.classList.toggle("clients-hidden", tab !== "done");
      hint.hidden = tab !== "done";
    }
  }

  function taskById(id) {
    return state.tasks.open.concat(state.tasks.done).find(function (x) {
      return x.id === id;
    });
  }

  function renderFacts(facts) {
    if (!facts || !facts.length) return "";
    return (
      '<table class="admin-tasks-facts"><tbody>' +
      facts
        .map(function (f) {
          return (
            "<tr><th scope=\"row\">" +
            esc(f.label) +
            "</th><td>" +
            esc(f.value) +
            "</td></tr>"
          );
        })
        .join("") +
      "</tbody></table>"
    );
  }

  function renderContextPanel(t) {
    var ctx = state.context[t.id];
    var err = state.actionError[t.id];
    var note = state.actionNote[t.id];
    if (state.contextLoading[t.id]) {
      return '<div class="admin-tasks-detail admin-tasks-detail--loading">Загрузка контекста…</div>';
    }
    if (!ctx) {
      return '<div class="admin-tasks-detail"><p class="ork-empty">Не удалось загрузить контекст.</p></div>';
    }
    var html =
      '<div class="admin-tasks-detail">' +
      '<h4 class="admin-tasks-detail__heading">Почему это у вас</h4>' +
      "<p>" +
      esc(ctx.why) +
      "</p>" +
      renderFacts(ctx.facts);
    if (ctx.quote && ctx.quote.text) {
      html +=
        '<blockquote class="admin-tasks-quote"><cite>' +
        esc(ctx.quote.label) +
        "</cite><p>" +
        esc(ctx.quote.text) +
        "</p></blockquote>";
    }
    if (ctx.ext_link && ctx.ext_link.href) {
      html +=
        '<p><a class="' +
        DETAIL_LINK_CLS +
        '" href="' +
        esc(ctx.ext_link.href) +
        '" target="_blank" rel="noopener noreferrer">' +
        esc(ctx.ext_link.label) +
        "</a></p>";
    }
    html += '<div class="admin-tasks-decision"><h4 class="admin-tasks-detail__heading">' + esc(ctx.question) + "</h4>";
    var notes = ctx.decision_notes || [];
    if (notes.length) {
      html += '<ul class="admin-tasks-decision__hints admin-tasks-decision__hints--notes">';
      notes.forEach(function (n) {
        html += "<li>" + esc(n.text);
        if (n.link && n.link.href) {
          html +=
            ' <a class="' +
            DETAIL_LINK_CLS +
            '" href="' +
            esc(n.link.href) +
            '">' +
            esc(n.link.label || n.link.href) +
            "</a>";
        }
        html += "</li>";
      });
      html += "</ul>";
    }
    var actions = ctx.actions || [];
    if (actions.length) {
      html += '<div class="admin-tasks-decision__actions">';
      actions.forEach(function (a, index) {
        if (a.type === "go" && a.href) {
          html +=
            '<a class="workspace-button' +
            (index === 0 ? " workspace-button--primary" : " workspace-button--secondary") +
            '" href="' +
            esc(a.href) +
            '">' +
            esc(a.label) +
            "</a>";
        } else if (a.type === "do" || a.type === "keep") {
          html +=
            '<button type="button" class="workspace-button' +
            (index === 0 ? " workspace-button--primary" : " workspace-button--secondary") +
            '" data-at-action="' +
            esc(a.code) +
            '" data-at-task="' +
            esc(t.id) +
            '">' +
            esc(a.label) +
            "</button>";
        }
      });
      html += "</div>";
      html += '<ul class="admin-tasks-decision__hints">';
      actions.forEach(function (a) {
        html += "<li><strong>" + esc(a.label) + ":</strong> " + esc(a.after) + "</li>";
      });
      html += "</ul>";
    } else {
      html += '<p class="admin-tasks-decision__placeholder">Действия по этому виду дел появятся в следующем обновлении.</p>';
    }
    html +=
      '<p class="admin-tasks-decision__footer"><a class="' +
      DETAIL_LINK_CLS +
      '" href="' +
      esc(t.path) +
      '">Перейти в раздел</a> <button type="button" class="pc-link" data-at-done="' +
      esc(t.id) +
      '">Уже сделано</button></p>';
    if (note) {
      html += '<p class="admin-tasks-detail__note" role="status">' + esc(note) + "</p>";
    }
    if (err) {
      html += '<p class="admin-tasks-detail__error" role="alert">' + esc(err) + "</p>";
    }
    html += "</div></div>";
    return html;
  }

  function renderList(which, root) {
    var items = state.tasks[which] || [];
    if (!items.length) {
      root.innerHTML =
        '<li class="ork-empty">' +
        (which === "done" ? "За 3 дня выполненных нет" : "Дел для вас нет") +
        "</li>";
      return;
    }
    root.innerHTML = items
      .map(function (t) {
        var expanded = which === "open" && state.expandedId === t.id;
        var sourceLabel = sourceLabels[t.source] || t.source;
        var body =
          '<div class="admin-tasks-item__body"><h3 class="admin-tasks-item__title">' +
          esc(t.title) +
          '</h3><p class="admin-tasks-item__meta">' +
          esc(sourceLabel) +
          " · " +
          esc(formatWhen(t.created_at)) +
          '</p><p class="admin-tasks-item__subject">' +
          esc(t.subject || t.title) +
          "</p>";
        if (which === "done") {
          body +=
            '<p class="admin-tasks-item__result">' +
            esc(t.resolution_line || (t.result_text ? "Решение: " + t.result_text : "—")) +
            "</p>";
        } else {
          body += '<p class="admin-tasks-item__todo">' + esc(t.todo) + "</p>";
        }
        body += "</div>";
        var actions =
          '<div class="admin-tasks-item__actions">' +
          (which === "open"
            ? '<button type="button" class="workspace-button workspace-button--primary" data-at-expand="' +
              esc(t.id) +
              '">' +
              (expanded ? "Свернуть" : "Решить") +
              "</button>"
            : "") +
          "</div>";
        var detail = expanded ? renderContextPanel(t) : "";
        return (
          '<li class="admin-tasks-item' +
          (expanded ? " admin-tasks-item--expanded" : "") +
          '" data-at-id="' +
          esc(t.id) +
          '">' +
          '<div class="admin-tasks-item__row">' +
          body +
          actions +
          "</div>" +
          detail +
          "</li>"
        );
      })
      .join("");
  }

  function loadContext(id) {
    if (state.context[id] || state.contextLoading[id]) return Promise.resolve();
    state.contextLoading[id] = true;
    state.actionError[id] = "";
    renderLists();
    return api
      .apiRequest("/api/admin/tasks/" + id + "/context", { headers: { Origin: ORIGIN } })
      .then(function (r) {
        delete state.contextLoading[id];
        if (!r.response.ok) {
          throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить контекст."));
        }
        state.context[id] = r.data.context;
        renderLists();
      })
      .catch(function (err) {
        delete state.contextLoading[id];
        state.actionError[id] = err.message || "Ошибка загрузки";
        renderLists();
      });
  }

  function renderLists() {
    renderList("open", document.getElementById("at-list-open"));
    renderList("done", document.getElementById("at-list-done"));
  }

  function activePreviewChannel() {
    var btn = document.querySelector("[data-at-preview].ork-segment__btn--active");
    return btn ? btn.getAttribute("data-at-preview") : "max";
  }

  function updatePreview() {
    var t = taskById(state.expandedId) || state.tasks.open[0] || state.tasks.done[0];
    var pre = document.getElementById("at-preview-text");
    if (!pre || !t) {
      if (pre) pre.textContent = "";
      return;
    }
    var channel = activePreviewChannel() || "max";
    var query =
      "/api/admin/tasks/preview-message?taskId=" +
      encodeURIComponent(t.id) +
      "&channel=" +
      encodeURIComponent(channel === "telegram" ? "max" : channel);
    api
      .apiRequest(query, { headers: { Origin: ORIGIN } })
      .then(function (r) {
        if (!r.response.ok || !r.data || !r.data.text) return;
        var lines = [r.data.text];
        if (channel !== "bell" && r.data.buttons && r.data.buttons.length) {
          lines.push("");
          r.data.buttons.forEach(function (b) {
            lines.push("[" + b.label + "]");
          });
        }
        pre.textContent = lines.join("\n");
      })
      .catch(function () {});
  }

  function renderChannels() {
    var ul = document.getElementById("at-channels");
    if (!ul) return;
    var lines = ["Колокольчик ЛК — всегда"];
    state.channels.forEach(function (c) {
      lines.push(c);
    });
    ul.innerHTML = lines
      .map(function (line) {
        return "<li>" + esc(line) + "</li>";
      })
      .join("");
  }

  function loadChannels() {
    Promise.all([
      api.apiRequest("/api/profile/tanbot/max", { headers: { Origin: ORIGIN } }),
      api.apiRequest("/api/profile/tanbot/telegram", { headers: { Origin: ORIGIN } }),
    ])
      .then(function (pair) {
        state.channels = [];
        pair.forEach(function (r, i) {
          var name = i === 0 ? "MAX" : "Telegram";
          if (r.response.ok && r.data && r.data.linked && r.data.notificationsEnabled) {
            state.channels.push(name);
          }
        });
        renderChannels();
      })
      .catch(function () {
        renderChannels();
      });
  }

  function syncKbReviewNavBadge() {
    return api.apiRequest("/api/kb/me", { headers: { Origin: ORIGIN } }).then(function (r) {
      if (!r.response.ok || !r.data) return;
      var n = Number(r.data.openQuestions || 0);
      var link = document.querySelector('a.legacy-nav-link[href="/kb/review"]');
      if (!link) return;
      var textWrap = link.querySelector(".legacy-nav-link__text");
      if (!textWrap) return;
      var badge = textWrap.querySelector(".ork-nav-count");
      if (n > 0) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "ork-nav-count";
          textWrap.appendChild(badge);
        }
        badge.textContent = String(n);
      } else if (badge) {
        badge.remove();
      }
    });
  }

  function refresh() {
    return api.apiRequest("/api/admin/tasks", { headers: { Origin: ORIGIN } }).then(function (r) {
      if (r.response.status === 403) {
        accessEl.textContent = "Раздел доступен только администратору.";
        accessEl.classList.remove("clients-hidden");
        appEl.classList.add("clients-hidden");
        return;
      }
      if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось загрузить список."));
      state.tasks.open = r.data.open || [];
      state.tasks.done = r.data.done || [];
      document.getElementById("at-open-count").textContent = String(r.data.counts?.open ?? state.tasks.open.length);
      document.getElementById("at-done-count").textContent = String(r.data.counts?.done ?? state.tasks.done.length);
      if (state.expandedId && !taskById(state.expandedId)) state.expandedId = null;
      renderLists();
      appEl.classList.remove("clients-hidden");
      accessEl.classList.add("clients-hidden");
      updatePreview();
      if (window.__syncAdminTasksNavBadge) window.__syncAdminTasksNavBadge(r.data.counts?.open ?? 0);
      syncKbReviewNavBadge().catch(function () {});
    });
  }

  function runAction(taskId, code) {
    state.actionError[taskId] = "";
    state.actionNote[taskId] = "";
    return api
      .apiRequest("/api/admin/tasks/" + taskId + "/actions/" + code, {
        method: "POST",
        headers: jsonHeaders(),
        body: {},
      })
      .then(function (r) {
        if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось выполнить действие."));
        if (r.data.notice) state.actionNote[taskId] = r.data.notice;
        if (r.data.closed) {
          delete state.context[taskId];
          state.expandedId = null;
        } else if (r.data.result_text) {
          state.actionNote[taskId] = r.data.result_text;
        }
        window.dispatchEvent(new Event("tandoor:lk-bell-refresh"));
        return refresh();
      })
      .catch(function (err) {
        state.actionError[taskId] = err.message || "Ошибка";
        renderLists();
      });
  }

  document.querySelectorAll("[data-at-tab]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      setTab(btn.getAttribute("data-at-tab"));
    });
  });

  document.querySelectorAll("[data-at-preview]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.preview = btn.getAttribute("data-at-preview") || "max";
      document.querySelectorAll("[data-at-preview]").forEach(function (b) {
        b.classList.toggle("ork-segment__btn--active", b === btn);
      });
      updatePreview();
    });
  });

  appEl.addEventListener("click", function (ev) {
    var expandId = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-at-expand");
    if (expandId) {
      if (state.expandedId === expandId) {
        state.expandedId = null;
      } else {
        state.expandedId = expandId;
        loadContext(expandId);
      }
      renderLists();
      updatePreview();
      return;
    }
    var doneId = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-at-done");
    if (doneId) {
      api
        .apiRequest("/api/admin/tasks/" + doneId + "/done", { method: "POST", headers: jsonHeaders(), body: {} })
        .then(function (r) {
          if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось закрыть дело."));
          state.expandedId = null;
          window.dispatchEvent(new Event("tandoor:lk-bell-refresh"));
          return refresh();
        })
        .catch(function (err) {
          state.actionError[doneId] = err.message || "Ошибка";
          renderLists();
        });
      return;
    }
    var actionBtn = ev.target && ev.target.closest && ev.target.closest("[data-at-action]");
    if (actionBtn) {
      var taskId = actionBtn.getAttribute("data-at-task");
      var code = actionBtn.getAttribute("data-at-action");
      if (taskId && code) runAction(taskId, code);
    }
  });

  shell.ensureAuthenticated(function (user, reason) {
    if (reason === "forbidden" || !user) return;
    if (user.role !== "admin") {
      accessEl.textContent = "Раздел доступен только администратору.";
      accessEl.classList.remove("clients-hidden");
      return;
    }
    shell.mountAuthenticatedChrome("admin-tasks", {
      showClients: true,
      showAdminAccess: true,
      showAccessWorkspace: true,
    });
    loadChannels();
    var deepTask = new URLSearchParams(window.location.search).get("task");
    refresh()
      .then(function () {
        if (deepTask && taskById(deepTask)) {
          state.expandedId = deepTask;
          return loadContext(deepTask).then(function () {
            renderLists();
            updatePreview();
          });
        }
      })
      .catch(function (err) {
        accessEl.textContent = err.message || "Ошибка загрузки";
        accessEl.classList.remove("clients-hidden");
      });
  });
})();