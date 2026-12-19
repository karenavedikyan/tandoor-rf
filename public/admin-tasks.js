(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var appEl = document.getElementById("at-app");
  var accessEl = document.getElementById("at-access");
  if (!api || !shell || !appEl) return;

  var esc = shell.escapeHtml;
  var state = { tab: "open", preview: "max", tasks: { open: [], done: [] }, selected: null, channels: [] };

  var sourceLabels = { kb: "База знаний", ork: "ОРК", access: "Доступ" };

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
  }

  function syncSelectedHighlight() {
    document.querySelectorAll("[data-at-id]").forEach(function (el) {
      var id = el.getAttribute("data-at-id");
      var on = state.selected && state.selected.id === id;
      el.classList.toggle("admin-tasks-item--selected", on);
    });
  }

  function renderList(which, root) {
    var items = state.tasks[which] || [];
    if (!items.length) {
      root.innerHTML = '<li class="ork-empty">Дел для вас нет</li>';
      return;
    }
    root.innerHTML = items
      .map(function (t, index) {
        var selected = state.selected && state.selected.id === t.id;
        if (!state.selected && which === "open" && index === 0) selected = true;
        if (selected) state.selected = t;
        var sourceLabel = sourceLabels[t.source] || t.source;
        return (
          '<li class="admin-tasks-item' +
          (selected ? " admin-tasks-item--selected" : "") +
          '" data-at-id="' +
          esc(t.id) +
          '"><div class="admin-tasks-item__body"><h3 class="admin-tasks-item__title">' +
          esc(t.title) +
          '</h3><p class="admin-tasks-item__meta">' +
          esc(sourceLabel) +
          " · " +
          esc(formatWhen(t.created_at)) +
          '</p><p class="admin-tasks-item__todo">' +
          esc(t.todo) +
          '</p></div><div class="admin-tasks-item__actions">' +
          '<a class="workspace-button workspace-button--primary" href="' +
          esc(t.path) +
          '">Открыть</a>' +
          (which === "open"
            ? '<button type="button" class="pc-link" data-at-done="' + esc(t.id) + '">Уже сделано</button>'
            : "") +
          "</div></li>"
        );
      })
      .join("");
  }

  function updatePreview() {
    var t = state.selected || state.tasks.open[0] || state.tasks.done[0];
    var pre = document.getElementById("at-preview-text");
    if (!pre || !t) {
      if (pre) pre.textContent = "";
      return;
    }
    api
      .apiRequest(
        "/api/admin/tasks/preview-message?title=" +
          encodeURIComponent(t.title) +
          "&todo=" +
          encodeURIComponent(t.todo) +
          "&path=" +
          encodeURIComponent(t.path),
      )
      .then(function (r) {
        if (r.response.ok && r.data && r.data.text) pre.textContent = r.data.text;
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
    ul.innerHTML = lines.map(function (line) {
      return "<li>" + esc(line) + "</li>";
    }).join("");
  }

  function loadChannels() {
    Promise.all([
      api.apiRequest("/api/profile/tanbot/max"),
      api.apiRequest("/api/profile/tanbot/telegram"),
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

  function refresh() {
    return api.apiRequest("/api/admin/tasks").then(function (r) {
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
      if (state.selected) {
        var still = state.tasks.open.concat(state.tasks.done).find(function (x) {
          return x.id === state.selected.id;
        });
        state.selected = still || state.tasks.open[0] || null;
      }
      renderList("open", document.getElementById("at-list-open"));
      renderList("done", document.getElementById("at-list-done"));
      appEl.classList.remove("clients-hidden");
      accessEl.classList.add("clients-hidden");
      updatePreview();
      if (window.__syncAdminTasksNavBadge) window.__syncAdminTasksNavBadge(r.data.counts?.open ?? 0);
    });
  }

  document.querySelectorAll("[data-at-tab]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      setTab(btn.getAttribute("data-at-tab"));
    });
  });

  document.querySelectorAll("[data-at-preview]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll("[data-at-preview]").forEach(function (b) {
        b.classList.toggle("ork-segment__btn--active", b === btn);
      });
      updatePreview();
    });
  });

  appEl.addEventListener("click", function (ev) {
    var doneId = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-at-done");
    if (!doneId) return;
    api
      .apiRequest("/api/admin/tasks/" + doneId + "/done", { method: "POST", body: {} })
      .then(function (r) {
        if (!r.response.ok) throw new Error(api.extractErrorMessage(r.data, "Не удалось закрыть дело."));
        return refresh();
      })
      .catch(function (err) {
        window.alert(err.message || "Ошибка");
      });
  });

  appEl.addEventListener("click", function (ev) {
    var card = ev.target && ev.target.closest && ev.target.closest("[data-at-id]");
    if (!card || ev.target.closest("[data-at-done]") || ev.target.closest("a")) return;
    var id = card.getAttribute("data-at-id");
    var t = state.tasks.open.concat(state.tasks.done).find(function (x) {
      return x.id === id;
    });
    if (t) {
      state.selected = t;
      syncSelectedHighlight();
      updatePreview();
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
    refresh().catch(function (err) {
      accessEl.textContent = err.message || "Ошибка загрузки";
      accessEl.classList.remove("clients-hidden");
    });
  });
})();