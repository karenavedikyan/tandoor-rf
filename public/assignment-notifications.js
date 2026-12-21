(function () {
  "use strict";
  var api = window.TandoorRf;
  if (!api) return;

  window.mountAssignmentNotifications = function (user) {
    if (!user || !["manager", "coordinator", "director", "rop", "assistant"].includes(user.role)) return;
    if (document.getElementById("assignment-review-obligation")) return;

    var reminder = document.createElement("aside");
    reminder.id = "assignment-review-obligation";
    reminder.className = "an-required";
    reminder.hidden = true;
    reminder.setAttribute("aria-label", "Обязательная оценка завершённой работы");
    document.body.appendChild(reminder);

  var revision = null;
  var initial = true;

  async function refreshMeta() {
    try {
      var r = await api.apiRequest("/api/access/notifications?page=1");
      if (r.response.status === 401 || r.response.status === 403) {
        reminder.hidden = true;
        document.body.classList.remove("has-assignment-review-obligation");
        return;
      }
      if (!r.response.ok) return;
      var data = r.data;
      if (!initial && user.role === "assistant" && window.location.pathname === "/clients" && revision !== data.scopeRevision) {
        window.location.reload();
        return;
      }
      revision = data.scopeRevision;
      initial = false;
      var needed = user.role === "manager" && data.reviewPendingCount > 0;
      reminder.hidden = !needed;
      document.body.classList.toggle("has-assignment-review-obligation", needed);
      if (needed) {
        reminder.innerHTML =
          "<div><strong>Оцените завершённую работу · " +
          data.reviewPendingCount +
          '</strong><span>Обязательный шаг для закрытия назначения</span></div><a href="/access?review=' +
          encodeURIComponent(data.reviewPendingAssignmentId) +
          '">Поставить оценку</a>';
      }
      if (window.refreshLkBell) void window.refreshLkBell();
    } catch (_e) {
      /* ignore */
    }
  }

    window.refreshAssignmentNotifications = refreshMeta;
    void refreshMeta();
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) void refreshMeta();
    });
    window.addEventListener("tandoor:notifications-refresh", function () {
      void refreshMeta();
    });
  };
})();