(function (global) {
  "use strict";

  var TRAILING_URL_PUNCT = /[.,;)\]"»''«]+$/;
  var URL_IN_ESCAPED = /https?:\/\/[^\s<]+/gi;
  var SUBTASK_B24_RE = /(Подзадача Б24 №)(\d+)/g;
  var SUBTASK_B24_ACC_RE = /(подзадачу Б24 №)(\d+)/g;
  var B24_ATTACHMENTS_LINE = "вложения в задаче Битрикс24";

  function buildSubtaskB24Url(b24Url, taskId) {
    if (!b24Url || taskId === null || taskId === undefined) return null;
    var id = String(taskId).trim();
    if (!/^\d+$/.test(id)) return null;
    var url = String(b24Url);
    if (/\/tasks\/task\/view\/\d+/i.test(url)) {
      return url.replace(/(\/tasks\/task\/view\/)\d+(\/?)/i, "$1" + id + "$2");
    }
    if (/\/tasks\/\d+(\/|$)/i.test(url)) {
      return url.replace(/(\/tasks\/)\d+(\/?)/i, "$1" + id + "$2");
    }
    return null;
  }

  function splitTrailingPunct(segment) {
    var url = segment;
    var suffix = "";
    while (url.length && TRAILING_URL_PUNCT.test(url.slice(-1))) {
      suffix = url.slice(-1) + suffix;
      url = url.slice(0, -1);
    }
    return { url: url, suffix: suffix };
  }

  function linkTag(href, label) {
    return (
      '<a class="ork-text-link" href="' +
      href +
      '" target="_blank" rel="noopener noreferrer">' +
      label +
      "</a>"
    );
  }

  function wrapUrlsInEscaped(escaped) {
    return String(escaped || "").replace(URL_IN_ESCAPED, function (raw) {
      var parts = splitTrailingPunct(raw);
      if (!parts.url || !/^https?:\/\//i.test(parts.url)) return raw;
      return linkTag(parts.url, parts.url) + parts.suffix;
    });
  }

  function replaceB24Phrases(escaped, b24Url, esc) {
    if (!b24Url) return escaped;
    var escFn = esc || function (x) {
      return String(x ?? "");
    };
    var mainHref = escFn(b24Url);
    var attachLabel = escFn(B24_ATTACHMENTS_LINE);
    var out = String(escaped || "").split(attachLabel).join(linkTag(mainHref, attachLabel));

    out = out.replace(SUBTASK_B24_RE, function (_m, prefix, num) {
      var href = buildSubtaskB24Url(b24Url, num);
      if (!href) return prefix + num;
      return prefix + linkTag(escFn(href), num);
    });
    out = out.replace(SUBTASK_B24_ACC_RE, function (_m, prefix, num) {
      var href = buildSubtaskB24Url(b24Url, num);
      if (!href) return prefix + num;
      return prefix + linkTag(escFn(href), num);
    });
    return out;
  }

  /**
   * Escape plain text, then wrap http(s) URLs. Optional b24Url links B24 phrases in timeline copy.
   * @param {string} text
   * @param {(v: unknown) => string} escapeHtml
   * @param {{ b24Url?: string | null }} [opts]
   */
  function linkifyDisplayText(text, escapeHtml, opts) {
    opts = opts || {};
    var esc = escapeHtml || function (x) {
      return String(x ?? "");
    };
    var safe = esc(text == null ? "" : String(text));
    safe = wrapUrlsInEscaped(safe);
    if (opts.b24Url) safe = replaceB24Phrases(safe, opts.b24Url, esc);
    return safe;
  }

  function b24InTaskLabelHtml(b24Url, escapeHtml, label) {
    var esc = escapeHtml || function (x) {
      return String(x ?? "");
    };
    var text = label || "В задаче Битрикс24";
    if (!b24Url) return esc(text);
    return linkTag(esc(b24Url), esc(text));
  }

  var api = {
    linkifyDisplayText: linkifyDisplayText,
    wrapUrlsInEscaped: wrapUrlsInEscaped,
    buildSubtaskB24Url: buildSubtaskB24Url,
    b24InTaskLabelHtml: b24InTaskLabelHtml,
    B24_ATTACHMENTS_IN_TASK_LABEL: B24_ATTACHMENTS_LINE,
  };

  global.OrkTextLinks = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);