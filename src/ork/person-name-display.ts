const NBSP = "\u00a0";

/** Cyrillic surname, including hyphenated (Иванова-Петрова). */
const SURNAME = "[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)*";
/** Uppercase initial with a dot (not «п.», «ул.»). */
const INITIAL = "[А-ЯЁ]\\.";

/**
 * For claim-card display only: keep surname and initials on one line by using NBSP
 * between their parts. Does not alter server data or editable fields.
 */
export function gluePersonNamesInDisplayText(text: string): string {
  if (text == null) return "";
  let s = String(text);
  if (!s) return s;

  const reSurnameFirst = new RegExp(
    `(${SURNAME})(\\s+)((?:${INITIAL})(?:\\s*${INITIAL})*)`,
    "gu",
  );
  s = s.replace(reSurnameFirst, (_m, surname: string, _sp: string, initials: string) => {
    return surname + NBSP + initials.replace(/ /g, NBSP);
  });

  const reInitialsFirst = new RegExp(`((?:${INITIAL}\\s+){1,3})(${SURNAME})`, "gu");
  s = s.replace(reInitialsFirst, (m, initials: string, surname: string, offset: number) => {
    const before = s.slice(0, offset);
    if (/[а-яё]{1,4}\.\s*$/i.test(before)) return m;
    return initials.trim().replace(/ /g, NBSP) + NBSP + surname;
  });

  const reCompactInitialsFirst = new RegExp(`((?:${INITIAL}){1,3})\\s+(${SURNAME})`, "gu");
  s = s.replace(reCompactInitialsFirst, (m, initials: string, surname: string, offset: number) => {
    const before = s.slice(0, offset);
    if (/[а-яё]{1,4}\.\s*$/i.test(before)) return m;
    return initials + NBSP + surname;
  });

  return s;
}