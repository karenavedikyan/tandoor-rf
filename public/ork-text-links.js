(function (global) {
  "use strict";

  var URL_START = /https?:\/\//gi;
  var SUBTASK_B24_RE = /(Подзадача Б24 №)(\d+)/g;
  var SUBTASK_B24_ACC_RE = /(подзадачу Б24 №)(\d+)/g;
  var B24_ATTACHMENTS_LINE = "вложения в задаче Битрикс24";

  var TRAILING_ENTITY_SUFFIXES = ["&quot;", "&quot", "&#39;", "&#39", "&gt;", "&gt", "&lt;", "&lt"];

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

  function stripTrailingEntityDelimiters(url) {
    var out = url;
    var suffix = "";
    var changed = true;
    while (changed) {
      changed = false;
      for (var i = 0; i < TRAILING_ENTITY_SUFFIXES.length; i++) {
        var ent = TRAILING_ENTITY_SUFFIXES[i];
        if (out.length >= ent.length && out.slice(-ent.length) === ent) {
          suffix = ent + suffix;
          out = out.slice(0, -ent.length);
          changed = true;
          break;
        }
      }
    }
    return { url: out, suffix: suffix };
  }

  function stripTrailingPunctuation(url) {
    var out = url;
    var suffix = "";
    var changed = true;
    while (changed) {
      changed = false;
      if (out.length && /[.,;]/.test(out.slice(-1))) {
        suffix = out.slice(-1) + suffix;
        out = out.slice(0, -1);
        changed = true;
        continue;
      }
      if (out.slice(-1) === ")") {
        var opens = (out.match(/\(/g) || []).length;
        var closes = (out.match(/\)/g) || []).length;
        if (closes > opens) {
          suffix = ")" + suffix;
          out = out.slice(0, -1);
          changed = true;
        }
      }
    }
    return { url: out, suffix: suffix };
  }

  function splitEscapedUrlTail(raw) {
    var url = String(raw || "");
    var ent = stripTrailingEntityDelimiters(url);
    url = ent.url;
    var punct = stripTrailingPunctuation(url);
    return { url: punct.url, suffix: ent.suffix + punct.suffix };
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
    var s = String(escaped || "");
    var out = "";
    var last = 0;
    var m;
    URL_START.lastIndex = 0;
    while ((m = URL_START.exec(s)) !== null) {
      var start = m.index;
      out += s.slice(last, start);
      var i = start;
      while (i < s.length && !/\s/.test(s[i])) i += 1;
      var raw = s.slice(start, i);
      var parts = splitEscapedUrlTail(raw);
      if (!parts.url || !/^https?:\/\//i.test(parts.url)) {
        out += raw;
      } else {
        out += linkTag(parts.url, parts.url) + parts.suffix;
      }
      last = start + raw.length;
      URL_START.lastIndex = last;
    }
    out += s.slice(last);
    return out;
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
    splitEscapedUrlTail: splitEscapedUrlTail,
    buildSubtaskB24Url: buildSubtaskB24Url,
    b24InTaskLabelHtml: b24InTaskLabelHtml,
    B24_ATTACHMENTS_IN_TASK_LABEL: B24_ATTACHMENTS_LINE,
  };

  global.OrkTextLinks = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);