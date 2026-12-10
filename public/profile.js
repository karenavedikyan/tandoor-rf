(function () {
  "use strict";

  var api = window.TandoorRf;
  var shell = window.ClientsShell;
  var form = document.getElementById("profile-form");
  var fullNameInput = document.getElementById("full-name");
  var emailInput = document.getElementById("email");
  var phoneInput = document.getElementById("phone");
  var additionalPhoneInput = document.getElementById("additional-phone");
  var roleInput = document.getElementById("role");
  var statusInput = document.getElementById("status");
  var saveButton = document.getElementById("save-button");
  var saveButtonLabel = document.getElementById("save-button-label") || saveButton;
  var saveStatusEl = document.getElementById("profile-save-status");
  var statusEl = document.getElementById("status-message");
  var saving = false;
  var tanbotSection = document.getElementById("tanbot-telegram-section");
  var tanbotStatus = document.getElementById("tanbot-telegram-status");
  var tanbotPending = document.getElementById("tanbot-telegram-pending");
  var tanbotActions = document.getElementById("tanbot-telegram-actions");
  var tanbotNotifWrap = document.getElementById("tanbot-notifications-toggle-wrap");
  var tanbotNotifToggle = document.getElementById("tanbot-notifications-toggle");
  var tanbotRefreshTimer = null;
  var tanbotMaxSection = document.getElementById("tanbot-max-section");
  var tanbotMaxStatus = document.getElementById("tanbot-max-status");
  var tanbotMaxPending = document.getElementById("tanbot-max-pending");
  var tanbotMaxActions = document.getElementById("tanbot-max-actions");
  var tanbotMaxNotifWrap = document.getElementById("tanbot-max-notifications-toggle-wrap");
  var tanbotMaxNotifToggle = document.getElementById("tanbot-max-notifications-toggle");
  var pendingTanbotDeepLinks = { telegram: "", max: "" };
  var tgLinkFallback = document.getElementById("tanbot-telegram-link-fallback");
  var tgLinkUrlInput = document.getElementById("tanbot-telegram-link-url");
  var tgLinkCopyBtn = document.getElementById("tanbot-telegram-link-copy");
  var maxLinkFallback = document.getElementById("tanbot-max-link-fallback");
  var maxLinkUrlInput = document.getElementById("tanbot-max-link-url");
  var maxLinkCopyBtn = document.getElementById("tanbot-max-link-copy");
  var orkMaxSection = document.getElementById("ork-max-section");
  var orkMaxStatus = document.getElementById("ork-max-status");
  var orkMaxActions = document.getElementById("ork-max-actions");
  var orkMaxLinkFallback = document.getElementById("ork-max-link-fallback");
  var orkMaxLinkUrl = document.getElementById("ork-max-link-url");
  var orkMaxLinkCopy = document.getElementById("ork-max-link-copy");
  var ttIntakeSection = document.getElementById("tt-external-intake-section");
  var ttIntakeToggle = document.getElementById("tt-external-intake-toggle");
  var ttIntakeStatus = document.getElementById("tt-external-intake-status");
  var ttDedupeSection = document.getElementById("tt-admin-phone-dedupe-section");
  var ttDedupeRefresh = document.getElementById("tt-phone-dedupe-refresh");
  var ttDedupeList = document.getElementById("tt-phone-dedupe-list");
  var ttAdminIntakeSection = document.getElementById("tt-admin-intake-users-section");
  var ttAdminIntakeUserId = document.getElementById("tt-admin-intake-user-id");
  var ttAdminIntakeToggle = document.getElementById("tt-admin-intake-toggle");
  var ttAdminIntakeSave = document.getElementById("tt-admin-intake-save");
  var ttAdminIntakeStatus = document.getElementById("tt-admin-intake-status");
  var profileUser = null;

  var ROLE_LABELS = {
    admin: "Администратор",
    director: "Директор",
    rop: "РОП",
    regional_manager: "Региональный менеджер",
    manager: "Менеджер",
    marketer: "Маркетолог",
    analyst: "Аналитик",
    category_manager: "Категорийный менеджер",
    assistant: "Ассистент",
    coordinator: "РОА (руководитель отдела ассистентов)",
  };

  var STATUS_LABELS = {
    invited: "Приглашён",
    active: "Активен",
    disabled: "Отключён",
  };

  if (!form || !fullNameInput || !emailInput || !api) {
    return;
  }

  function redirectToLogin() {
    window.location.replace("/login");
  }

  function fillForm(user) {
    profileUser = user;
    fullNameInput.value = user.fullName || "";
    emailInput.value = user.email || "";
    phoneInput.value = user.phone || "";
    additionalPhoneInput.value = user.additionalPhone || "";
    roleInput.value = ROLE_LABELS[user.role] || user.role || "";
    statusInput.value = STATUS_LABELS[user.status] || user.status || "";
    form.hidden = false;
    setupTanTrackerProfileSections(user);
    if (window.TandoorMessengerAccounts) window.TandoorMessengerAccounts.setUser(user);
  }

  function setupTanTrackerProfileSections(user) {
    if (ttIntakeSection) {
      ttIntakeSection.hidden = user.status !== "active";
      if (ttIntakeToggle) {
        ttIntakeToggle.checked = user.acceptsExternalTtIntake === true;
        ttIntakeToggle.disabled = user.role !== "admin";
      }
      if (ttIntakeStatus) {
        ttIntakeStatus.textContent =
          user.role === "admin"
            ? "Администратор может менять флаг здесь или в блоке ниже для других сотрудников."
            : "Изменить может администратор в карточке сотрудника.";
      }
    }
    if (ttAdminIntakeSection) {
      ttAdminIntakeSection.hidden = user.role !== "admin";
      if (ttAdminIntakeUserId && !ttAdminIntakeUserId.value) {
        ttAdminIntakeUserId.value = user.id || "";
      }
    }
    if (ttDedupeSection) {
      ttDedupeSection.hidden = user.role !== "admin";
    }
  }

  function renderPhoneDedupeConflicts(conflicts) {
    if (!ttDedupeList) return;
    if (!conflicts || !conflicts.length) {
      ttDedupeList.innerHTML = '<p class="profile-muted">Конфликтов не найдены.</p>';
      return;
    }
    ttDedupeList.innerHTML = conflicts
      .map(function (row) {
        var phone = row.phone_e164 || row.phoneE164 || "";
        var parties = row.party_ids || row.partyIds || [];
        var kinds = row.kinds || [];
        var options = parties
          .map(function (pid, idx) {
            var kind = kinds[idx] || "—";
            return (
              '<label><input type="radio" name="canonical-' +
              phone.replace(/[^a-zA-Z0-9]/g, "") +
              '" value="' +
              pid +
              '"> <span>' +
              pid +
              " · " +
              kind +
              "</span></label>"
            );
          })
          .join("");
        return (
          '<article class="tt-phone-dedupe-row" data-phone="' +
          phone +
          '"><strong>' +
          phone +
          '</strong><div class="tt-phone-dedupe-parties">' +
          options +
          '</div><div class="tt-phone-dedupe-actions"><button type="button" class="secondary-button" data-tt-set-canonical="' +
          phone +
          '">Сохранить выбор</button></div></article>'
        );
      })
      .join("");
    ttDedupeList.querySelectorAll("[data-tt-set-canonical]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var phone = btn.getAttribute("data-tt-set-canonical");
        var row = btn.closest(".tt-phone-dedupe-row");
        var picked = row && row.querySelector('input[type="radio"]:checked');
        if (!picked) {
          api.setStatus(statusEl, "Выберите контакт для номера " + phone + ".", "error");
          return;
        }
        api
          .apiRequest("/api/tan-tracker/admin/phone-dedupe/canonical", {
            method: "POST",
            body: { phoneE164: phone, partyId: picked.value },
          })
          .then(function (result) {
            if (result.response.status !== 200) {
              api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось сохранить."), "error");
              return;
            }
            api.setStatus(statusEl, "Канонический контакт для " + phone + " сохранён.", "success");
            refreshPhoneDedupe();
          });
      });
    });
  }

  function refreshPhoneDedupe() {
    if (!ttDedupeList) return;
    ttDedupeList.innerHTML = '<p class="profile-muted">Загрузка…</p>';
    return api
      .apiRequest("/api/tan-tracker/admin/phone-dedupe/refresh", { method: "POST", body: {} })
      .then(function (result) {
        if (result.response.status !== 200) {
          ttDedupeList.innerHTML = "";
          api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось обновить список."), "error");
          return;
        }
        renderPhoneDedupeConflicts(result.data.conflicts || []);
      });
  }

  function patchExternalIntake(userId, accepts) {
    return api.apiRequest("/api/tan-tracker/admin/users/" + encodeURIComponent(userId) + "/external-intake", {
      method: "PATCH",
      body: { acceptsExternalIntake: accepts },
    });
  }

  if (ttIntakeToggle) {
    ttIntakeToggle.addEventListener("change", function () {
      if (!profileUser || profileUser.role !== "admin") return;
      patchExternalIntake(profileUser.id, ttIntakeToggle.checked).then(function (result) {
        if (result.response.status !== 200) {
          ttIntakeToggle.checked = !ttIntakeToggle.checked;
          api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось сохранить."), "error");
          return;
        }
        profileUser.acceptsExternalTtIntake = ttIntakeToggle.checked;
        api.setStatus(statusEl, "Настройка приёма заявок сохранена.", "success");
      });
    });
  }

  if (ttDedupeRefresh) {
    ttDedupeRefresh.addEventListener("click", function () {
      refreshPhoneDedupe();
    });
  }

  if (ttAdminIntakeSave) {
    ttAdminIntakeSave.addEventListener("click", function () {
      var uid = (ttAdminIntakeUserId && ttAdminIntakeUserId.value.trim()) || "";
      if (!uid) {
        if (ttAdminIntakeStatus) ttAdminIntakeStatus.textContent = "Укажите ID пользователя.";
        return;
      }
      patchExternalIntake(uid, !!(ttAdminIntakeToggle && ttAdminIntakeToggle.checked)).then(function (result) {
        if (result.response.status !== 200) {
          if (ttAdminIntakeStatus) {
            ttAdminIntakeStatus.textContent = api.extractErrorMessage(result.data, "Ошибка сохранения.");
          }
          return;
        }
        if (ttAdminIntakeStatus) ttAdminIntakeStatus.textContent = "Сохранено для пользователя " + uid + ".";
        if (profileUser && profileUser.id === uid && ttIntakeToggle) {
          ttIntakeToggle.checked = !!(ttAdminIntakeToggle && ttAdminIntakeToggle.checked);
        }
      });
    });
  }

  function loadProfile() {
    api.setStatus(statusEl, "Загрузка профиля…", "loading");
    return api.apiRequest("/api/profile/self").then(function (result) {
      if (result.response.status === 401) {
        redirectToLogin();
        return null;
      }
      if (result.response.status === 503) {
        api.setStatus(
          statusEl,
          api.extractErrorMessage(result.data, "Вход временно недоступен."),
          "error",
        );
        return null;
      }
      if (result.response.status !== 200 || !result.data || !result.data.user) {
        api.setStatus(statusEl, "Не удалось загрузить профиль.", "error");
        return null;
      }
      fillForm(result.data.user);
      api.setStatus(statusEl, "", "");
      loadTanbotTelegram();
      loadTanbotMax();
      loadOrkMax();
      return result.data.user;
    });
  }

  function showPendingDeepLink(fallbackEl, inputEl, url, linked) {
    if (!fallbackEl || !inputEl) return;
    if (linked || !url) {
      fallbackEl.hidden = true;
      return;
    }
    inputEl.value = url;
    fallbackEl.hidden = false;
  }

  function copyInputValue(inputEl, label) {
    if (!inputEl || !inputEl.value) return;
    function showManualFallback() {
      inputEl.focus();
      inputEl.select();
      api.setStatus(statusEl, "Не удалось скопировать автоматически — выделите ссылку и скопируйте вручную.", "error");
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(inputEl.value).then(
        function () {
          api.setStatus(statusEl, label + " скопирована.", "success");
        },
        function () {
          showManualFallback();
        },
      );
      return;
    }
    inputEl.select();
    try {
      document.execCommand("copy");
      api.setStatus(statusEl, label + " скопирована.", "success");
    } catch (_) {
      showManualFallback();
    }
  }

  function openMessengerDeepLink(deepLink, channelKey, fallbackEl, inputEl) {
    pendingTanbotDeepLinks[channelKey] = deepLink;
    showPendingDeepLink(fallbackEl, inputEl, deepLink, false);
    var popup = null;
    try {
      popup = window.open(deepLink, "_blank", "noopener,noreferrer");
    } catch (_) {
      popup = null;
    }
    if (!popup) {
      api.setStatus(
        statusEl,
        "Браузер заблокировал новое окно — откройте ссылку ниже или скопируйте её.",
        "error",
      );
    }
  }

  function loadTanbotTelegram() {
    if (!tanbotSection || !api.apiRequest) return;
    return api.apiRequest("/api/profile/tanbot/telegram").then(function (result) {
      if (result.response.status !== 200 || !result.data) {
        if (window.TandoorMessengerAccounts) window.TandoorMessengerAccounts.fail("telegram");
        tanbotSection.hidden = true;
        return;
      }
      var d = result.data;
      if (Array.isArray(d.accounts) && window.TandoorMessengerAccounts) {
        tanbotSection.hidden = true;
        window.TandoorMessengerAccounts.update("telegram", d);
        return;
      }
      if (!d.integrationEnabled) {
        tanbotSection.hidden = true;
        return;
      }
      tanbotSection.hidden = false;
      if (d.linked) {
        pendingTanbotDeepLinks.telegram = "";
        tanbotStatus.textContent =
          "Telegram подключён" + (d.telegramUsername ? " (@" + d.telegramUsername + ")" : "") + ".";
        tanbotNotifWrap.hidden = false;
        tanbotNotifToggle.checked = !!d.notificationsEnabled;
      } else {
        tanbotStatus.textContent = "Telegram не подключён.";
        tanbotNotifWrap.hidden = true;
      }
      tanbotPending.hidden = true;
      showPendingDeepLink(tgLinkFallback, tgLinkUrlInput, pendingTanbotDeepLinks.telegram, d.linked);
      tanbotActions.innerHTML = "";
      if (!d.linked) {
        var startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "secondary-button";
        startBtn.textContent = "Подключить Telegram";
        startBtn.addEventListener("click", startTanbotLink);
        tanbotActions.appendChild(startBtn);
      }
      if (d.linked) {
        var discBtn = document.createElement("button");
        discBtn.type = "button";
        discBtn.className = "secondary-button";
        discBtn.textContent = "Отключить Telegram";
        discBtn.addEventListener("click", disconnectTanbot);
        tanbotActions.appendChild(discBtn);
      }
    }).catch(function () {
      if (window.TandoorMessengerAccounts) window.TandoorMessengerAccounts.fail("telegram");
      tanbotSection.hidden = true;
    });
  }

  function startTanbotLink() {
    api
      .apiRequest("/api/profile/tanbot/telegram/link/start", { method: "POST", body: {} })
      .then(function (result) {
        if (result.response.status === 200 && result.data && result.data.deepLink) {
          openMessengerDeepLink(result.data.deepLink, "telegram", tgLinkFallback, tgLinkUrlInput);
          api.setStatus(
            statusEl,
            "Откройте Telegram и нажмите Start — привязка завершится в боте. Статус обновится на этой странице.",
            "success",
          );
          loadTanbotTelegram();
          scheduleTanbotRefresh();
        } else {
          api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось начать привязку."), "error");
        }
      });
  }

  function loadOrkMax() {
    if (!orkMaxSection || !api.apiRequest) return;
    return api.apiRequest("/api/ork/me").then(function (result) {
      if (result.response.status !== 200 || !result.data || !result.data.max) {
        orkMaxSection.hidden = true;
        return;
      }
      var d = result.data;
      orkMaxSection.hidden = false;
      if (d.max.linked) {
        orkMaxStatus.textContent = "MAX подключён для согласований агентов.";
      } else if (d.max.available) {
        orkMaxStatus.textContent = "Подключите бота «ИИ-агент ОРК» для кнопок согласования в MAX.";
      } else {
        orkMaxSection.hidden = true;
        return;
      }
      orkMaxActions.innerHTML = "";
      if (!d.max.linked && d.max.available) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "secondary-button";
        btn.textContent = "Подключить MAX";
        btn.addEventListener("click", function () {
          api.apiRequest("/api/ork/profile/max-link", { method: "POST", body: {} }).then(function (r) {
            if (r.response.status === 200 && r.data && r.data.deepLink) {
              openMessengerDeepLink(r.data.deepLink, "max", orkMaxLinkFallback, orkMaxLinkUrl);
              loadOrkMax();
            }
          });
        });
        orkMaxActions.appendChild(btn);
      }
      if (d.max.linked) {
        var off = document.createElement("button");
        off.type = "button";
        off.className = "secondary-button";
        off.textContent = "Отключить";
        off.addEventListener("click", function () {
          api.apiRequest("/api/ork/profile/max-unlink", { method: "POST", body: {} }).then(loadOrkMax);
        });
        orkMaxActions.appendChild(off);
      }
      if (orkMaxLinkCopy && orkMaxLinkUrl) {
        orkMaxLinkCopy.addEventListener("click", function () {
          orkMaxLinkUrl.select();
          document.execCommand("copy");
        }, { once: true });
      }
    }).catch(function () { orkMaxSection.hidden = true; });
  }

  function loadTanbotMax() {
    if (!tanbotMaxSection || !api.apiRequest) return;
    return api.apiRequest("/api/profile/tanbot/max").then(function (result) {
      if (result.response.status !== 200 || !result.data) {
        if (window.TandoorMessengerAccounts) window.TandoorMessengerAccounts.fail("max");
        tanbotMaxSection.hidden = true;
        return;
      }
      var d = result.data;
      if (Array.isArray(d.accounts) && window.TandoorMessengerAccounts) {
        tanbotMaxSection.hidden = true;
        window.TandoorMessengerAccounts.update("max", d);
        return;
      }
      if (!d.integrationEnabled) {
        tanbotMaxSection.hidden = true;
        return;
      }
      tanbotMaxSection.hidden = false;
      if (d.linked) {
        pendingTanbotDeepLinks.max = "";
        tanbotMaxStatus.textContent =
          "MAX подключён" + (d.maxUsername ? " (@" + d.maxUsername + ")" : "") + ".";
        tanbotMaxNotifWrap.hidden = false;
        tanbotMaxNotifToggle.checked = !!d.notificationsEnabled;
      } else {
        tanbotMaxStatus.textContent = "MAX не подключён.";
        tanbotMaxNotifWrap.hidden = true;
      }
      tanbotMaxPending.hidden = true;
      showPendingDeepLink(maxLinkFallback, maxLinkUrlInput, pendingTanbotDeepLinks.max, d.linked);
      tanbotMaxActions.innerHTML = "";
      if (!d.linked) {
        var startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "secondary-button";
        startBtn.textContent = "Подключить MAX";
        startBtn.addEventListener("click", startTanbotMaxLink);
        tanbotMaxActions.appendChild(startBtn);
      }
      if (d.linked) {
        var discBtn = document.createElement("button");
        discBtn.type = "button";
        discBtn.className = "secondary-button";
        discBtn.textContent = "Отключить MAX";
        discBtn.addEventListener("click", disconnectTanbotMax);
        tanbotMaxActions.appendChild(discBtn);
      }
    }).catch(function () {
      if (window.TandoorMessengerAccounts) window.TandoorMessengerAccounts.fail("max");
      tanbotMaxSection.hidden = true;
    });
  }

  function startTanbotMaxLink() {
    api
      .apiRequest("/api/profile/tanbot/max/link/start", { method: "POST", body: {} })
      .then(function (result) {
        if (result.response.status === 200 && result.data && result.data.deepLink) {
          openMessengerDeepLink(result.data.deepLink, "max", maxLinkFallback, maxLinkUrlInput);
          api.setStatus(
            statusEl,
            "Откройте MAX и нажмите Start — привязка завершится в боте. Статус обновится на этой странице.",
            "success",
          );
          loadTanbotMax();
          scheduleTanbotRefresh();
        } else {
          api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось начать привязку."), "error");
        }
      });
  }

  function scheduleTanbotRefresh() {
    if (!profileUser || (shell.getPreviewState && shell.getPreviewState().active)) return;
    if (tanbotRefreshTimer) window.clearTimeout(tanbotRefreshTimer);
    tanbotRefreshTimer = window.setTimeout(function () {
      if (shell.getPreviewState && shell.getPreviewState().active) return;
      loadTanbotTelegram();
      loadTanbotMax();
    }, 400);
  }

  function disconnectTanbotMax() {
    api.apiRequest("/api/profile/tanbot/max/disconnect", { method: "POST", body: {} }).then(function (result) {
      if (result.response.status === 200) {
        pendingTanbotDeepLinks.max = "";
        api.setStatus(statusEl, "MAX отключён.", "success");
        loadTanbotMax();
      }
    });
  }

  if (tanbotMaxNotifToggle) {
    tanbotMaxNotifToggle.addEventListener("change", function () {
      api
        .apiRequest("/api/profile/tanbot/max/notifications", {
          method: "POST",
          body: { enabled: tanbotMaxNotifToggle.checked },
        })
        .then(function (result) {
          if (result.response.status !== 200) {
            tanbotMaxNotifToggle.checked = !tanbotMaxNotifToggle.checked;
            api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось сохранить настройку."), "error");
          }
        });
    });
  }

  function disconnectTanbot() {
    api.apiRequest("/api/profile/tanbot/telegram/disconnect", { method: "POST", body: {} }).then(function (result) {
      if (result.response.status === 200) {
        pendingTanbotDeepLinks.telegram = "";
        api.setStatus(statusEl, "Telegram отключён.", "success");
        loadTanbotTelegram();
      }
    });
  }

  if (tgLinkCopyBtn && tgLinkUrlInput) {
    tgLinkCopyBtn.addEventListener("click", function () {
      copyInputValue(tgLinkUrlInput, "Ссылка для Telegram");
    });
  }
  if (maxLinkCopyBtn && maxLinkUrlInput) {
    maxLinkCopyBtn.addEventListener("click", function () {
      copyInputValue(maxLinkUrlInput, "Ссылка для MAX");
    });
  }

  if (tanbotNotifToggle) {
    tanbotNotifToggle.addEventListener("change", function () {
      api
        .apiRequest("/api/profile/tanbot/telegram/notifications", {
          method: "POST",
          body: { enabled: tanbotNotifToggle.checked },
        })
        .then(function (result) {
          if (result.response.status !== 200) {
            tanbotNotifToggle.checked = !tanbotNotifToggle.checked;
            api.setStatus(statusEl, api.extractErrorMessage(result.data, "Не удалось сохранить настройку."), "error");
          }
        });
    });
  }

  function setSaveFeedback(text, kind) {
    api.setStatus(saveStatusEl, text, kind);
    if (saveStatusEl) saveStatusEl.scrollIntoView({ block: "nearest" });
  }

  function setSaveButtonState(state, label) {
    saveButton.setAttribute("data-save-state", state);
    saveButtonLabel.textContent = label;
  }

  function clearSaveFeedback() {
    if (saving) return;
    setSaveButtonState("idle", "Сохранить");
    api.setStatus(saveStatusEl, "", "");
  }

  fullNameInput.addEventListener("input", clearSaveFeedback);
  phoneInput.addEventListener("input", clearSaveFeedback);
  additionalPhoneInput.addEventListener("input", clearSaveFeedback);

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (saving) {
      return;
    }
    saving = true;
    var saveSucceeded = false;
    saveButton.disabled = true;
    setSaveButtonState("saving", "Сохраняем…");
    fullNameInput.readOnly = true;
    phoneInput.readOnly = true;
    additionalPhoneInput.readOnly = true;
    form.setAttribute("aria-busy", "true");
    setSaveFeedback("Сохранение профиля…", "loading");

    api
      .apiRequest("/api/profile/self", {
        method: "PATCH",
        body: {
          fullName: fullNameInput.value,
          phone: phoneInput.value,
          additionalPhone: additionalPhoneInput.value,
        },
      })
      .then(function (result) {
        if (result.response.status === 401) {
          redirectToLogin();
          return;
        }
        if (result.response.status === 503) {
          setSaveFeedback(
            api.extractErrorMessage(result.data, "Не удалось сохранить профиль. Попробуйте позже."),
            "error",
          );
          return;
        }
        if (result.response.status !== 200 || !result.data || !result.data.user) {
          setSaveFeedback(
            api.extractErrorMessage(result.data, "Не удалось сохранить профиль."),
            "error",
          );
          return;
        }
        fillForm(result.data.user);
        saveSucceeded = true;
        setSaveFeedback("Профиль сохранён.", "success");
      })
      .catch(function (err) {
        setSaveFeedback(
          "Не удалось подтвердить сохранение. " + api.mapRequestError(err, api.REQUEST_TIMEOUT_MS / 1000),
          "error",
        );
      })
      .finally(function () {
        saving = false;
        saveButton.disabled = false;
        setSaveButtonState(saveSucceeded ? "saved" : "idle", saveSucceeded ? "Сохранено" : "Сохранить");
        fullNameInput.readOnly = false;
        phoneInput.readOnly = false;
        additionalPhoneInput.readOnly = false;
        form.setAttribute("aria-busy", "false");
      });
  });

  window.addEventListener("focus", scheduleTanbotRefresh);
  window.addEventListener("pageshow", scheduleTanbotRefresh);
  window.addEventListener("tandoor:messenger-notifications-refresh", scheduleTanbotRefresh);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") scheduleTanbotRefresh();
  });

  shell.mountAuthenticatedShell("profile", function (user, reason) {
    if (reason) {
      api.setStatus(statusEl, "Не удалось проверить доступ. Обновите страницу.", "error");
      return;
    }
    if (!user) {
      redirectToLogin();
      return;
    }
    if (shell.getPreviewState && shell.getPreviewState().active) {
      form.hidden = true;
      api.setStatus(statusEl, "Настройки профиля и привязки MAX / Telegram недоступны в режиме «Войти как». Сотрудник проверяет и подключает их из своей учётной записи.", "");
      return;
    }
    loadProfile().catch(function (err) {
      api.setStatus(
        statusEl,
        api.mapRequestError(err, api.REQUEST_TIMEOUT_MS / 1000),
        "error",
      );
    });
  });
})();
