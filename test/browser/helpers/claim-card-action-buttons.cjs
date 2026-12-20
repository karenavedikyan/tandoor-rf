"use strict";

module.exports = function collectClaimActionButtons() {
  function parseRgb(color) {
    var m = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  function luminance(r, g, b) {
    var lin = [r, g, b].map(function (c) {
      var v = c / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  }
  function contrastRatio(fg, bg) {
    var f = parseRgb(fg);
    var b = parseRgb(bg);
    if (!f || !b) return 0;
    var l1 = luminance(f[0], f[1], f[2]);
    var l2 = luminance(b[0], b[1], b[2]);
    var lighter = Math.max(l1, l2);
    var darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  }
  return Array.from(document.querySelectorAll(".ork-claim-actions .workspace-button")).map(function (el) {
    var cls = el.className;
    var style = getComputedStyle(el);
    return {
      text: (el.textContent || "").trim(),
      hasPrimary: cls.indexOf("workspace-button--primary") >= 0,
      hasSecondary: cls.indexOf("workspace-button--secondary") >= 0,
      contrast: contrastRatio(style.color, style.backgroundColor),
    };
  });
};