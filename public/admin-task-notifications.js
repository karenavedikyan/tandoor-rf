(function () {
  "use strict";
  var api = window.TandoorRf;
  if (!api) return;

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  window.mountAdminTaskNotifications = function (user) {
    var host = document.getElementById("assignment-notifications-mount");
    if (!host || !user || user.role !== "admin") return;
    if (host.dataset.adminTaskBell) return;
    host.dataset.adminTaskBell = "1";

    var bell = document.createElement("button");
    bell.type = "button";
    bell.className = "an-bell admin-task-bell";
    bell.id = "at-notif-bell";
    bell.setAttribute("aria-label", "Задачи администратору");
    bell.innerHTML =
      '<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg><span class="an-count" id="at-notif-count" hidden></span>';
    host.appendChild(bell);

    var panel = document.createElement("dialog");
    panel.className = "an-inbox";
    panel.id = "at-notif-inbox";
    panel.innerHTML =
      '<header><div><h2>Задачи администратору</h2></div><button type="button" data-at-notif="close">Закрыть</button></header>' +
      '<div id="at-notif-items" class="an-items"></div>';
    host.appendChild(panel);

    function render(items) {
      var count = document.getElementById("at-notif-count");
      var unread = items.filter(function (x) {
        return !x.readAt;
      }).length;
      if (count) {
        count.hidden = !unread;
        count.textContent = unread > 99 ? "99+" : String(unread);
      }
      var box = document.getElementById("at-notif-items");
      if (!box) return;
      if (!items.length) {
        box.innerHTML = '<p class="an-empty">Новых дел нет.</p>';
        return;
      }
      box.innerHTML = items
        .map(function (it) {
          var href = it.href || "/admin/tasks";
          return (
            '<article class="an-item' +
            (it.readAt ? "" : " an-unread") +
            '"><strong>' +
            esc(it.title) +
            "</strong><p>" +
            esc(it.body) +
            '</p><div class="an-actions"><a href="' +
            esc(href) +
            '" data-at-notif-link="' +
            esc(it.id) +
            '">Открыть в ЛК</a></div></article>'
          );
        })
        .join("");
    }

    function load() {
      return api.apiRequest("/api/admin/tasks/notifications?unread=1").then(function (r) {
        if (r.response.status === 403 || r.response.status === 401) return;
        if (r.response.ok && r.data) render(r.data.items || []);
      });
    }

    host.addEventListener("click", function (ev) {
      var link = ev.target.closest("[data-at-notif-link]");
      if (link) {
        ev.preventDefault();
        var id = link.getAttribute("data-at-notif-link");
        void api
          .apiRequest("/api/admin/tasks/notifications", { method: "PATCH", body: { ids: id ? [id] : [] } })
          .catch(function () {})
          .finally(function () {
            window.location.assign(link.getAttribute("href") || "/admin/tasks");
          });
        return;
      }
      if (ev.target.closest("#at-notif-bell")) {
        if (panel.open) {
          panel.close();
          return;
        }
        panel.showModal();
        void api.apiRequest("/api/admin/tasks/notifications").then(function (r) {
          if (r.response.ok && r.data) render(r.data.items || []);
        });
        return;
      }
      if (ev.target.closest('[data-at-notif="close"]')) panel.close();
    });

    void load();
    window.refreshAdminTaskNotifications = load;
  };
})();