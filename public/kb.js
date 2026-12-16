(function () {
  "use strict";
  var api = window.TandoorApi;
  var shell = window.ClientsShell;
  if (!api || !shell) return;

  var appEl = document.getElementById("kb-app");
  var stateEl = document.getElementById("kb-state");
  var titleEl = document.getElementById("kb-page-title");
  var subtitleEl = document.getElementById("kb-page-subtitle");
  var meCache = null;
  var TYPE_LABELS = {};

  var UPLOAD_STATE_LABELS = {
    queue: "В очереди",
    done: "Обработано",
    ask: "Нужен ответ",
    conf: "Ждёт админа",
  };

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function viewFromPath() {
    var p = window.location.pathname;
    if (p.indexOf("/kb/mine") === 0) return "mine";
    if (p.indexOf("/kb/review") === 0) return "review";
    return "browse";
  }

  function activeKey() {
    var v = viewFromPath();
    if (v === "mine") return "kb-mine";
    if (v === "review") return "kb-review";
    return "kb";
  }

  function request(path, opts) {
    return api.apiRequest(path, opts || {}).then(function (r) {
      if (r.response.status >= 400) throw new Error(api.extractErrorMessage(r.data, "Ошибка запроса."));
      return r.data;
    });
  }

  function showState(title, msg) {
    stateEl.classList.remove("clients-hidden");
    stateEl.innerHTML = "<strong>" + esc(title) + "</strong><p>" + esc(msg) + "</p>";
    appEl.classList.add("clients-hidden");
  }

  function tagChips(tags) {
    return (tags || [])
      .map(function (t) {
        return '<span class="ork-tag">#' + esc(t) + "</span>";
      })
      .join(" ");
  }

  function statusChip(entry) {
    var chips = "";
    if (entry.unconfirmed || entry.status === "draft" || entry.status === "review") {
      chips += '<span class="ork-tag">не подтверждено</span> ';
    }
    if (entry.status === "approved") chips += '<span class="ork-tag ork-tag--ok">утверждено</span> ';
    if (entry.status === "archive") chips += '<span class="ork-tag">архив</span> ';
    return chips;
  }

  function renderBrowse() {
    titleEl.textContent = "База знаний";
    subtitleEl.textContent =
      "ИИ-агенты ОРК читают утверждённое. Черновики и записи на проверке они видят с пометкой «не подтверждено».";
    appEl.innerHTML =
      '<div class="kb-layout">' +
      '<aside class="ork-panel"><h2 class="ork-h2">Отделы</h2><ul class="kb-depts" id="kb-depts"></ul>' +
      '<h2 class="ork-h2">Разделы</h2><ul class="kb-types" id="kb-types"></ul>' +
      '<p class="kb-side-note">Список отделов правит администратор.</p></aside>' +
      '<section class="ork-panel"><label class="sr-only" for="kb-search">Поиск</label>' +
      '<input id="kb-search" type="search" placeholder="Поиск по базе знаний" class="kb-filters" style="width:100%;margin-bottom:12px" />' +
      '<div class="kb-filters" id="kb-filters"></div>' +
      '<ul class="kb-entry-list" id="kb-list"></ul>' +
      '<p id="kb-empty" class="ork-muted clients-hidden">Ничего не найдено. Измените запрос или сбросьте фильтры.</p></section></div>';

    var selectedDept = "";
    var selectedType = "";

    function loadEntries() {
      var q = document.getElementById("kb-search").value.trim();
      var type = document.getElementById("kb-f-type").value;
      var tag = document.getElementById("kb-f-tag").value.trim();
      var status = document.getElementById("kb-f-status").value;
      var source = document.getElementById("kb-f-source").value;
      var params =
        "?status=" +
        encodeURIComponent(status) +
        (q ? "&q=" + encodeURIComponent(q) : "") +
        (type ? "&type=" + encodeURIComponent(type) : "") +
        (tag ? "&tag=" + encodeURIComponent(tag) : "") +
        (selectedDept ? "&department=" + encodeURIComponent(selectedDept) : "") +
        (source ? "&source=" + encodeURIComponent(source) : "");
      request("/api/kb/entries" + params).then(function (data) {
        var list = document.getElementById("kb-list");
        var empty = document.getElementById("kb-empty");
        var items = (data.items || []).filter(function (e) {
          if (selectedType && e.type !== selectedType) return false;
          return true;
        });
        if (!items.length) {
          list.innerHTML = "";
          empty.classList.remove("clients-hidden");
          return;
        }
        empty.classList.add("clients-hidden");
        list.innerHTML = items
          .map(function (e) {
            var depts = (e.departments || []).join(", ");
            return (
              "<li><a href=\"/kb/" +
              esc(e.id) +
              '">' +
              esc(e.title) +
              "</a>" +
              '<div class="kb-entry-meta">' +
              esc(TYPE_LABELS[e.type] || e.type) +
              " · " +
              esc(depts) +
              " · " +
              tagChips(e.tags) +
              " " +
              statusChip(e) +
              '<span class="ork-tag">' +
              esc(e.sources_count || 0) +
              " источников</span></div></li>"
            );
          })
          .join("");
      });
    }

    request("/api/kb/departments").then(function (data) {
      var depts = document.getElementById("kb-depts");
      depts.innerHTML =
        '<li><button type="button" aria-current="true" data-dept="">Все</button></li>' +
        (data.items || [])
          .map(function (d) {
            return (
              '<li><button type="button" data-dept="' +
              esc(d.code) +
              '">' +
              esc(d.title) +
              " · " +
              (d.entry_count || 0) +
              "</button></li>"
            );
          })
          .join("");
      depts.querySelectorAll("button").forEach(function (btn) {
        btn.addEventListener("click", function () {
          selectedDept = btn.getAttribute("data-dept") || "";
          depts.querySelectorAll("button").forEach(function (b) {
            b.setAttribute("aria-current", b === btn ? "true" : "false");
          });
          renderTypes();
          loadEntries();
        });
      });
      renderTypes();
    });

    function renderTypes() {
      var types = document.getElementById("kb-types");
      var keys = Object.keys(TYPE_LABELS);
      types.innerHTML =
        '<li><button type="button" aria-current="true" data-type="">Все разделы</button></li>' +
        keys
          .map(function (k) {
            return '<li><button type="button" data-type="' + esc(k) + '">' + esc(TYPE_LABELS[k]) + "</button></li>";
          })
          .join("");
      types.querySelectorAll("button").forEach(function (btn) {
        btn.addEventListener("click", function () {
          selectedType = btn.getAttribute("data-type") || "";
          types.querySelectorAll("button").forEach(function (b) {
            b.setAttribute("aria-current", b === btn ? "true" : "false");
          });
          loadEntries();
        });
      });
    }

    document.getElementById("kb-filters").innerHTML =
      '<label>Раздел<select id="kb-f-type"><option value="">Все</option>' +
      Object.keys(TYPE_LABELS)
        .map(function (k) {
          return '<option value="' + esc(k) + '">' + esc(TYPE_LABELS[k]) + "</option>";
        })
        .join("") +
      '</select></label><label>Тег<input id="kb-f-tag" type="text" placeholder="#тег" /></label>' +
      '<label>Статус<select id="kb-f-status"><option value="no_archive">Без архива</option>' +
      '<option value="approved">Утверждено</option><option value="draft">Черновик</option>' +
      '<option value="review">На проверке</option><option value="archive">Архив</option></select></label>' +
      '<label>Источник<select id="kb-f-source"><option value="">Любой</option>' +
      '<option value="file">Файл</option><option value="link">Ссылка</option><option value="web">Интернет</option><option value="note">Заметка</option></select></label>' +
      '<button type="button" class="workspace-button workspace-button--secondary" id="kb-f-reset">Сбросить</button>';

    ["kb-search", "kb-f-type", "kb-f-tag", "kb-f-status", "kb-f-source"].forEach(function (id) {
      document.getElementById(id).addEventListener("change", loadEntries);
      document.getElementById(id).addEventListener("input", loadEntries);
    });
    document.getElementById("kb-f-reset").addEventListener("click", function () {
      document.getElementById("kb-search").value = "";
      document.getElementById("kb-f-type").value = "";
      document.getElementById("kb-f-tag").value = "";
      document.getElementById("kb-f-status").value = "no_archive";
      document.getElementById("kb-f-source").value = "";
      loadEntries();
    });
    loadEntries();
  }

  function renderMine() {
    titleEl.textContent = "Мои знания";
    subtitleEl.textContent = "";
    request("/api/kb/me").then(function (me) {
      var s = me.stats || {};
      appEl.innerHTML =
        '<p class="kb-muted-note">Библиотекарь читает загрузки, делит на факты, ищет дубли и противоречия. Спорное уходит администратору. Заметки и файлы видны только вам, пока запись не стала общей.</p>' +
        '<div class="kb-stats"><div class="kb-stat"><strong>' +
        (s.entries_with_contribution || 0) +
        '</strong><span>записей с моим вкладом</span></div><div class="kb-stat"><strong>' +
        (s.uploads || 0) +
        '</strong><span>загрузок</span></div><div class="kb-stat"><strong>' +
        (s.awaiting_answer || 0) +
        '</strong><span>ждут ответа</span></div></div>' +
        '<section class="ork-panel kb-upload-card"><h2 class="ork-h2">Добавить знания</h2>' +
        '<div class="kb-drop" id="kb-drop"><p>Перетащите файл сюда</p>' +
        '<button type="button" class="workspace-button workspace-button--secondary" id="kb-pick-file">Выбрать файл</button>' +
        '<input type="file" id="kb-file-input" hidden accept=".doc,.docx,.xls,.xlsx,.pdf,.jpg,.jpeg,.png" /></div>' +
        '<div class="kb-chip-row"><span class="kb-chip-soon">Аудио: скоро</span><span class="kb-chip-soon">Видео: скоро</span></div>' +
        '<div class="kb-upload-row"><input type="url" id="kb-link-url" placeholder="Ссылка" /><button type="button" class="workspace-button workspace-button--secondary" id="kb-link-add">Добавить</button></div>' +
        '<div class="kb-upload-row"><input type="text" id="kb-note-text" placeholder="Короткая заметка" /><button type="button" class="workspace-button workspace-button--secondary" id="kb-note-add">Добавить заметку</button></div>' +
        '<p id="kb-upload-msg" class="kb-status-msg clients-hidden" role="status"></p></section>' +
        '<section class="ork-panel"><h2 class="ork-h2">Мои загрузки</h2><ul class="kb-entry-list" id="kb-uploads"></ul></section>';

      function flash(msg) {
        var el = document.getElementById("kb-upload-msg");
        el.textContent = msg;
        el.classList.remove("clients-hidden");
      }

      function reloadUploads() {
        request("/api/kb/mine/uploads").then(function (data) {
          document.getElementById("kb-uploads").innerHTML = (data.items || [])
            .map(function (u) {
              var kindLabel = u.kind === "file" ? "Файл" : u.kind === "link" ? "Ссылка" : "Заметка";
              var dt = new Date(u.created_at).toLocaleDateString("ru-RU");
              return (
                "<li><strong>" +
                esc(u.name) +
                "</strong><div class=\"kb-entry-meta\">" +
                kindLabel +
                " · " +
                dt +
                (u.result_text ? " · " + esc(u.result_text) : "") +
                ' <span class="ork-tag">' +
                esc(UPLOAD_STATE_LABELS[u.state] || u.state) +
                "</span></div></li>"
              );
            })
            .join("");
        });
      }
      reloadUploads();

      var fileInput = document.getElementById("kb-file-input");
      document.getElementById("kb-pick-file").onclick = function () {
        fileInput.click();
      };
      function uploadFile(file) {
        if (!file) return;
        fetch("/api/kb/mine/uploads/file", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
          body: file,
        })
          .then(function (r) {
            return r.json().then(function (d) {
              if (!r.ok) throw new Error(d.message || d.error || "Ошибка загрузки.");
              return d;
            });
          })
          .then(function (d) {
            flash(d.message || "Добавлено в очередь Библиотекаря.");
            reloadUploads();
          })
          .catch(function (err) {
            flash(err.message || "Не удалось загрузить файл.");
          });
      }
      fileInput.onchange = function () {
        uploadFile(fileInput.files && fileInput.files[0]);
        fileInput.value = "";
      };
      var drop = document.getElementById("kb-drop");
      drop.addEventListener("dragover", function (e) {
        e.preventDefault();
        drop.classList.add("is-drag");
      });
      drop.addEventListener("dragleave", function () {
        drop.classList.remove("is-drag");
      });
      drop.addEventListener("drop", function (e) {
        e.preventDefault();
        drop.classList.remove("is-drag");
        uploadFile(e.dataTransfer.files && e.dataTransfer.files[0]);
      });

      document.getElementById("kb-link-add").onclick = function () {
        request("/api/kb/mine/uploads/link", {
          method: "POST",
          body: { url: document.getElementById("kb-link-url").value, name: document.getElementById("kb-link-url").value },
        }).then(function (d) {
          flash(d.message);
          document.getElementById("kb-link-url").value = "";
          reloadUploads();
        });
      };
      document.getElementById("kb-note-add").onclick = function () {
        request("/api/kb/mine/uploads/note", {
          method: "POST",
          body: { text: document.getElementById("kb-note-text").value },
        }).then(function (d) {
          flash(d.message);
          document.getElementById("kb-note-text").value = "";
          reloadUploads();
        });
      };
    });
  }

  var Q_KIND = { conflict: "Противоречие", dup: "Возможный дубль", private: "Конфиденциальное", web: "Из интернета" };

  function renderReview() {
    titleEl.textContent = "На согласование";
    subtitleEl.textContent = "Кто отвечает по отделам, определим позже. Пока решает администратор.";
    if (!meCache || !meCache.isAdmin) {
      showState("Нет доступа", "Раздел только для администратора");
      return;
    }
    request("/api/kb/review/questions").then(function (data) {
      appEl.innerHTML =
        '<div class="kb-review-tabs"><span class="ork-tag">Ждут решения: ' +
        (data.counts.open || 0) +
        '</span><span class="ork-tag ork-tag--ok">Решено: ' +
        (data.counts.decided || 0) +
        '</span></div><div id="kb-review-open"></div><h2 class="ork-h2">Решено</h2><div id="kb-review-done"></div>';

      function card(q, resolved) {
        var vb =
          q.variant_b && q.variant_b.text
            ? '<div class="kb-variant"><strong>Вариант B (' +
              esc(q.variant_b.who) +
              ")</strong><p>" +
              esc(q.variant_b.text) +
              "</p></div>"
            : "";
        var btns = resolved
          ? "<p class=\"ork-muted\">Итог: " + esc(q.result || q.state) + (q.comment_text ? " — " + esc(q.comment_text) : "") + "</p>"
          : '<div class="ork-actions"><button type="button" class="workspace-button workspace-button--primary" data-dec="accepted">Принять</button>' +
            '<button type="button" class="workspace-button workspace-button--secondary" data-dec="rejected">Отклонить</button></div>' +
            '<label class="ork-muted">Ответить комментарием<textarea rows="3" class="kb-comment" style="width:100%"></textarea>' +
            '<button type="button" class="workspace-button workspace-button--secondary" data-dec="answered">Отправить</button>';
        return (
          '<article class="kb-question-card" data-qid="' +
          esc(q.id) +
          '"><h3 class="ork-h2">' +
          esc(q.title) +
          '</h3><p class="ork-muted">' +
          new Date(q.created_at).toLocaleString("ru-RU") +
          (q.entry_id ? ' · <a href="/kb/' + esc(q.entry_id) + '">Запись</a>' : "") +
          ' <span class="ork-tag">' +
          esc(Q_KIND[q.kind] || q.kind) +
          "</span></p>" +
          '<div class="kb-variant"><strong>Вариант A (' +
          esc((q.variant_a && q.variant_a.who) || "") +
          ")</strong><p>" +
          esc((q.variant_a && q.variant_a.text) || "") +
          "</p></div>" +
          vb +
          (q.url ? '<p><a href="' + esc(q.url) + '" target="_blank" rel="noopener">Ссылка</a></p>' : "") +
          (q.hint_text ? '<p class="ork-muted">' + esc(q.hint_text) + "</p>" : "") +
          btns +
          "</article>"
        );
      }

      document.getElementById("kb-review-open").innerHTML = (data.open || []).map(function (q) {
        return card(q, false);
      }).join("");
      document.getElementById("kb-review-done").innerHTML = (data.decided || []).slice(0, 30).map(function (q) {
        return card(q, true);
      }).join("");

      appEl.querySelectorAll("[data-dec]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var cardEl = btn.closest(".kb-question-card");
          var id = cardEl.getAttribute("data-qid");
          var comment = cardEl.querySelector(".kb-comment");
          request("/api/kb/review/questions/" + id + "/decide", {
            method: "POST",
            body: { decision: btn.getAttribute("data-dec"), comment: comment ? comment.value : null },
          }).then(function () {
            renderReview();
            if (shell.syncKbNav) shell.syncKbNav();
          });
        });
      });
    });
  }

  function boot() {
    request("/api/kb/me").then(function (me) {
      meCache = me;
      TYPE_LABELS = me.typeLabels || {};
      stateEl.classList.add("clients-hidden");
      appEl.classList.remove("clients-hidden");
      var v = viewFromPath();
      if (v === "mine") renderMine();
      else if (v === "review") renderReview();
      else renderBrowse();
    }).catch(function (err) {
      showState("Ошибка", (err && err.message) || "Не удалось загрузить раздел.");
    });
  }

  shell.mountAuthenticatedShell(activeKey(), function () {
    boot();
  });
})();