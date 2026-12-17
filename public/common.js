(function () {
  "use strict";

  var REQUEST_TIMEOUT_MS = 10000;

  function setStatus(el, text, kind) {
    if (!el) {
      return;
    }
    el.textContent = text;
    el.className = "status" + (kind ? " status--" + kind : "");
  }

  function parseJsonSafe(text) {
    try {
      return JSON.parse(text);
    } catch (_err) {
      return null;
    }
  }

  function extractErrorMessage(data, fallback) {
    if (data && data.error) {
      if (typeof data.error === "string") {
        return data.error;
      }
      if (typeof data.error.message === "string") {
        return data.error.message;
      }
    }
    return fallback;
  }

  function apiRequest(path, options) {
    var controller = new AbortController();
    var externalSignal = options && options.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", function () {
          controller.abort();
        });
      }
    }
    var timeoutMs =
      options && typeof options.timeoutMs === "number" && options.timeoutMs > 0
        ? options.timeoutMs
        : REQUEST_TIMEOUT_MS;
    var timeoutId = setTimeout(function () {
      controller.abort();
    }, timeoutMs);

    var headers = Object.assign(
      {
        Accept: "application/json",
      },
      options && options.headers ? options.headers : {},
    );

    var method = (options && options.method) || "GET";
    if (options && options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    } else if (/^(POST|PUT|PATCH|DELETE)$/i.test(method)) {
      headers["Content-Type"] = "application/json";
    }

    return fetch(path, {
      method: method,
      headers: headers,
      body:
        options && options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined,
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(function (response) {
        return response.text().then(function (text) {
          return {
            response: response,
            data: parseJsonSafe(text),
            text: text,
          };
        });
      })
      .finally(function () {
        clearTimeout(timeoutId);
      });
  }

  function isAbortLikeError(err) {
    if (!err) {
      return false;
    }
    if (err.name === "AbortError") {
      return true;
    }
    var msg = String(err.message || "");
    return /fetch is aborted|loading aborted|operation was aborted|aborter signal|request aborted/i.test(msg);
  }

  function mapRequestError(err, timeoutSec) {
    if (isAbortLikeError(err)) {
      return "Превышено время ожидания ответа (" + timeoutSec + " с).";
    }
    if (err instanceof TypeError) {
      return "Ошибка сети: не удалось связаться с сервером.";
    }
    return (err && err.message) || "Неизвестная ошибка.";
  }

  window.TandoorRf = {
    // Presentation readiness only. API authorization remains authoritative.
    launch: Object.freeze({
      navigation: Object.freeze({ work: false, substitution: true }),
    }),
    REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS,
    setStatus: setStatus,
    apiRequest: apiRequest,
    extractErrorMessage: extractErrorMessage,
    mapRequestError: mapRequestError,
    isAbortLikeError: isAbortLikeError,
  };
})();
