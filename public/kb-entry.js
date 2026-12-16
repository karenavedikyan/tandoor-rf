(function () {
  "use strict";
  var api = window.TandoorApi;
  var shell = window.ClientsShell;
  if (!api || !shell) return;

  var appEl = document.getElementById("kb-entry-app");
  var stateEl = document.getElementById("kb-entry-state");

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function entryIdFromPath() {
    var m = window.location.pathname.match(/\/kb\/([0-9a-f-]{36})/i);
    return m ? m[1] : "";
  }

  function request(path, opts) {
    return api.apiRequest(path, opts || {}).then(function (r) {
      if (r.response.status >= 400) throw new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
      return r.data;
    });
  }

  function showState(msg) {
    stateEl.classList.remove("clients-hidden");
    stateEl.textContent = msg;
    appEl.classList.add("clients-hidden");
  }

  function render(data, typeLabels) {
    var e = data.entry;
    var p = data.permissions || {};
    var chips =
      (e.status === "draft" || e.status === "review" ? '<span class="ork-tag">не подтверждено</span> ' : "") +
      '<span class="ork-tag">' +
      esc(typeLabels[e.type] || e.type) +
      "</span>";
  (e.tags || []).forEach(function (t) {
      chips += ' <span class="ork-tag">#' + esc(t) + "</span>";
    });

    var fieldsHtml = "";
    var fields = e.fields || {};
    Object.keys(fields).forEach(function (k) {
      fieldsHtml += "<dt>" + esc(k) + "</dt><dd>" + esc(String(fields[k])) + "</dd>";
    });

    var sources = (data.sources || [])
      .map(function (s) {
        var unconf = s.kind === "web" ? ' <span class="ork-tag">не подтверждено</span>' : "";
        var link = s.url ? ' <a href="' + esc(s.url) + '" target="_blank" rel="noopener">открыть</a>' : "";
        return (
          '<div class="kb-source"><strong>' +
          esc(s.kind) +
          "</strong> · " +
          esc(s.name) +
          " · " +
          esc(s.author_label) +
          " · " +
          new Date(s.created_at).toLocaleDateString("ru-RU") +
          link +
          unconf +
          "</div>"
        );
      })
      .join("");

    var versions = (data.versions || [])
      .map(function (v) {
        return (
          "<li>v" + v.version_n + " — " + esc(v.author_label) + ": " + esc(v.change_summary) + " · " + new Date(v.created_at).toLocaleString("ru-RU") + "</li>"
        );
      })
      .join("");

    var related = (data.related || [])
      .map(function (r) {
        return '<li><a href="/kb/' + esc(r.id) + '">' + esc(r.title) + "</a></li>";
      })
      .join("");

    var mergeBlock =
      e.merged_count > 0
        ? "<p>Объединено записей: " + e.merged_count + ". Все источники и авторы сохранены.</p>"
        : "<p>Объединённых дублей нет.</p>";

    var adminBtns = p.canApprove
      ? '<button type="button" class="workspace-button workspace-button--primary" id="kb-approve">Подтвердить</button> ' +
        '<button type="button" class="workspace-button workspace-button--secondary" id="kb-archive">В архив</button>'
      : "";
    var userBtns =
      p.canSubmitReview
        ? '<button type="button" class="workspace-button workspace-button--primary" id="kb-submit">Отправить на проверку</button>' +
          '<p class="ork-muted">Подтвердить и архивировать запись может администратор.</p>'
        : !p.canApprove
          ? '<p class="ork-muted">Подтвердить и архивировать запись может администратор.</p>'
          : "";

    appEl.innerHTML =
      '<div class="kb-entry-grid"><div class="ork-panel"><h1 class="clients-page-title">' +
      esc(e.title) +
      '</h1><div class="kb-chip-row">' +
      chips +
      '</div><div class="ork-panel" style="margin-top:12px"><div id="kb-body-view">' +
      esc(e.text).replace(/\n/g, "<br>") +
      '</div><dl class="kb-fields">' +
      fieldsHtml +
      "</dl></div>" +
      '<div class="ork-actions" style="margin-top:12px">' +
      adminBtns +
      userBtns +
      "</div>" +
      "<h2 class=\"ork-h2\">Источники · " +
      (data.sources || []).length +
      "</h2>" +
      sources +
      '</div><aside class="ork-panel"><h2 class="ork-h2">Похожие записи и объединение</h2>' +
      mergeBlock +
      "<ul>" +
      related +
      '</ul><h2 class="ork-h2">История версий</h2><ol>' +
      versions +
      '</ol><h2 class="ork-h2">Отделы и теги</h2><p>' +
      esc((e.departments || []).join(", ")) +
      "</p><p>" +
      (e.tags || [])
        .map(function (t) {
          return "#" + esc(t);
        })
        .join(" ") +
      "</p></aside></div>";

    if (document.getElementById("kb-approve")) {
      document.getElementById("kb-approve").onclick = function () {
        request("/api/kb/entries/" + e.id + "/approve", { method: "POST", body: {} }).then(function () {
          load();
        });
      };
    }
    if (document.getElementById("kb-archive")) {
      document.getElementById("kb-archive").onclick = function () {
        request("/api/kb/entries/" + e.id + "/archive", { method: "POST", body: {} }).then(function () {
          load();
        });
      };
    }
    if (document.getElementById("kb-submit")) {
      document.getElementById("kb-submit").onclick = function () {
        request("/api/kb/entries/" + e.id + "/submit-review", { method: "POST", body: {} }).then(function () {
          load();
        });
      };
    }
  }

  function load() {
    var id = entryIdFromPath();
    if (!id) {
      showState("Запись не найдена.");
      return;
    }
    Promise.all([request("/api/kb/entries/" + id), request("/api/kb/me")])
      .then(function (parts) {
        stateEl.classList.add("clients-hidden");
        appEl.classList.remove("clients-hidden");
        document.title = parts[0].entry.title + " | База знаний";
        render(parts[0], parts[1].typeLabels || {});
      })
      .catch(function (err) {
        showState((err && err.message) || "Не удалось загрузить запись.");
      });
  }

  shell.mountAuthenticatedShell("kb", function () {
    load();
  });
})();