(function (global) {
  "use strict";

  var NBSP = "\u00a0";
  var SURNAME = "[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)*";
  var INITIAL = "[А-ЯЁ]\\.";

  function gluePersonNamesInDisplayText(text) {
    if (text == null) return "";
    var s = String(text);
    if (!s) return s;

    var reSurnameFirst = new RegExp(
      "(" + SURNAME + ")(\\s+)((?:" + INITIAL + ")(?:\\s*" + INITIAL + ")*)",
      "gu",
    );
    s = s.replace(reSurnameFirst, function (_m, surname, _sp, initials) {
      return surname + NBSP + initials.replace(/ /g, NBSP);
    });

    var reInitialsFirst = new RegExp("((?:" + INITIAL + "\\s+){1,3})(" + SURNAME + ")", "gu");
    s = s.replace(reInitialsFirst, function (m, initials, surname, offset) {
      var before = s.slice(0, offset);
      if (/[а-яё]{1,4}\.\s*$/i.test(before)) return m;
      return initials.trim().replace(/ /g, NBSP) + NBSP + surname;
    });

    var reCompactInitialsFirst = new RegExp("((?:" + INITIAL + "){1,3})\\s+(" + SURNAME + ")", "gu");
    s = s.replace(reCompactInitialsFirst, function (m, initials, surname, offset) {
      var before = s.slice(0, offset);
      if (/[а-яё]{1,4}\.\s*$/i.test(before)) return m;
      return initials + NBSP + surname;
    });

    return s;
  }

  var api = { gluePersonNamesInDisplayText: gluePersonNamesInDisplayText };
  global.OrkPersonNameDisplay = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);