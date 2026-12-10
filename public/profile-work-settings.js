(function () {
  "use strict";
  var root = document.getElementById("profile-work-settings");
  if (!root) return;
  var api = function () { return window.TandoorRf; };
  var state = null;
  var deputies = [];
  var times = [];
  for (var h = 9; h <= 18; h++) {
    ["00", "30"].forEach(function (m) {
      times.push(String(h).padStart(2, "0") + ":" + m);
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function renderNotificationsExtra() {
    var shell = document.getElementById("profile-notifications-shell");
    if (!shell || !state) return;
    var extra = shell.querySelector(".pw-urgent-row");
    if (extra) extra.remove();
    extra = document.createElement("div");
    extra.className = "profile-notify-row pw-urgent-row";
    extra.innerHTML = '<span class="profile-notify-row__icon" aria-hidden="true">🌙</span>' +
      '<div class="profile-notify-row__text"><strong>Срочное вне рабочих часов</strong>' +
      '<span class="profile-muted">Присылать в мессенджеры</span></div>' +
      '<div class="profile-notify-row__ctrl"><label class="profile-switch">' +
      '<input id="pw-urgent" type="checkbox"><span class="profile-switch__ui"></span></label></div>';
    shell.appendChild(extra);
    extra.querySelector("#pw-urgent").addEventListener("change", function () {
      api().apiRequest("/api/profile/work-settings", {
        method: "PATCH",
        body: Object.assign({}, state, { urgentOutsideHours: extra.querySelector("#pw-urgent").checked }),
      }).then(function (r) {
        if (r.response.status === 200) state = r.data.settings;
      });
    });
    extra.querySelector("#pw-urgent").checked = !!state.urgentOutsideHours;
  }

  function render() {
    if (!state) return;
    renderNotificationsExtra();
    root.hidden = false;
    root.innerHTML =
      '<h2 class="profile-section-title">Работа</h2>' +
      '<div class="profile-work-row"><span class="profile-work-row__label">Рабочие часы</span>' +
      '<div class="profile-hours-row profile-work-row__ctrl">' +
      '<select id="pw-work-start" class="field__input">' + times.map(function (t) {
        return '<option value="' + t + '"' + (t === state.workStart ? " selected" : "") + ">" + t + "</option>";
      }).join("") + "</select>" +
      '<span class="profile-hours-sep">—</span>' +
      '<select id="pw-work-end" class="field__input">' + times.map(function (t) {
        return '<option value="' + t + '"' + (t === state.workEnd ? " selected" : "") + ">" + t + "</option>";
      }).join("") + "</select></div></div>" +
      '<div class="profile-work-row"><span class="profile-work-row__label">Заместитель</span>' +
      '<select id="pw-deputy" class="field__input profile-work-row__ctrl"><option value="">Не выбран</option>' +
      deputies.map(function (d) {
        return '<option value="' + esc(d.id) + '"' + (state.deputyUserId === d.id ? " selected" : "") + ">" +
          esc(d.full_name) + "</option>";
      }).join("") + "</select></div>" +
      '<div class="profile-work-row profile-work-row--toggle"><span class="profile-work-row__label">Я отсутствую</span>' +
      '<span class="profile-switch profile-work-row__ctrl"><input id="pw-absent" type="checkbox"' + (state.absent ? " checked" : "") +
      '><span class="profile-switch__ui"></span></span></div>' +
      '<p class="profile-muted profile-work-foot">Пока вы отсутствуете, задачи и согласования получает заместитель</p>' +
      '<p id="pw-status" class="profile-muted" role="status"></p>';
    root.querySelector("#pw-work-start").addEventListener("change", savePatch);
    root.querySelector("#pw-work-end").addEventListener("change", savePatch);
    root.querySelector("#pw-deputy").addEventListener("change", savePatch);
    root.querySelector("#pw-absent").addEventListener("change", savePatch);
  }

  function savePatch() {
    var absentEl = root.querySelector("#pw-absent");
    var deputy = root.querySelector("#pw-deputy").value || null;
    var absent = absentEl.checked;
    if (absent && !deputy) {
      absentEl.checked = false;
      var status = root.querySelector("#pw-status");
      if (status) status.textContent = "Выберите заместителя";
      return;
    }
    var body = {
      workStart: root.querySelector("#pw-work-start").value,
      workEnd: root.querySelector("#pw-work-end").value,
      deputyUserId: deputy,
      absent: absent,
      urgentOutsideHours: state.urgentOutsideHours,
    };
    api().apiRequest("/api/profile/work-settings", { method: "PATCH", body: body }).then(function (r) {
      if (r.response.status !== 200) throw new Error(api().extractErrorMessage(r.data, "Не удалось сохранить."));
      state = r.data.settings;
      var status = root.querySelector("#pw-status");
      if (status) status.textContent = "Сохранено";
    }).catch(function (err) {
      var status = root.querySelector("#pw-status");
      if (status) status.textContent = err.message || "Ошибка сохранения";
    });
  }

  function load() {
    api().apiRequest("/api/profile/work-settings", { method: "GET" }).then(function (r) {
      if (r.response.status !== 200) return;
      state = r.data.settings;
      deputies = r.data.deputies || [];
      render();
    });
  }

  window.addEventListener("tandoor:profile-user-ready", load);
  window.addEventListener("tandoor:profile-notifications-rendered", function () {
    if (state) renderNotificationsExtra();
  });
  if (document.readyState !== "loading") load();
})();